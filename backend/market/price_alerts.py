from __future__ import annotations

import json
import math
import os
import threading
import time
import uuid
from copy import deepcopy
from pathlib import Path
from typing import Any


class PriceAlertError(RuntimeError):
    pass


class PriceAlertEngine:
    """Single-user persistent price-alert engine.

    Alerts are evaluated from the same server-side market stream used by paper
    trading, so they keep working while every browser page is closed.

    Supported conditions:
      * cross: price crosses the alert price in either direction
      * above: price enters the region at/above the alert price
      * below: price enters the region at/below the alert price

    Frequency can be ``once`` (disable after first trigger) or ``repeat``
    (re-arm automatically after price exits and later re-enters/crosses).
    """

    CONDITIONS = {"cross", "above", "below"}
    FREQUENCIES = {"once", "repeat"}

    def __init__(self, state_file: Path, *, max_events: int = 500) -> None:
        self.state_file = Path(state_file)
        self.max_events = max(50, int(max_events))
        self._lock = threading.RLock()
        self._quotes: dict[str, dict[str, float]] = {}
        # Runtime baselines are deliberately not restored from disk. After a
        # process restart the first market update establishes a fresh baseline,
        # preventing a stale pre-restart price from creating a false crossing.
        self._runtime_last: dict[str, float] = {}
        self._state = self._load_state()

    @staticmethod
    def _now_ms() -> int:
        return int(time.time() * 1000)

    def _blank_state(self) -> dict[str, Any]:
        return {
            "version": 1,
            "alerts": {},
            "events": [],
            "updated_at": self._now_ms(),
        }

    def _load_state(self) -> dict[str, Any]:
        try:
            raw = json.loads(self.state_file.read_text(encoding="utf-8"))
            if not isinstance(raw, dict):
                raise ValueError("alert state must be an object")
        except FileNotFoundError:
            raw = self._blank_state()
        except Exception:
            raw = self._blank_state()
        state = self._blank_state()
        state.update(raw)
        if not isinstance(state.get("alerts"), dict):
            state["alerts"] = {}
        if not isinstance(state.get("events"), list):
            state["events"] = []
        return state

    def _save_unlocked(self) -> None:
        self.state_file.parent.mkdir(parents=True, exist_ok=True)
        self._state["updated_at"] = self._now_ms()
        if len(self._state["events"]) > self.max_events:
            self._state["events"] = self._state["events"][-self.max_events :]
        tmp = self.state_file.with_suffix(self.state_file.suffix + ".tmp")
        tmp.write_text(json.dumps(self._state, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        os.replace(tmp, self.state_file)

    @staticmethod
    def _validate_price(value: Any) -> float:
        try:
            price = float(value)
        except (TypeError, ValueError) as exc:
            raise PriceAlertError("警报价格无效") from exc
        if not math.isfinite(price) or price <= 0:
            raise PriceAlertError("警报价格必须大于 0")
        return price

    @classmethod
    def _validate_condition(cls, value: Any) -> str:
        condition = str(value or "cross").strip().lower()
        if condition not in cls.CONDITIONS:
            raise PriceAlertError(f"不支持的警报条件: {value}")
        return condition

    @classmethod
    def _validate_frequency(cls, value: Any) -> str:
        frequency = str(value or "once").strip().lower()
        if frequency not in cls.FREQUENCIES:
            raise PriceAlertError(f"不支持的警报频率: {value}")
        return frequency

    def quote(self, symbol: str) -> dict[str, Any] | None:
        with self._lock:
            row = self._quotes.get(str(symbol or "").strip())
            return deepcopy(row) if row else None

    def active_symbols(self) -> set[str]:
        with self._lock:
            return {
                str(row.get("symbol") or "").strip()
                for row in self._state["alerts"].values()
                if row.get("enabled", True) and str(row.get("symbol") or "").strip()
            }

    def list_alerts(self, symbol: str | None = None, *, include_disabled: bool = True) -> list[dict[str, Any]]:
        symbol = str(symbol or "").strip()
        with self._lock:
            rows = []
            for row in self._state["alerts"].values():
                if symbol and row.get("symbol") != symbol:
                    continue
                if not include_disabled and not row.get("enabled", True):
                    continue
                rows.append(deepcopy(row))
            return sorted(rows, key=lambda x: (str(x.get("symbol") or ""), float(x.get("price") or 0), str(x.get("id") or "")))

    def get_alert(self, alert_id: str) -> dict[str, Any] | None:
        with self._lock:
            row = self._state["alerts"].get(str(alert_id))
            return deepcopy(row) if row else None

    def create_alert(
        self,
        *,
        symbol: str,
        price: Any,
        condition: Any = "cross",
        frequency: Any = "once",
        enabled: bool = True,
        current_price: float | None = None,
    ) -> dict[str, Any]:
        symbol = str(symbol or "").strip()
        if not symbol:
            raise PriceAlertError("symbol 不能为空")
        alert_price = self._validate_price(price)
        condition_value = self._validate_condition(condition)
        frequency_value = self._validate_frequency(frequency)
        now = self._now_ms()
        alert_id = "pa_" + uuid.uuid4().hex[:20]
        baseline = None
        if current_price is not None:
            try:
                baseline_value = float(current_price)
                if math.isfinite(baseline_value) and baseline_value > 0:
                    baseline = baseline_value
            except (TypeError, ValueError):
                baseline = None
        row = {
            "id": alert_id,
            "symbol": symbol,
            "price": alert_price,
            "condition": condition_value,
            "frequency": frequency_value,
            "enabled": bool(enabled),
            "lastPrice": baseline,
            "lastTriggeredAt": 0,
            "triggerCount": 0,
            "createdAt": now,
            "updatedAt": now,
        }
        with self._lock:
            self._state["alerts"][alert_id] = row
            if baseline is not None:
                self._runtime_last[alert_id] = baseline
            self._save_unlocked()
            return deepcopy(row)

    def update_alert(self, alert_id: str, patch: dict[str, Any], *, current_price: float | None = None) -> dict[str, Any]:
        alert_id = str(alert_id or "").strip()
        if not isinstance(patch, dict):
            raise PriceAlertError("警报设置格式无效")
        with self._lock:
            row = self._state["alerts"].get(alert_id)
            if not row:
                raise PriceAlertError("警报不存在")
            if "price" in patch:
                row["price"] = self._validate_price(patch.get("price"))
            if "condition" in patch:
                row["condition"] = self._validate_condition(patch.get("condition"))
            if "frequency" in patch:
                row["frequency"] = self._validate_frequency(patch.get("frequency"))
            if "enabled" in patch:
                row["enabled"] = bool(patch.get("enabled"))
            if current_price is not None:
                try:
                    p = float(current_price)
                    if math.isfinite(p) and p > 0:
                        row["lastPrice"] = p
                        self._runtime_last[alert_id] = p
                except (TypeError, ValueError):
                    pass
            row["updatedAt"] = self._now_ms()
            self._save_unlocked()
            return deepcopy(row)

    def delete_alert(self, alert_id: str) -> dict[str, Any]:
        alert_id = str(alert_id or "").strip()
        with self._lock:
            row = self._state["alerts"].pop(alert_id, None)
            if not row:
                raise PriceAlertError("警报不存在")
            self._runtime_last.pop(alert_id, None)
            self._save_unlocked()
            return deepcopy(row)

    @staticmethod
    def _is_triggered(condition: str, previous: float, current: float, target: float) -> bool:
        if condition == "above":
            return previous < target <= current
        if condition == "below":
            return previous > target >= current
        return (previous < target <= current) or (previous > target >= current)

    def update_market_bar(self, symbol: str, bar: dict[str, Any]) -> list[dict[str, Any]]:
        symbol = str(symbol or "").strip()
        if not symbol:
            return []
        try:
            current = float(bar.get("close") or 0)
        except (TypeError, ValueError):
            return []
        if not math.isfinite(current) or current <= 0:
            return []
        market_ts = int(bar.get("time") or self._now_ms())
        now_ms = self._now_ms()
        triggered_events: list[dict[str, Any]] = []
        remove_ids: list[str] = []
        with self._lock:
            self._quotes[symbol] = {"last": current, "time": now_ms, "marketTime": market_ts}
            for row in list(self._state["alerts"].values()):
                if row.get("symbol") != symbol or not row.get("enabled", True):
                    continue
                alert_id = str(row.get("id") or "")
                previous = self._runtime_last.get(alert_id)
                self._runtime_last[alert_id] = current
                if previous is None:
                    continue
                try:
                    target = float(row.get("price") or 0)
                except (TypeError, ValueError):
                    continue
                if target <= 0 or not self._is_triggered(str(row.get("condition") or "cross"), previous, current, target):
                    continue
                event = {
                    "id": "ae_" + uuid.uuid4().hex[:20],
                    "alertId": row["id"],
                    "symbol": symbol,
                    "alertPrice": target,
                    "marketPrice": current,
                    "condition": row.get("condition", "cross"),
                    "frequency": row.get("frequency", "once"),
                    "triggeredAt": now_ms,
                    "marketTime": market_ts,
                    "acknowledged": False,
                }
                row["lastPrice"] = current
                row["lastTriggeredAt"] = now_ms
                row["triggerCount"] = int(row.get("triggerCount") or 0) + 1
                row["updatedAt"] = now_ms
                if row.get("frequency") != "repeat":
                    remove_ids.append(alert_id)
                    self._runtime_last.pop(alert_id, None)
                self._state["events"].append(event)
                triggered_events.append(deepcopy(event))
            for alert_id in remove_ids:
                self._state["alerts"].pop(alert_id, None)
            # Persist only when a trigger changes durable state. Normal realtime
            # ticks stay memory-only to avoid writing JSON several times/second.
            if triggered_events:
                self._save_unlocked()
        return triggered_events

    def list_events(self, *, unread_only: bool = False, limit: int = 50) -> list[dict[str, Any]]:
        limit = max(1, min(int(limit), 200))
        with self._lock:
            rows = self._state["events"]
            if unread_only:
                rows = [row for row in rows if not row.get("acknowledged", False)]
            return deepcopy(rows[-limit:])

    def acknowledge_events(self, event_ids: list[str]) -> int:
        wanted = {str(x) for x in (event_ids or []) if str(x)}
        if not wanted:
            return 0
        count = 0
        with self._lock:
            for row in self._state["events"]:
                if row.get("id") in wanted and not row.get("acknowledged", False):
                    row["acknowledged"] = True
                    count += 1
            if count:
                self._save_unlocked()
        return count

    def snapshot(self) -> dict[str, Any]:
        with self._lock:
            return {
                "alerts": self.list_alerts(),
                "events": deepcopy(self._state["events"][-self.max_events :]),
                "updatedAt": int(self._state.get("updated_at") or 0),
            }
