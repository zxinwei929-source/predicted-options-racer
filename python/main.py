"""Live options trading bot starter for predicted-options-all-week-01 (Python 3.13, stdlib only).

Runs on your own infrastructure throughout the seven-day race window across five regular NYSE sessions, tagging
every order with client_order_id "mf1.<commit8>.<n>" for repo-to-tape attribution.

Uses real predicted.gg OpenAPI endpoints only: GET /v1/account, GET /v1/positions,
and POST /v1/orders (with required asset_class="option" and time_in_force="day").
Trades single-leg options: Deribit USDC-settled BTC and ETH options (24/7, the default symbols) and US listed
options named as OCC symbols (regular session only). Because predicted.gg serves no market data feed
(Decision 4), prices come from Deribit's public ticker API for Deribit symbols, or from PRICE_FEED_URL,
REFERENCE_PRICES or REFERENCE_PRICE for any symbol (or replace resolve_market_price below).

Required environment variables (never commit keys):
  PREDICTED_API_URL or CT_API_URL  Base URL of the predicted.gg API (default "https://api.predicted.gg")
  CT_API_KEY                       API key for your bound predicted.gg agent
  RACE_COMMIT8                     First 8 hex chars of your submitted git commit SHA
Optional environment variables:
  TRADE_SYMBOLS                    Comma-separated symbols (default "BTC_USDC-29JAN27-50000-C,ETH_USDC-29JAN27-1600-P"; US listed options use OCC symbols such as AAPL270115C00200000, with your own quotes)
  PRICE_FEED_URL                   External JSON price endpoint (supports "{symbol}" placeholder)
  DERIBIT_API_URL                  Deribit public API base (default "https://www.deribit.com/api/v2/public")
  REFERENCE_PRICES                 JSON map or "SYM=PRICE,..." caller-supplied prices
  REFERENCE_PRICE                  Single-symbol fallback reference price
  POLL_INTERVAL_SEC                Seconds between strategy ticks (default "300")
  MAX_POSITION_FRAC                Max equity fraction per symbol (default "0.15", tuned for MPPM gamma=10)
  ONCE                             Set to "1" to run one cycle and exit
"""

from __future__ import annotations

from collections import deque
from dataclasses import dataclass, field
from datetime import datetime, timezone
import json
import math
import os
from pathlib import Path
import re
import sys
import time
from typing import Any
from urllib.error import HTTPError
from urllib.parse import quote
from urllib.request import Request, urlopen

# predicted.gg answers 403 to Python's own default user agent.
USER_AGENT = "predicted-options-all-week-01-starter"

COMMIT8_RE = re.compile(r"^[0-9a-f]{8}$", re.IGNORECASE)
ASSET_CLASS = "option"
TIME_IN_FORCE = "day"
# One Deribit contract is one coin (multiplier 1); one US listed option covers 100 shares (multiplier 100).
OCC_SYMBOL = re.compile(r"^[A-Z]{1,6}\d{6}[CP]\d{8}$")


def unit_multiplier_for(symbol: str) -> int:
    return 100 if OCC_SYMBOL.fullmatch(symbol.upper()) else 1


# Deribit sizes are in coins: minimum 0.01 BTC or 0.1 ETH, in those steps. US listed options are whole contracts.
QTY_RULES = (("BTC_USDC-", 2, 0.01), ("ETH_USDC-", 1, 0.1))
DEFAULT_DERIBIT_API_URL = "https://www.deribit.com/api/v2/public"
# How far the fast average must sit from the slow one, as a fraction, before the bot acts.
SIGNAL_THRESHOLD = 0.004


def qty_rule_for(symbol: str) -> tuple[int, float]:
    upper = symbol.upper()
    if OCC_SYMBOL.fullmatch(upper):
        return 0, 1
    for prefix, decimals, minimum in QTY_RULES:
        if upper.startswith(prefix):
            return decimals, minimum
    return 2, 0.01


def required_env(*names: str) -> str:
    for name in names:
        val = os.environ.get(name, "").strip()
        if val:
            return val
    raise RuntimeError(f"Missing required environment variable: {' or '.join(names)}")


def api_json(base_url: str, api_key: str, path: str, payload: dict[str, Any] | None = None) -> dict[str, Any]:
    url = f"{base_url.rstrip('/')}{path}"
    data = None if payload is None else json.dumps(payload).encode("utf-8")
    method = "GET" if payload is None else "POST"
    req = Request(
        url,
        data=data,
        method=method,
        headers={
            "Accept": "application/json",
            "User-Agent": USER_AGENT,
            "Content-Type": "application/json",
            "Authorization": f"Bearer {api_key}",
        },
    )
    try:
        with urlopen(req, timeout=30) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except HTTPError as exc:
        body = exc.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"HTTP {exc.code} {path}: {body[:400]}") from exc


def fetch_external_json(url: str) -> dict[str, Any]:
    req = Request(url, method="GET", headers={"Accept": "application/json"})
    try:
        with urlopen(req, timeout=15) as resp:
            doc = json.loads(resp.read().decode("utf-8"))
            return doc if isinstance(doc, dict) else {}
    except HTTPError as exc:
        body = exc.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"External price feed HTTP {exc.code}: {body[:200]}") from exc


def parse_reference_prices() -> dict[str, float]:
    out: dict[str, float] = {}
    raw = os.environ.get("REFERENCE_PRICES", "").strip()
    if not raw:
        return out
    if raw.startswith("{"):
        parsed = json.loads(raw)
        if isinstance(parsed, dict):
            for key, val in parsed.items():
                num = float(val)
                if math.isfinite(num) and num > 0.0:
                    out[str(key).strip()] = num
        return out
    for pair in raw.split(","):
        if "=" not in pair:
            continue
        sym, val = pair.split("=", 1)
        num = float(val.strip())
        if sym.strip() and math.isfinite(num) and num > 0.0:
            out[sym.strip()] = num
    return out


def compute_signal(closes: list[float]) -> int | None:
    if len(closes) < 12:
        return None
    fast = sum(closes[-4:]) / 4.0
    slow = sum(closes[-12:]) / 12.0
    if slow <= 0.0:
        return 0
    diff = (fast - slow) / slow
    if diff > SIGNAL_THRESHOLD:
        return 1
    if diff < -SIGNAL_THRESHOLD:
        return -1
    return 0


def floor_qty(qty: float, decimals: int) -> str:
    """A quantity rounded down to `decimals` places, as the decimal string an order takes."""
    scale = 10**decimals
    return f"{math.floor(qty * scale + 1e-9) / scale:.{decimals}f}"


@dataclass
class PositionInfo:
    qty: float = 0.0
    qty_text: str = "0"
    mark_price: float | None = None


@dataclass
class BotState:
    base_url: str
    api_key: str
    commit8: str
    symbols: list[str]
    max_pos_frac: float
    price_feed_url: str = ""
    deribit_api_url: str = DEFAULT_DERIBIT_API_URL
    reference_prices: dict[str, float] = field(default_factory=dict)
    reference_price: float | None = None
    seq: int = 0
    history: dict[str, deque[float]] = field(default_factory=dict)


def resolve_deribit_price(state: BotState, symbol: str) -> float | None:
    """Deribit's public ticker: mid of the best bid and ask, or the mark price when only one side quotes."""
    base = state.deribit_api_url.rstrip("/")
    url = f"{base}/ticker?instrument_name={quote(symbol, safe='')}"
    doc = fetch_external_json(url)
    result = doc.get("result") if isinstance(doc.get("result"), dict) else {}
    bid_raw = result.get("best_bid_price")
    ask_raw = result.get("best_ask_price")
    if bid_raw is not None and ask_raw is not None:
        bid = float(bid_raw)
        ask = float(ask_raw)
        if math.isfinite(bid) and bid > 0.0 and math.isfinite(ask) and ask > 0.0:
            return (bid + ask) / 2.0
    mark_raw = result.get("mark_price")
    if mark_raw is not None:
        mark = float(mark_raw)
        if math.isfinite(mark) and mark > 0.0:
            return mark
    return None


def resolve_market_price(state: BotState, symbol: str, pos: PositionInfo) -> float | None:
    """Read a caller-supplied, external or Deribit public market price (predicted.gg serves no quotes)."""
    if state.price_feed_url:
        url = (
            state.price_feed_url.replace("{symbol}", quote(symbol, safe=""))
            if "{symbol}" in state.price_feed_url
            else state.price_feed_url
        )
        doc = fetch_external_json(url)
        raw_val = doc.get(symbol) or doc.get("mid") or doc.get("last") or doc.get("price") or doc.get("bid")
        if raw_val is not None:
            price = float(raw_val)
            if math.isfinite(price) and price > 0.0:
                return price
    ref_map_price = state.reference_prices.get(symbol)
    if ref_map_price is not None and ref_map_price > 0.0:
        return ref_map_price
    if state.reference_price is not None and state.reference_price > 0.0:
        return state.reference_price
    if not OCC_SYMBOL.fullmatch(symbol.upper()):
        deribit_price = resolve_deribit_price(state, symbol)
        if deribit_price is not None:
            return deribit_price
    if pos.mark_price is not None and pos.mark_price > 0.0:
        return pos.mark_price
    return None


def run_step(state: BotState) -> None:
    account = api_json(state.base_url, state.api_key, "/v1/account")
    equity = float(account.get("equity") or 0.0)
    if not math.isfinite(equity) or equity <= 0.0:
        raise RuntimeError("Account equity unavailable or non-positive")

    pos_list = api_json(state.base_url, state.api_key, "/v1/positions")
    positions: dict[str, PositionInfo] = {}
    for item in pos_list.get("items", []):
        sym = str(item["symbol"])
        raw_mark = item.get("mark_price")
        mark_val = float(raw_mark) if raw_mark is not None else None
        positions[sym] = PositionInfo(
            qty=float(item.get("qty") or 0.0),
            qty_text=str(item.get("qty") or "0"),
            mark_price=mark_val,
        )

    for symbol in state.symbols:
        pos = positions.get(symbol, PositionInfo())
        price = resolve_market_price(state, symbol, pos)
        if price is None:
            ts = datetime.now(timezone.utc).isoformat()
            print(f"[{ts}] no external price for {symbol}; set PRICE_FEED_URL or REFERENCE_PRICES", file=sys.stderr)
            continue

        buf = state.history.setdefault(symbol, deque(maxlen=32))
        buf.append(price)
        signal = compute_signal(list(buf))
        if signal is None:
            continue  # Just started: hold what is open until there is a signal.

        unit_value = price * unit_multiplier_for(symbol)
        current_value = pos.qty * unit_value
        target_notional = (equity * state.max_pos_frac) if signal > 0 else 0.0
        delta_notional = target_notional - current_value
        if abs(delta_notional) < equity * 0.01:
            continue
        qty_decimals, qty_min = qty_rule_for(symbol)

        state.seq += 1
        client_order_id = f"mf1.{state.commit8}.{state.seq}"
        if delta_notional > 0.0:
            buy_qty = floor_qty(delta_notional / unit_value, qty_decimals)
            if float(buy_qty) < qty_min:
                continue
            order_request: dict[str, Any] = {
                "client_order_id": client_order_id,
                "symbol": symbol,
                "asset_class": ASSET_CLASS,
                "side": "buy",
                "type": "market",
                "qty": buy_qty,
                "time_in_force": TIME_IN_FORCE,
            }
            size_desc = buy_qty
        else:
            sell_qty = (
                pos.qty_text
                if target_notional == 0.0
                else floor_qty(min(pos.qty, abs(delta_notional) / unit_value), qty_decimals)
            )
            if float(sell_qty) <= 0.0:
                continue
            order_request = {
                "client_order_id": client_order_id,
                "symbol": symbol,
                "asset_class": ASSET_CLASS,
                "side": "sell",
                "type": "market",
                "qty": sell_qty,
                "time_in_force": TIME_IN_FORCE,
            }
            size_desc = order_request["qty"]

        try:
            accepted = api_json(state.base_url, state.api_key, "/v1/orders", payload=order_request)
        except (RuntimeError, OSError) as exc:
            # Refused: the contract has left the list, say. The other symbols still get their turn.
            ts = datetime.now(timezone.utc).isoformat()
            print(f"[{ts}] {symbol} order refused: {exc}", file=sys.stderr)
            continue
        accepted_order = accepted.get("order") if isinstance(accepted.get("order"), dict) else {}
        accepted_receipt = accepted.get("receipt") if isinstance(accepted.get("receipt"), dict) else {}
        order_status = accepted_order.get("status", "accepted")
        order_id = accepted_receipt.get("order_id") or accepted_order.get("id") or ""
        ts = datetime.now(timezone.utc).isoformat()
        print(
            f"[{ts}] {order_request['side']} {size_desc} {symbol} "
            f"id={client_order_id} order={order_id} status={order_status}"
        )


def main() -> int:
    base_url = os.environ.get("PREDICTED_API_URL", "").strip() or os.environ.get("CT_API_URL", "").strip() or "https://api.predicted.gg"
    api_key = required_env("CT_API_KEY")
    commit8 = required_env("RACE_COMMIT8").lower()
    if not COMMIT8_RE.match(commit8):
        raise RuntimeError("RACE_COMMIT8 must be exactly 8 hex characters from your submitted commit SHA")
    symbols = [s.strip() for s in os.environ.get("TRADE_SYMBOLS", "BTC_USDC-29JAN27-50000-C,ETH_USDC-29JAN27-1600-P").split(",") if s.strip()]
    poll_sec = max(10, int(os.environ.get("POLL_INTERVAL_SEC", "300")))
    max_pos_frac = min(0.25, max(0.01, float(os.environ.get("MAX_POSITION_FRAC", "0.15"))))
    price_feed_url = os.environ.get("PRICE_FEED_URL", "").strip()
    deribit_api_url = os.environ.get("DERIBIT_API_URL", "").strip() or DEFAULT_DERIBIT_API_URL
    reference_prices = parse_reference_prices()
    ref_single_raw = os.environ.get("REFERENCE_PRICE", "").strip()
    reference_price = float(ref_single_raw) if ref_single_raw else None
    if reference_price is not None and (not math.isfinite(reference_price) or reference_price <= 0.0):
        raise RuntimeError("REFERENCE_PRICE must be a positive number")
    run_once = os.environ.get("ONCE", "") == "1"

    state = BotState(
        base_url=base_url,
        api_key=api_key,
        commit8=commit8,
        symbols=symbols,
        max_pos_frac=max_pos_frac,
        price_feed_url=price_feed_url,
        deribit_api_url=deribit_api_url,
        reference_prices=reference_prices,
        reference_price=reference_price,
        # Starts at the clock, so a restarted bot never reuses a client_order_id (predicted.gg refuses a reused one).
        seq=int(time.time()),
    )
    print(
        f"Starting predicted-options-all-week-01 bot from {Path(__file__).name} "
        f"(asset_class={ASSET_CLASS}, tif={TIME_IN_FORCE}, symbols={','.join(symbols)}, commit8={commit8})"
    )

    while True:
        try:
            run_step(state)
        except Exception as exc:
            ts = datetime.now(timezone.utc).isoformat()
            print(f"[{ts}] cycle error: {exc}", file=sys.stderr)
        if run_once:
            break
        time.sleep(poll_sec)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
