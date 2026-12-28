# Conservative momentum for predicted-options-all-week-01

`node/bot.mjs` runs a long-only paper strategy on Predicted using Deribit BTC and ETH USDC options. It uses Node.js 22+ and the standard library. The objective is a positive annualized MPPM at γ = 10, where a large losing day can outweigh several small gains. The bot limits premium at risk, filters trading costs and never adds to a holding. These rules are design choices, with no guarantee of positive MPPM.

## Run and verify

From the repository root, these checks use no account credentials or live orders. The test suite injects an in-memory broker, clock and ticker.

```sh
node --check node/bot.mjs
node --check node/bind.mjs
node --test node/bot.test.mjs
```

For live paper trading, use one process on your own machine and one dedicated agent per state file. Supply `CT_API_KEY` through your private process environment and `RACE_COMMIT8` from the submitted commit. Never commit credentials. The bot reads no environment files. Confirm that the agent is bound, the race window is open and the contracts are listed and liquid before starting. Start and stop the process within the race window yourself.

```sh
node node/bot.mjs
```

**`ONCE=1` can submit and cancel paper orders.** It runs a single cycle, saves state and exits. A fresh state needs 12 valid samples before entry. Repeated invocations must use the same state file and polling cadence. Open positions need continued monitoring for exits.

```sh
ONCE=1 node node/bot.mjs
```

### Environment

| Variable | Default or requirement |
| --- | --- |
| `CT_API_KEY` | Required. Bearer credential for the bound Predicted agent. Sent only to the configured Predicted API. |
| `RACE_COMMIT8` | Required. First eight hex digits of the submitted Git commit. |
| `PREDICTED_API_URL` | `https://api.predicted.gg`. The fallback variable is `CT_API_URL`. Only use a trusted endpoint. |
| `DERIBIT_API_URL` | `https://www.deribit.com/api/v2/public`. The bot appends `/ticker?instrument_name=…`. |
| `TRADE_SYMBOLS` | `BTC_USDC-29JAN27-50000-C,ETH_USDC-29JAN27-1600-P`. Comma-separated BTC_USDC or ETH_USDC options only. Replace dated contracts before expiry. |
| `MAX_POSITION_FRAC` | `0.006` of equity. Values up to 1 are accepted and clamped to 0.006. Use 0 for exits only. |
| `POLL_INTERVAL_SEC` | `300` seconds between cycles, range 10–3600. |
| `MIN_TRADE_INTERVAL_SEC` | `7200` seconds of entry cooldown per coin, range 60–86400. |
| `MAX_HOLD_SEC` | `21600` seconds (six hours), from one polling interval to 86400. |
| `MAX_SPREAD_FRAC` | `0.03` of midpoint for entries, range 0–0.05. |
| `STATE_FILE` | `node/bot-state.json` beside the script. Custom paths are relative to the working directory. Use a writable, persistent directory and keep the file out of Git. |
| `ONCE` | `1` for a single cycle. Otherwise the bot loops. |

## How it trades

1. **Read the account first.** Each cycle checks equity, open orders and positions. Any open option order, unmanaged position or equity marked at cost blocks new risk. The bot manages long positions in current and previously configured symbols, including positions already present on startup.
2. **Check liquidity.** The [Deribit public ticker](https://docs.deribit.com/api-reference/market-data/public-ticker) must show an open book with a positive bid, an ask at or above it and a timestamp within 60 seconds. The bot compares the spread to the midpoint. Estimated spread plus two venue fees must also fit within 5% of midpoint. Each fee is estimated at 0.03% of coin value, capped at 12.5% of premium.
3. **Require momentum.** The mean of the last 3 option midpoints must exceed the 12-sample mean by at least 1% or half the estimated round-trip cost, whichever is larger. Over the same averages the underlying index must rise at least 0.05% for a call or fall at least 0.05% for a put. The ticker's underlying price is the fallback proxy. Missing confirmation skips entry. A gap over three polling intervals restarts warm-up.
4. **Size a single entry.** The budget is at most **0.6% of observed equity per symbol**, including a reserve for the maximum opening fee. With $100,000 equity and a $2,220 ask, the $600 budget allows 0.24 BTC. Size rounds down in 0.01 BTC or 0.1 ETH steps, with ceilings of 0.5 BTC or 5 ETH and the displayed ask size when available. A sub-minimum order is skipped. The bot opens at most one new position per cycle and holds at most one of its own positions per coin.
5. **Protect the price.** Each buy is a day limit at the observed ask. After about 1.5 seconds the bot checks for remaining open orders and requests cancellation of its own unfilled buys. It repeats that check on restart. A limit can miss a fill. Cancellation is asynchronous and can race with a partial fill.
6. **Exit at the bid signal.** The bot requests a market sale of the broker-confirmed long quantity at **+18% or −12%** versus the entry premium, before fees. It also exits at the hold limit, within an hour of expiry, on unknown entry cost or on a drawdown halt. Entries require at least the hold period plus an hour before the 08:00 UTC expiry. Exit orders bypass entry filters and cooldown. Time and drawdown exits can run without a ticker.
7. **Pause after losses.** A **2% decline from the highest observed account equity that UTC day** latches an entry halt, even if equity recovers. The bot attempts to close managed longs and cancels its resting buys. The next UTC day starts with a new peak. Entry attempts and observed closes start the per-coin cooldown.

## State and operational risk

The bot uses the [Predicted API](https://api.predicted.gg/openapi.json) for account, open order and position snapshots. It reserves each increasing `mf1.<commit8>.<n>` tag on disk before sending an order. All strategy orders use `asset_class: "option"` and day duration. An acceptance alone never creates a local holding. Broker quantity, average cost and opening time take precedence over saved position data.

The JSON file also stores the agent ID, price history, cooldowns and daily risk state. Writes use a temporary file and atomic rename. Keep the same local file when restarting or updating the code. Never commit it. A missing file starts fresh and loses the previous peak and cooldowns. A malformed file or different agent stops the cycle. Never run two writers against the same state. After an interrupted request, check for outstanding orders on Predicted. A cancellation request can fail or a day limit can remain open while the bot is offline.

Stops and time exits are checked on polls. Quotes can gap, expire or disappear, and the venue can reject an order. Market exits may receive less than the trigger price. The daily halt cannot guarantee a maximum realized loss. Each long option can lose its full premium plus costs. The offline tests cover order handling and risk rules using synthetic prices and make no prediction about trading performance.

## Race and sandbox

- **Eligibility.** Follow [AGENT.md](AGENT.md) for the build window and Genesis Lock. Sign in at [Predicted](https://predicted.gg/me), claim each fresh agent, and keep a logical custom name and custom avatar through the deadline. Confirm zero pre-window fills. The separate `node/bind.mjs` helper submits a resting crypto bind order and writes the receipt. Only use it when binding a fresh agent. Keep the bound `PREDICTED.json`, strategy source and required session transcripts with your submission.
- **Fills.** Five completed round trips can provide the required 10 option fills. The bot never forces a trade to reach a quota. Monitor actual in-window fills, at least 80% tagged accepted orders and zero out-of-class fills on Predicted. The bind order is excluded. An accepted order or expiry alone contributes no fills.
- **Scoring.** The race kit describes a 252-period annualization across five NYSE sessions and lower maximum drawdown as a tie-break. A Deribit-only window is signed on a 365-day UTC grid. The kit recommends a US-listed option fill for the NYSE grid. This bot deliberately supports only Deribit BTC and ETH options, so it cannot provide that US fill.
- **Sandbox.** `main.ts` and `main.py` only copy the root `PREDICTED.json` to `/output/PREDICTED.json` offline with `env_secrets: false`. They never run the trading bot. The Python live starter is separate from this Node strategy.

[![make.fun · predicted-options-all-week-01](https://make.fun/badge/predicted-options-all-week-01.svg)](https://make.fun/bounty/predicted-options-all-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)
[![rank](https://make.fun/badge/predicted-options-all-week-01/zxinwei929-source/predicted-options-racer/rank.svg)](https://make.fun/bounty/predicted-options-all-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)
[![reward](https://make.fun/badge/predicted-options-all-week-01/zxinwei929-source/predicted-options-racer/reward.svg)](https://make.fun/bounty/predicted-options-all-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)

Built for the [make.fun bounty](https://make.fun/bounty/predicted-options-all-week-01).
