// Offline integration tests. Each tick starts a fresh ONCE run against memory-only fixtures.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runBot } from './bot.mjs';

const BTC = 'BTC_USDC-29JAN27-50000-C';
const ETH = 'ETH_USDC-29JAN27-1600-P';
const HOUR = 3_600_000;

function fixture(t, overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'options-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'state.json');
  const env = { CT_API_KEY: 'offline-fixture', RACE_COMMIT8: 'ABCDEF12', STATE_FILE: file,
    TRADE_SYMBOLS: BTC, ONCE: '1', ...overrides };
  const sim = {
    env, orders: [], open: [], positions: [], cancelled: [], tickerHeaders: [],
    time: Date.parse('2026-12-28T01:00:00Z'), equity: 100_000, quote: {}, mode: 'fill',
    state: () => JSON.parse(readFileSync(file, 'utf8')),
    hold(symbol = BTC, cost = 2000, qty = '0.20') {
      sim.positions = [{ symbol, asset_class: 'option', qty, avg_cost: String(cost),
        opened_at: new Date(sim.time).toISOString() }];
    },
    async tick(quote = {}, dt = 300_000) {
      sim.time += dt;
      sim.quote = quote;
      await runBot(env, { fetchImpl, now: () => sim.time, sleep: async () => {} });
    },
    async rising(n = 12, { spot = 50_000, premium = 2000, direction = 1, ...quote } = {}) {
      for (let i = 0; i < n; i++) {
        const ask = premium * (1 + i / 100);
        await sim.tick({ best_bid_price: ask * 0.99, best_ask_price: ask,
          index_price: spot * (1 + direction * i / 1000), ...quote });
      }
    },
  };
  const reply = body => ({ ok: true, json: async () => structuredClone(body) });
  async function fetchImpl(url, init) {
    const { pathname, searchParams } = new URL(url);
    if (pathname.endsWith('/ticker')) {
      sim.tickerHeaders.push(init.headers);
      return reply({ result: { instrument_name: searchParams.get('instrument_name'), state: 'open',
        timestamp: sim.time, best_bid_price: 1990, best_ask_price: 2000, index_price: 50_000, ...sim.quote } });
    }
    if (pathname === '/v1/account') return reply({ agent_id: 'fixture', equity: String(sim.equity) });
    if (pathname === '/v1/positions') return reply({ items: sim.positions });
    if (init.method === 'DELETE') {
      sim.cancelled.push(pathname);
      sim.open = sim.open.filter(o => pathname !== '/v1/orders/' + o.id);
      return reply({});
    }
    assert.equal(pathname, '/v1/orders');
    if (init.method === 'GET') return reply({ items: sim.open, has_more: sim.moreOrders ?? false });
    const body = JSON.parse(init.body);
    const order = { ...body, id: String(sim.orders.length + 1), status: 'accepted' };
    sim.orders.push({ ...body, savedSeq: sim.state().seq });
    if (sim.mode === 'rest') sim.open.push(order);
    else if (body.side === 'buy') sim.hold(body.symbol, Number(body.limit_price), body.qty);
    else sim.positions = [];
    if (sim.mode === 'lost') throw new Error('Simulated response loss');
    return reply({ order });
  }
  return sim;
}

test('five round trips across restarts, cooldown, bounded premium and sequence saved before every request', async t => {
  const sim = fixture(t, { MAX_POSITION_FRAC: '0.90' });
  for (let i = 0; i < 5; i++) {
    await sim.rising();
    const entry = sim.state().symbols[BTC].position;
    assert.equal(entry.entryPrice, 2220);
    assert.equal(entry.qty, '0.24');
    await sim.tick({ best_bid_price: 2619.6, best_ask_price: 2620 }); // +18%
    assert.equal(sim.state().symbols[BTC].position, null);
    const reads = sim.tickerHeaders.length;
    await sim.rising(5);
    assert.equal(sim.tickerHeaders.length, reads);
    sim.time += 2 * HOUR;
  }
  assert.equal(sim.orders.length, 10);
  for (const [i, order] of sim.orders.entries()) {
    assert.equal(order.asset_class, 'option');
    assert.equal(order.time_in_force, 'day');
    assert.equal(order.client_order_id, `mf1.abcdef12.${order.savedSeq}`);
    if (i) assert.equal(order.savedSeq, sim.orders[i - 1].savedSeq + 1);
    if (i % 2 === 0) {
      assert.equal(order.type, 'limit');
      assert.equal(order.side, 'buy');
      assert.ok(Number(order.limit_price) * Number(order.qty) * 1.125 <= sim.equity * 0.006);
    } else {
      assert.equal(order.side, 'sell');
      assert.equal(order.position_effect, 'close');
      assert.equal(order.qty, sim.orders[i - 1].qty);
    }
  }
  assert.ok(sim.tickerHeaders.every(h => !h.authorization));
  assert.ok(!JSON.stringify(sim.state()).includes(sim.env.CT_API_KEY));
});

test('puts need falling underlying, respect a smaller budget and ETH steps, stop on bid before cooldown', async t => {
  const sim = fixture(t, { TRADE_SYMBOLS: ETH, MAX_POSITION_FRAC: '0.002' });
  await sim.rising(12, { spot: 1600, premium: 100 });
  assert.equal(sim.orders.length, 0);
  sim.time += HOUR;
  await sim.rising(12, { spot: 1600, premium: 100, direction: -1 });
  assert.equal(sim.orders[0].qty, '1.6');
  sim.positions[0].avg_cost = '100'; // Execution improved on the buy limit.
  await sim.tick({ best_bid_price: 89, best_ask_price: 90 });
  assert.equal(sim.orders.length, 1);
  delete sim.positions[0].avg_cost;
  await sim.tick({ best_bid_price: 88, best_ask_price: 90 });
  assert.equal(sim.orders[1].side, 'sell');
});

test('illiquid books, missing data, fee-heavy premiums and sub-lot budgets cannot open a position', async t => {
  const sim = fixture(t);
  await sim.rising(11);
  sim.time += 300_000;
  for (const quote of [
    { best_bid_price: 2145 }, { best_bid_price: 2300 }, { best_bid_price: null, mark_price: 2200 },
    { index_price: null }, { state: 'locked' }, { timestamp: 0 }, { best_ask_amount: 0.009 },
  ]) {
    // Use the same twelfth sample to keep the preceding history actionable.
    await sim.tick({ best_bid_price: 2200, best_ask_price: 2220, index_price: 51_000, ...quote }, 0);
  }
  sim.time += HOUR;
  await sim.rising(12, { premium: 100 });
  sim.time += HOUR;
  sim.env.MAX_POSITION_FRAC = '0.00001';
  await sim.rising();
  assert.equal(sim.orders.length, 0);
});

test('open exposure blocks additional buys in the same coin, even on a different strike', async t => {
  const sim = fixture(t, { TRADE_SYMBOLS: BTC + ',BTC_USDC-29JAN27-51000-C' });
  sim.hold();
  await sim.rising();
  assert.equal(sim.orders.length, 0);
  assert.equal(sim.tickerHeaders.length, 12);
});

test('incomplete snapshots fail closed and zero equity latches a halt even during a broker error', async t => {
  const sim = fixture(t);
  await sim.tick();
  sim.positions = [{ symbol: BTC, asset_class: 'option', qty: null }];
  await assert.rejects(sim.tick(), /Invalid position/);
  sim.positions = [];
  sim.equity = 0;
  sim.moreOrders = true;
  await assert.rejects(sim.tick(), /Incomplete open order/);
  sim.moreOrders = false;
  sim.equity = 101_000;
  await sim.tick();
  assert.equal(sim.state().day.halted, true);
  assert.equal(sim.orders.length, 0);
});

test('time exit survives restart, a missing broker timestamp and removal from watchlist', async t => {
  const sim = fixture(t);
  sim.hold();
  await sim.tick();
  assert.equal(sim.orders.length, 0);
  delete sim.positions[0].opened_at;
  sim.env.TRADE_SYMBOLS = ETH;
  await sim.tick({}, 6 * HOUR);
  assert.equal(sim.orders[0].symbol, BTC);
  assert.equal(sim.orders[0].side, 'sell');
  assert.equal(sim.tickerHeaders.length, 1);
});

test('UTC peak-to-trough halt persists through a recovery and resets on the next day', async t => {
  const sim = fixture(t);
  await sim.tick();
  sim.equity = 105_000;
  await sim.tick();
  sim.hold();
  sim.equity = 102_900;
  await sim.tick();
  assert.equal(sim.orders[0].side, 'sell');
  assert.equal(sim.state().day.halted, true);
  sim.equity = 106_000;
  await sim.tick({}, 3 * HOUR);
  assert.equal(sim.state().day.halted, true);
  assert.equal(sim.tickerHeaders.length, 2);
  await sim.tick({}, 24 * HOUR);
  assert.equal(sim.state().day.halted, false);
  assert.equal(sim.state().day.peak, 106_000);
});

test('cancel our resting limit, keep external orders untouched, never count acceptance as a position', async t => {
  const sim = fixture(t);
  sim.mode = 'rest';
  sim.open.push({ asset_class: 'crypto', symbol: 'BTC-USD', id: 'bind' });
  await sim.rising();
  assert.deepEqual(sim.cancelled, ['/v1/orders/1']);
  assert.equal(sim.state().symbols[BTC].position, null);
  sim.open.push({ asset_class: 'option', symbol: BTC, id: 'other', side: 'buy', client_order_id: 'other' });
  sim.time += 3 * HOUR;
  await sim.rising();
  assert.equal(sim.orders.length, 1);
  assert.equal(sim.cancelled.length, 1);
});

test('lost response reconciles real inventory and a partial position only sells what is held', async t => {
  const sim = fixture(t);
  sim.mode = 'lost';
  await sim.rising();
  assert.equal(sim.state().symbols[BTC].position.entryPrice, 2220);
  sim.positions[0].qty = '0.03';
  await sim.tick({ best_bid_price: 1900 });
  assert.equal(sim.orders[1].side, 'sell');
  assert.equal(sim.orders[1].qty, '0.03');
});

test('non-options, invalid config and broken state fail closed', async t => {
  const sim = fixture(t);
  for (const symbol of ['BTC-USD', 'BTC-PERPETUAL', 'ETH_USDC-31FEB27-1600-P', 'AAPL270115C00200000']) {
    sim.env.TRADE_SYMBOLS = symbol;
    await assert.rejects(sim.tick(), /option/);
  }
  sim.env.TRADE_SYMBOLS = BTC;
  sim.env.MAX_POSITION_FRAC = 'NaN';
  await assert.rejects(sim.tick(), /MAX_POSITION_FRAC/);
  delete sim.env.MAX_POSITION_FRAC;
  writeFileSync(sim.env.STATE_FILE, '{');
  await assert.rejects(sim.tick(), SyntaxError);
  assert.equal(sim.orders.length, 0);
});
