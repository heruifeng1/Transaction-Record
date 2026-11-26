from __future__ import annotations

import json
import os
import threading
import time
import uuid
from copy import deepcopy
from pathlib import Path
from typing import Any


class PaperTradingError(RuntimeError):
    pass


class PaperTradingEngine:
    """Single-user paper trading engine with JSON persistence.

    Positions are netted per canonical symbol. A positive signed quantity is long,
    a negative quantity is short. Orders are simulated locally and never sent to
    an exchange.
    """

    def __init__(self, state_file: Path, *, starting_balance: float = 100_000.0, fee_rate: float = 0.0005, leverage: float = 10.0):
        self.state_file = Path(state_file)
        self.starting_balance = max(1.0, float(starting_balance))
        self.fee_rate = max(0.0, float(fee_rate))
        self.leverage = max(1.0, float(leverage))
        self._lock = threading.RLock()
        self._quotes: dict[str, dict[str, float]] = {}
        self._state = self._load_state()

    def _blank_state(self) -> dict[str, Any]:
        return {
            "version": 1,
            "balance": self.starting_balance,
            "realized_pl": 0.0,
            "fees": 0.0,
            "positions": {},
            "orders": {},
            "executions": [],
            "updated_at": int(time.time() * 1000),
        }

    def _load_state(self) -> dict[str, Any]:
        try:
            raw = json.loads(self.state_file.read_text(encoding="utf-8"))
            if not isinstance(raw, dict):
                raise ValueError("paper state must be an object")
        except FileNotFoundError:
            raw = self._blank_state()
        except Exception:
            raw = self._blank_state()
        base = self._blank_state()
        base.update(raw)
        if not isinstance(base.get("positions"), dict):
            base["positions"] = {}
        if not isinstance(base.get("orders"), dict):
            base["orders"] = {}
        if not isinstance(base.get("executions"), list):
            base["executions"] = []
        return base

    def _save_unlocked(self) -> None:
        self.state_file.parent.mkdir(parents=True, exist_ok=True)
        self._state["updated_at"] = int(time.time() * 1000)
        tmp = self.state_file.with_suffix(self.state_file.suffix + ".tmp")
        tmp.write_text(json.dumps(self._state, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        os.replace(tmp, self.state_file)

    @staticmethod
    def _round(value: float, digits: int = 10) -> float:
        return round(float(value), digits)

    def reset(self) -> dict[str, Any]:
        with self._lock:
            self._state = self._blank_state()
            self._save_unlocked()
            return self.snapshot()

    def _quote_unlocked(self, symbol: str) -> float | None:
        row = self._quotes.get(symbol)
        return float(row["last"]) if row and row.get("last") is not None else None

    def update_market_bar(self, symbol: str, bar: dict[str, Any]) -> None:
        symbol = str(symbol or "").strip()
        if not symbol:
            return
        close = float(bar.get("close") or 0)
        if close <= 0:
            return
        high = float(bar.get("high") or close)
        low = float(bar.get("low") or close)
        ts = int(bar.get("time") or int(time.time() * 1000))
        with self._lock:
            self._quotes[symbol] = {"last": close, "high": high, "low": low, "time": ts}
            changed = self._match_working_orders_unlocked(symbol, high=high, low=low, last=close)
            if changed:
                self._save_unlocked()

    def update_quote(self, symbol: str, price: float, *, ts_ms: int | None = None) -> None:
        price = float(price)
        if price <= 0:
            return
        with self._lock:
            self._quotes[symbol] = {
                "last": price,
                "high": price,
                "low": price,
                "time": int(ts_ms or time.time() * 1000),
            }
            changed = self._match_working_orders_unlocked(symbol, high=price, low=price, last=price)
            if changed:
                self._save_unlocked()

    def quote(self, symbol: str) -> dict[str, Any] | None:
        with self._lock:
            row = self._quotes.get(symbol)
            return deepcopy(row) if row else None

    def _position_unlocked(self, symbol: str) -> dict[str, Any] | None:
        return self._state["positions"].get(symbol)

    def _unrealized_for_position_unlocked(self, pos: dict[str, Any]) -> float:
        qty = float(pos.get("qty") or 0)
        if qty <= 0:
            return 0.0
        avg = float(pos.get("avgPrice") or 0)
        last = self._quote_unlocked(str(pos.get("symbol") or "")) or avg
        side_sign = 1.0 if pos.get("side") == "buy" else -1.0
        return (last - avg) * qty * side_sign

    def _account_unlocked(self) -> dict[str, Any]:
        unrealized = sum(self._unrealized_for_position_unlocked(p) for p in self._state["positions"].values())
        balance = float(self._state.get("balance", self.starting_balance))
        margin = 0.0
        for p in self._state["positions"].values():
            last = self._quote_unlocked(str(p.get("symbol") or "")) or float(p.get("avgPrice") or 0)
            margin += abs(float(p.get("qty") or 0) * last) / self.leverage
        equity = balance + unrealized
        return {
            "id": "paper_account",
            "name": "Paper Trading",
            "currency": "USDT",
            "balance": self._round(balance),
            "equity": self._round(equity),
            "pl": self._round(unrealized),
            "realizedPl": self._round(float(self._state.get("realized_pl") or 0)),
            "fees": self._round(float(self._state.get("fees") or 0)),
            "margin": self._round(margin),
            "freeMargin": self._round(equity - margin),
            "initialMargin": self._round(margin),
            "maintenanceMargin": 0.0,
            "marginLevel": self._round((equity / margin * 100.0) if margin > 0 else 0.0),
            "leverage": self.leverage,
        }

    def _positions_unlocked(self) -> list[dict[str, Any]]:
        result = []
        for pos in self._state["positions"].values():
            row = deepcopy(pos)
            row["pl"] = self._round(self._unrealized_for_position_unlocked(pos))
            row["lastPrice"] = self._round(self._quote_unlocked(row["symbol"]) or row["avgPrice"])
            result.append(row)
        return sorted(result, key=lambda x: x.get("symbol", ""))

    def active_symbols(self) -> set[str]:
        """Canonical symbols that need background market updates.

        Working orders require prices for matching. Open positions also stay
        subscribed so account equity/P&L remains current while no browser is open.
        """
        with self._lock:
            symbols = {
                str(order.get("symbol") or "").strip()
                for order in self._state["orders"].values()
                if order.get("state") == "working" and str(order.get("symbol") or "").strip()
            }
            symbols.update(
                str(pos.get("symbol") or "").strip()
                for pos in self._state["positions"].values()
                if str(pos.get("symbol") or "").strip()
            )
            return symbols

    def snapshot(self) -> dict[str, Any]:
        with self._lock:
            return {
                "account": self._account_unlocked(),
                "positions": self._positions_unlocked(),
                "orders": [deepcopy(x) for x in self._state["orders"].values() if x.get("state") == "working"],
                "orderHistory": [deepcopy(x) for x in self._state["orders"].values() if x.get("state") != "working"],
                "executions": deepcopy(self._state["executions"][-500:]),
                "updatedAt": int(self._state.get("updated_at") or 0),
            }

    def _prospective_margin_unlocked(self, symbol: str, signed_qty: float, price: float) -> float:
        total = 0.0
        for sym, pos in self._state["positions"].items():
            if sym == symbol:
                continue
            last = self._quote_unlocked(sym) or float(pos.get("avgPrice") or 0)
            total += abs(float(pos.get("qty") or 0) * last) / self.leverage
        total += abs(signed_qty * price) / self.leverage
        return total

    def _apply_fill_unlocked(self, order: dict[str, Any], fill_price: float) -> None:
        symbol = order["symbol"]
        qty = float(order["qty"])
        side = order["side"]
        fill_sign = 1.0 if side == "buy" else -1.0
        pos = self._position_unlocked(symbol)
        old_signed = 0.0
        old_avg = 0.0
        if pos:
            old_signed = float(pos["qty"]) * (1.0 if pos["side"] == "buy" else -1.0)
            old_avg = float(pos["avgPrice"])
        new_signed = old_signed + fill_sign * qty

        account = self._account_unlocked()
        margin_after = self._prospective_margin_unlocked(symbol, new_signed, fill_price)
        if margin_after > max(0.0, float(account["equity"])) + 1e-9:
            order["state"] = "rejected"
            order["message"] = "保证金不足"
            order["updatedAt"] = int(time.time() * 1000)
            return

        realized = 0.0
        if old_signed and old_signed * fill_sign < 0:
            close_qty = min(abs(old_signed), qty)
            realized = (fill_price - old_avg) * close_qty * (1.0 if old_signed > 0 else -1.0)

        fee = abs(fill_price * qty) * self.fee_rate
        self._state["balance"] = float(self._state["balance"]) + realized - fee
        self._state["realized_pl"] = float(self._state.get("realized_pl") or 0) + realized
        self._state["fees"] = float(self._state.get("fees") or 0) + fee

        if abs(new_signed) < 1e-12:
            self._state["positions"].pop(symbol, None)
        else:
            if old_signed == 0 or old_signed * fill_sign > 0:
                # increasing same-side exposure
                previous_abs = abs(old_signed)
                avg = ((old_avg * previous_abs) + (fill_price * qty)) / (previous_abs + qty)
            elif abs(qty) > abs(old_signed):
                # reversal: excess starts a new position at fill price
                avg = fill_price
            else:
                # partial close: keep the original entry price
                avg = old_avg
            self._state["positions"][symbol] = {
                "id": symbol,
                "symbol": symbol,
                "side": "buy" if new_signed > 0 else "sell",
                "qty": self._round(abs(new_signed)),
                "avgPrice": self._round(avg),
                "updateTime": int(time.time() * 1000),
            }

        now_ms = int(time.time() * 1000)
        order["state"] = "filled"
        order["filledQty"] = qty
        order["avgPrice"] = self._round(fill_price)
        order["updatedAt"] = now_ms
        self._state["executions"].append({
            "id": "exec_" + uuid.uuid4().hex[:14],
            "orderId": order["id"],
            "symbol": symbol,
            "side": side,
            "qty": self._round(qty),
            "price": self._round(fill_price),
            "time": now_ms,
            "fee": self._round(fee),
            "realizedPl": self._round(realized),
        })
        if len(self._state["executions"]) > 2000:
            self._state["executions"] = self._state["executions"][-2000:]

    def _match_working_orders_unlocked(self, symbol: str, *, high: float, low: float, last: float) -> bool:
        changed = False
        for order in list(self._state["orders"].values()):
            if order.get("state") != "working" or order.get("symbol") != symbol:
                continue
            side = order.get("side")
            typ = order.get("type")
            fill_price: float | None = None
            if typ == "market":
                fill_price = last
            elif typ == "limit":
                limit_price = float(order.get("price") or 0)
                if limit_price > 0 and ((side == "buy" and low <= limit_price) or (side == "sell" and high >= limit_price)):
                    fill_price = limit_price
            elif typ == "stop":
                stop_price = float(order.get("stopPrice") or 0)
                if stop_price > 0 and ((side == "buy" and high >= stop_price) or (side == "sell" and low <= stop_price)):
                    fill_price = stop_price
            if fill_price is not None:
                self._apply_fill_unlocked(order, fill_price)
                changed = True
        return changed

    def place_order(self, payload: dict[str, Any], *, market_price: float | None = None) -> dict[str, Any]:
        symbol = str(payload.get("symbol") or "").strip()
        side = str(payload.get("side") or "").strip().lower()
        typ = str(payload.get("type") or "market").strip().lower()
        try:
            qty = float(payload.get("qty") or 0)
        except (TypeError, ValueError):
            qty = 0
        if not symbol:
            raise PaperTradingError("symbol 不能为空")
        if side not in {"buy", "sell"}:
            raise PaperTradingError("side 必须为 buy 或 sell")
        if typ not in {"market", "limit", "stop"}:
            raise PaperTradingError("暂时只支持市价、限价和止损单")
        if qty <= 0:
            raise PaperTradingError("数量必须大于 0")
        price = float(payload.get("price") or payload.get("limitPrice") or 0)
        stop_price = float(payload.get("stopPrice") or 0)
        if typ == "limit" and price <= 0:
            raise PaperTradingError("限价单需要有效价格")
        if typ == "stop" and stop_price <= 0:
            raise PaperTradingError("止损单需要有效触发价")

        now_ms = int(time.time() * 1000)
        order = {
            "id": "ord_" + uuid.uuid4().hex[:14],
            "symbol": symbol,
            "side": side,
            "type": typ,
            "qty": self._round(qty),
            "price": self._round(price) if price > 0 else 0.0,
            "stopPrice": self._round(stop_price) if stop_price > 0 else 0.0,
            "state": "working",
            "filledQty": 0.0,
            "avgPrice": 0.0,
            "createdAt": now_ms,
            "updatedAt": now_ms,
        }
        with self._lock:
            self._state["orders"][order["id"]] = order
            if market_price and market_price > 0:
                self._quotes[symbol] = {"last": market_price, "high": market_price, "low": market_price, "time": now_ms}
            quote = self._quote_unlocked(symbol)
            if typ == "market":
                if not quote or quote <= 0:
                    self._state["orders"].pop(order["id"], None)
                    raise PaperTradingError("当前没有可用市场价格")
                self._apply_fill_unlocked(order, quote)
            else:
                row = self._quotes.get(symbol)
                if row:
                    self._match_working_orders_unlocked(symbol, high=row["high"], low=row["low"], last=row["last"])
            self._save_unlocked()
            return deepcopy(order)

    def cancel_order(self, order_id: str) -> dict[str, Any]:
        with self._lock:
            order = self._state["orders"].get(str(order_id))
            if not order:
                raise PaperTradingError("订单不存在")
            if order.get("state") != "working":
                raise PaperTradingError("订单已结束，无法撤销")
            order["state"] = "cancelled"
            order["updatedAt"] = int(time.time() * 1000)
            self._save_unlocked()
            return deepcopy(order)

    def modify_order(self, order_id: str, payload: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            order = self._state["orders"].get(str(order_id))
            if not order:
                raise PaperTradingError("订单不存在")
            if order.get("state") != "working":
                raise PaperTradingError("订单已结束，无法修改")
            if payload.get("qty") is not None:
                qty = float(payload.get("qty") or 0)
                if qty <= 0:
                    raise PaperTradingError("数量必须大于 0")
                order["qty"] = self._round(qty)
            if payload.get("price") is not None or payload.get("limitPrice") is not None:
                price = float(payload.get("price") or payload.get("limitPrice") or 0)
                if order["type"] == "limit" and price <= 0:
                    raise PaperTradingError("限价必须大于 0")
                order["price"] = self._round(price)
            if payload.get("stopPrice") is not None:
                stop_price = float(payload.get("stopPrice") or 0)
                if order["type"] == "stop" and stop_price <= 0:
                    raise PaperTradingError("触发价必须大于 0")
                order["stopPrice"] = self._round(stop_price)
            order["updatedAt"] = int(time.time() * 1000)
            row = self._quotes.get(order["symbol"])
            if row:
                self._match_working_orders_unlocked(order["symbol"], high=row["high"], low=row["low"], last=row["last"])
            self._save_unlocked()
            return deepcopy(order)

    def close_position(self, position_id: str, *, market_price: float | None = None, qty: float | None = None) -> dict[str, Any]:
        with self._lock:
            pos = self._state["positions"].get(str(position_id))
            if not pos:
                raise PaperTradingError("持仓不存在")
            close_qty = float(qty) if qty is not None else float(pos["qty"])
            if close_qty <= 0 or close_qty > float(pos["qty"]) + 1e-12:
                raise PaperTradingError("平仓数量无效")
            symbol = pos["symbol"]
            side = "sell" if pos["side"] == "buy" else "buy"
        return self.place_order({"symbol": symbol, "side": side, "type": "market", "qty": close_qty}, market_price=market_price)
