// Live paper strategy for predicted-options-all-week-01. Node 22+, standard library only.
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DEFAULT_SYMBOLS = 'BTC_USDC-29JAN27-50000-C,ETH_USDC-29JAN27-1600-P';
const DEFAULT_STATE = fileURLToPath(new URL('./bot-state.json', import.meta.url));
const MAX_PREMIUM = 0.006;
const MAX_FEE = 0.125;
const MAX_ROUND_TRIP_COST = 0.05;
const DAY_LOSS = 0.02;
const HOUR = 3_600_000;
const SLOW = 12;
const FAST = 3;

// Predicted sends decimal strings. Null and empty fields must never imply flat.
function brokerNumber(value) {
  if (typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value)) return Number(value);
  return typeof value === 'number' ? value : NaN;
}

function contract(symbol) {
  const match = /^(BTC|ETH)_USDC-(\d{1,2})([A-Z]{3})(\d{2})-([1-9]\d*)-([CP])$/.exec(symbol);
  if (!match) throw new Error('Expected a BTC_USDC or ETH_USDC option symbol');
  const [, coin, day, month, year, , right] = match;
  const m = 'JAN FEB MAR APR MAY JUN JUL AUG SEP OCT NOV DEC'.split(' ').indexOf(month);
  const expiry = Date.UTC(2000 + Number(year), m, Number(day), 8);
  if (m < 0 || new Date(expiry).getUTCDate() !== Number(day)) throw new Error('Invalid option expiry');
  return { coin, expiry, direction: right === 'C' ? 1 : -1, decimals: coin === 'BTC' ? 2 : 1 };
}

function config(env) {
  const number = (key, fallback, min, max) => {
    const value = Number(env[key]?.trim() || fallback);
    if (!Number.isFinite(value) || value < min || value > max) throw new Error(`Invalid ${key}`);
    return value;
  };
  const apiKey = env.CT_API_KEY?.trim();
  const commit = env.RACE_COMMIT8?.trim().toLowerCase();
  if (!apiKey) throw new Error('Missing CT_API_KEY');
  if (!/^[a-f0-9]{8}$/.test(commit ?? '')) throw new Error('RACE_COMMIT8 must be eight hex digits');
  const symbols = [...new Set((env.TRADE_SYMBOLS ?? DEFAULT_SYMBOLS).split(',').map(s => s.trim().toUpperCase()))];
  symbols.forEach(contract);
  const poll = number('POLL_INTERVAL_SEC', 300, 10, 3600);
  return {
    apiKey, commit, symbols,
    base: (env.PREDICTED_API_URL?.trim() || env.CT_API_URL?.trim() || 'https://api.predicted.gg').replace(/\/+$/, ''),
    feed: (env.DERIBIT_API_URL?.trim() || 'https://www.deribit.com/api/v2/public').replace(/\/+$/, ''),
    file: resolve(env.STATE_FILE?.trim() || DEFAULT_STATE),
    once: env.ONCE === '1',
    pollMs: poll * 1000,
    intervalMs: number('MIN_TRADE_INTERVAL_SEC', 7200, 60, 86400) * 1000,
    holdMs: number('MAX_HOLD_SEC', 21600, poll, 86400) * 1000,
    fraction: Math.min(MAX_PREMIUM, number('MAX_POSITION_FRAC', MAX_PREMIUM, 0, 1)),
    spread: number('MAX_SPREAD_FRAC', 0.03, 0, 0.05),
  };
}

function load(file, agentId, now) {
  let state;
  try {
    state = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return { version: 1, agentId, seq: Math.floor(now / 1000), symbols: {}, day: null };
  }
  if (state?.version !== 1 || state.agentId !== agentId || !Number.isSafeInteger(state.seq) || state.seq < 0 ||
      !/^\d{4}-\d{2}-\d{2}$/.test(state.day?.date) || !Number.isFinite(state.day.peak) ||
      typeof state.day.halted !== 'boolean' || (state.day.peak <= 0 && !state.day.halted) ||
      !state.symbols || Array.isArray(state.symbols) || typeof state.symbols !== 'object') {
    throw new Error('Invalid state or different agent. Check STATE_FILE before restarting.');
  }
  for (const [symbol, record] of Object.entries(state.symbols)) {
    contract(symbol);
    if (!Array.isArray(record.history) || record.history.length > SLOW || !Number.isFinite(record.lastTradeAt) ||
        record.history.some(p => !Number.isFinite(p.at) || !(p.spot > 0) || !(p.mid > 0))) {
      throw new Error('Invalid symbol state');
    }
  }
  return state;
}

function save(file, state) {
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(state, null, 2) + '\n', { mode: 0o600, flush: true });
  renameSync(temp, file);
}

function observeEquity(state, equity, now) {
  const date = new Date(now).toISOString().slice(0, 10);
  if (!state.day || date > state.day.date) state.day = { date, peak: equity, halted: false };
  if (date < state.day.date) throw new Error('Clock predates state');
  const day = state.day;
  day.peak = Math.max(day.peak, equity);
  if (equity <= 0 || equity <= day.peak * (1 - DAY_LOSS)) day.halted = true;
  if (day.halted) console.warn(`${date} UTC drawdown halt: exits only`);
}

function client(cfg, fetchImpl) {
  async function request(url, method = 'GET', body, authenticated = false) {
    const headers = { accept: 'application/json', 'user-agent': 'makefun-options/1.0' };
    if (authenticated) headers.authorization = `Bearer ${cfg.apiKey}`;
    if (body) headers['content-type'] = 'application/json';
    const response = await fetchImpl(url, {
      method, headers, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000), redirect: 'error',
    });
    if (!response.ok) {
      const error = new Error(`${method} ${new URL(url).pathname} HTTP ${response.status}`);
      error.status = response.status;
      throw error;
    }
    return response.json();
  }
  return {
    api: (path, method, body) => request(cfg.base + path, method, body, true),
    ticker: symbol => request(`${cfg.feed}/ticker?instrument_name=${encodeURIComponent(symbol)}`),
  };
}

function quote({ result: r }, symbol, now) {
  if (!r || r.instrument_name !== symbol || r.state !== 'open' ||
      !Number.isFinite(r.timestamp) || Math.abs(now - r.timestamp) > 60_000) {
    throw new Error('Missing, stale or inactive ticker');
  }
  const bid = brokerNumber(r.best_bid_price);
  const ask = brokerNumber(r.best_ask_price);
  if (!(bid > 0 && ask >= bid && Number.isFinite(ask))) throw new Error('Missing or crossed book');
  const mid = (bid + ask) / 2;
  const spot = brokerNumber(r.index_price ?? r.underlying_price);
  const fee = Math.min(spot * 0.0003, mid * MAX_FEE);
  return {
    bid, ask, mid, spot, at: r.timestamp, size: brokerNumber(r.best_ask_amount ?? Infinity),
    spread: (ask - bid) / mid, cost: (ask - bid + 2 * fee) / mid,
  };
}

// Warm up on distinct, reasonably contiguous, liquid quotes. A weak underlying
// trend or an expensive round trip vetoes a premium breakout.
function momentum(record, q, direction, cfg) {
  if (!(q.spread <= cfg.spread && q.spot > 0 && Number.isFinite(q.spot) && q.cost <= MAX_ROUND_TRIP_COST)) {
    return false;
  }
  const history = record.history;
  const previous = history.at(-1);
  if (previous && q.at - previous.at < cfg.pollMs * 0.8) return false;
  if (previous && q.at - previous.at > cfg.pollMs * 3) history.length = 0;
  history.push({ at: q.at, mid: q.mid, spot: q.spot });
  if (history.length > SLOW) history.shift();
  if (history.length < SLOW) return false;
  function trend(field) {
    const mean = n => history.slice(-n).reduce((sum, p) => sum + p[field], 0) / n;
    return mean(FAST) / mean(SLOW) - 1;
  }
  return trend('mid') >= Math.max(0.01, q.cost / 2) && direction * trend('spot') >= 0.0005;
}

// One coin per contract. Reserve even the maximum opening fee and never round up
// to a minimum lot. The ask is also the buy limit, so a moving market can't
// increase the premium beyond the sizing price.
function sizeBuy(equity, fraction, q, instrument) {
  const scale = 10 ** instrument.decimals;
  const budget = equity * Math.min(fraction, MAX_PREMIUM);
  const coins = Math.min(budget / (q.ask * (1 + MAX_FEE)), q.size, instrument.coin === 'BTC' ? 0.5 : 5);
  const lots = Math.floor(coins * scale);
  if (!(lots >= 1)) return null;
  return (lots / scale).toFixed(instrument.decimals);
}

async function exitReason(ctx, symbol, position, expiry) {
  // Time and drawdown exits still work during a public ticker outage.
  if (ctx.state.day.halted) return 'daily halt';
  if (ctx.now() - position.openedAt >= ctx.cfg.holdMs) return 'max hold';
  if (expiry - ctx.now() <= HOUR) return 'near expiry';
  if (!position.entryPrice) return 'unknown entry';
  const q = await readQuote(ctx, symbol);
  if (q?.bid >= position.entryPrice * 1.18) return 'take profit';
  if (q?.bid <= position.entryPrice * 0.88) return 'stop loss';
  return null;
}

// Read open orders before positions so an order filling between the two reads
// still blocks a duplicate. The broker, not an acceptance receipt, owns inventory.
async function reconcile(ctx) {
  const { cfg, state, api, now } = ctx;
  const orders = await api('/v1/orders?status=open&limit=500');
  if (!Array.isArray(orders.items) || orders.has_more !== false) throw new Error('Incomplete open order snapshot');
  const busy = new Set();
  for (const order of orders.items) {
    if (!order.asset_class || !order.symbol) throw new Error('Incomplete open order');
    if (order.asset_class !== 'option') continue; // Ignore the separate crypto bind order.
    busy.add(order.symbol);
    const record = state.symbols[order.symbol];
    if (order.side === 'buy' && record?.buyTag && record.buyTag === order.client_order_id &&
        order.id && !order.cancel_requested) {
      // A day limit can rest. Cancel only our own unfilled remainder, including
      // after a lost POST response. A concurrent fill can make it final (409).
      try {
        await api(`/v1/orders/${encodeURIComponent(order.id)}`, 'DELETE');
      } catch (error) {
        if (error.status !== 409) console.warn(`Cancel failed for ${order.symbol}: ${error.message}`);
      }
    }
  }

  const { items } = await api('/v1/positions');
  if (!Array.isArray(items)) throw new Error('Missing positions snapshot');
  const held = new Map();
  for (const row of items) {
    const quantity = brokerNumber(row.qty);
    if (!Number.isFinite(quantity)) throw new Error('Invalid position quantity');
    if (quantity === 0) continue;
    if (!row.symbol || !row.asset_class) throw new Error('Incomplete position');
    if (quantity < 0 || row.asset_class !== 'option' || !Object.hasOwn(state.symbols, row.symbol)) {
      busy.add(row.symbol); // Unmanaged exposure blocks opening risk.
      continue;
    }
    if (held.has(row.symbol)) throw new Error('Duplicate position');
    held.set(row.symbol, row);
  }
  for (const [symbol, record] of Object.entries(state.symbols)) {
    const row = held.get(symbol);
    const prior = record.position;
    if (!row) {
      if (prior) record.lastTradeAt = now();
      record.position = null;
      continue;
    }
    const cost = brokerNumber(row.avg_cost);
    const opened = Date.parse(row.opened_at);
    record.position = {
      qty: String(row.qty),
      entryPrice: cost > 0 && Number.isFinite(cost) ? cost : prior?.entryPrice ?? null,
      openedAt: Number.isFinite(opened) ? opened : prior?.openedAt ?? (record.lastTradeAt || now()),
    };
  }
  return busy;
}

async function submit(ctx, symbol, reason, fields) {
  const { cfg, state, api, now } = ctx;
  if (!Number.isSafeInteger(state.seq + 1)) throw new Error('Invalid next sequence');
  const tag = `mf1.${cfg.commit}.${++state.seq}`;
  const record = state.symbols[symbol];
  record.lastTradeAt = now();
  if (fields.side === 'buy') record.buyTag = tag;
  // Reserve the tag and cooldown durably before an ambiguous network operation.
  save(cfg.file, state);
  const body = {
    client_order_id: tag, symbol, asset_class: 'option', time_in_force: 'day', ...fields,
  };
  try {
    const { order } = await api('/v1/orders', 'POST', body);
    console.log(`${tag} ${fields.side} ${fields.qty} ${symbol} (${reason}) ${order?.status ?? 'unknown'}`);
  } catch (error) {
    console.warn(`${tag} ${symbol}: ${error.message}. Checking broker state.`);
  }
}

async function readQuote(ctx, symbol) {
  try {
    return quote(await ctx.ticker(symbol), symbol, ctx.now());
  } catch (error) {
    console.warn(`${symbol}: ${error.message}`);
    return null;
  }
}

async function trade(ctx, account, busy) {
  const { cfg, state, now } = ctx;
  const blockedCoins = new Set();
  let submitted = false;
  for (const [symbol, record] of Object.entries(state.symbols)) {
    const { coin, expiry } = contract(symbol);
    if (record.position || now() - record.lastTradeAt < cfg.intervalMs) blockedCoins.add(coin);
    if (!record.position || busy.has(symbol) || expiry <= now()) continue;
    const reason = await exitReason(ctx, symbol, record.position, expiry);
    if (reason) {
      await submit(ctx, symbol, reason, {
        side: 'sell', type: 'market', position_effect: 'close', qty: record.position.qty,
      });
      submitted = true;
    }
  }

  if (submitted || busy.size || state.day.halted || account.at_cost || cfg.fraction === 0) return submitted;
  for (const symbol of cfg.symbols) {
    const instrument = contract(symbol);
    if (blockedCoins.has(instrument.coin) || instrument.expiry - now() < cfg.holdMs + HOUR) continue;
    const q = await readQuote(ctx, symbol);
    if (!q || !momentum(state.symbols[symbol], q, instrument.direction, cfg)) continue;
    const qty = sizeBuy(Number(account.equity), cfg.fraction, q, instrument);
    if (!qty) continue;
    await submit(ctx, symbol, 'momentum', {
      side: 'buy', type: 'limit', limit_price: String(q.ask), qty,
    });
    return true; // At most one new position per account snapshot.
  }
  return false;
}

async function cycle(ctx) {
  const { cfg, api, now, sleep } = ctx;
  const account = await api('/v1/account');
  const equity = brokerNumber(account.equity);
  if (!account.agent_id || !Number.isFinite(equity)) throw new Error('Account or equity unavailable');
  const state = load(cfg.file, account.agent_id, now());
  ctx.state = state;
  for (const symbol of cfg.symbols) {
    state.symbols[symbol] ??= { history: [], lastTradeAt: 0, position: null };
  }
  observeEquity(state, equity, now());
  save(cfg.file, state);
  const busy = await reconcile(ctx);
  if (await trade(ctx, account, busy)) {
    // Allow the venue to process the order. Check for resting limits even in ONCE.
    await sleep(1500);
    await reconcile(ctx);
  }
  save(cfg.file, state);
}

export async function runBot(env, { fetchImpl = fetch, now = Date.now, sleep = delay } = {}) {
  const cfg = config(env);
  const ctx = { cfg, ...client(cfg, fetchImpl), now, sleep };
  do {
    try {
      await cycle(ctx);
    } catch (error) {
      if (cfg.once) throw error;
      console.error(`Cycle failed: ${error.message}`);
    }
    if (!cfg.once) await sleep(cfg.pollMs);
  } while (!cfg.once);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runBot(process.env).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
