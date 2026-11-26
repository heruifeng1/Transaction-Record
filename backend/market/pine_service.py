"""Server-side Pine script storage and compiler bridge.

The browser owns only the editor UI and TradingView custom-study runtime. Script
source persistence and compilation are handled here on the server. Compilation
reuses the project's Pine compiler through a bounded Node subprocess; user Pine
source is parsed/interpreted by pine_runtime.js and is never eval'ed as JavaScript.
"""
from __future__ import annotations

import copy
import hashlib
import json
import os
import shutil
import subprocess
import threading
import time
from collections import OrderedDict
from pathlib import Path
from typing import Any


DEFAULT_SCRIPTS = [
    {
        "id": "seed1",
        "name": "双均线交叉",
        "code": "\n".join([
            "//@version=5",
            'indicator("双均线交叉", shorttitle="SMA Cross", overlay=true)',
            'fastLen = input.int(9, "快线周期")',
            'slowLen = input.int(21, "慢线周期")',
            "fast = ta.sma(close, fastLen)",
            "slow = ta.sma(close, slowLen)",
            'plot(fast, "快线", color=color.new(color.blue, 0), linewidth=2)',
            'plot(slow, "慢线", color=color.new(color.orange, 0), linewidth=2)',
            'plotshape(ta.crossover(fast, slow), "金叉", shape.triangleup, location.belowbar, color=color.new(color.green, 0), size=size.small)',
            'plotshape(ta.crossunder(fast, slow), "死叉", shape.triangledown, location.abovebar, color=color.new(color.red, 0), size=size.small)',
        ]),
    },
    {
        "id": "seed2",
        "name": "RSI 相对强弱",
        "code": "\n".join([
            "//@version=5",
            'indicator("RSI 相对强弱", shorttitle="RSI", overlay=false)',
            'len = input.int(14, "RSI 周期")',
            'src = input.source(close, "数据源")',
            "rsi = ta.rsi(src, len)",
            'plot(rsi, "RSI", color=color.new(color.purple, 0))',
            'hline(70, "超买", color=color.new(color.red, 50))',
            'hline(30, "超卖", color=color.new(color.green, 50))',
        ]),
    },
    {
        "id": "seed3",
        "name": "MACD 指标",
        "code": "\n".join([
            "//@version=5",
            'indicator("MACD", shorttitle="MACD", overlay=false)',
            'fastLen = input.int(12, "快线 EMA")',
            'slowLen = input.int(26, "慢线 EMA")',
            'sigLen = input.int(9, "信号线")',
            "[macdLine, signalLine, hist] = ta.macd(close, fastLen, slowLen, sigLen)",
            'plot(macdLine, "MACD", color=color.new(color.blue, 0))',
            'plot(signalLine, "信号", color=color.new(color.orange, 0))',
            'plot(hist, "柱", style=plot.style_histogram, color=color.new(color.gray, 20))',
        ]),
    },
    {
        "id": "seed4",
        "name": "双均线策略",
        "code": "\n".join([
            "//@version=5",
            'strategy("双均线策略", shorttitle="SMA Strat", overlay=true, initial_capital=100000, commission_value=0.05, commission_type=strategy.commission.percent, default_qty_type=strategy.fixed, default_qty_value=100)',
            'fastLen = input.int(9, "快线周期")',
            'slowLen = input.int(21, "慢线周期")',
            "fast = ta.sma(close, fastLen)",
            "slow = ta.sma(close, slowLen)",
            "longCond = ta.crossover(fast, slow)",
            "shortCond = ta.crossunder(fast, slow)",
            "if longCond",
            '    strategy.entry("long", strategy.long)',
            "if shortCond",
            '    strategy.close("long")',
        ]),
    },
]


def _now_ms() -> int:
    return int(time.time() * 1000)


class PineScriptStore:
    def __init__(self, path: Path, max_source_bytes: int = 512_000) -> None:
        self.path = Path(path)
        self.max_source_bytes = int(max_source_bytes)
        self._lock = threading.RLock()

    def _seed_state(self) -> dict[str, Any]:
        now = _now_ms()
        scripts = []
        for idx, row in enumerate(DEFAULT_SCRIPTS):
            item = dict(row)
            item["createdAt"] = now - idx * 1000
            item["updatedAt"] = now - idx * 1000
            scripts.append(item)
        return {
            "version": 1,
            "current_id": scripts[0]["id"],
            "last_study_id": None,
            "last_study_title": None,
            "scripts": scripts,
            "updated_at": now,
        }

    def _read_unlocked(self) -> dict[str, Any]:
        try:
            raw = json.loads(self.path.read_text(encoding="utf-8"))
            if not isinstance(raw, dict) or not isinstance(raw.get("scripts"), list):
                raise ValueError("invalid Pine store")
            return raw
        except FileNotFoundError:
            state = self._seed_state()
            self._write_unlocked(state)
            return state
        except Exception:
            state = self._seed_state()
            self._write_unlocked(state)
            return state

    def _write_unlocked(self, state: dict[str, Any]) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_suffix(self.path.suffix + ".tmp")
        tmp.write_text(json.dumps(state, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        os.replace(tmp, self.path)

    def snapshot(self) -> dict[str, Any]:
        with self._lock:
            return copy.deepcopy(self._read_unlocked())

    def replace_scripts(self, scripts: list[dict[str, Any]], current_id: str | None = None) -> dict[str, Any]:
        clean: list[dict[str, Any]] = []
        seen: set[str] = set()
        now = _now_ms()
        for row in scripts:
            if not isinstance(row, dict):
                continue
            sid = str(row.get("id") or "").strip()
            name = str(row.get("name") or "").strip()
            code = str(row.get("code") or "")
            if not sid or not name or sid in seen:
                continue
            if len(code.encode("utf-8")) > self.max_source_bytes:
                raise ValueError(f"脚本 {name} 超过大小限制")
            seen.add(sid)
            clean.append({
                "id": sid[:128],
                "name": name[:160],
                "code": code,
                "createdAt": int(row.get("createdAt") or now),
                "updatedAt": int(row.get("updatedAt") or now),
            })
        if not clean:
            clean = self._seed_state()["scripts"]
        valid_ids = {x["id"] for x in clean}
        with self._lock:
            state = self._read_unlocked()
            state["scripts"] = clean
            requested = str(current_id or state.get("current_id") or "")
            state["current_id"] = requested if requested in valid_ids else clean[0]["id"]
            if state.get("last_study_id") not in valid_ids:
                state["last_study_id"] = None
                state["last_study_title"] = None
            state["updated_at"] = now
            self._write_unlocked(state)
            return copy.deepcopy(state)

    def set_current(self, script_id: str | None) -> dict[str, Any]:
        with self._lock:
            state = self._read_unlocked()
            ids = {str(x.get("id")) for x in state.get("scripts", [])}
            sid = str(script_id or "")
            if sid and sid not in ids:
                raise ValueError("脚本不存在")
            state["current_id"] = sid or (state["scripts"][0]["id"] if state.get("scripts") else None)
            state["updated_at"] = _now_ms()
            self._write_unlocked(state)
            return copy.deepcopy(state)

    def set_last_study(self, script_id: str | None, title: str | None = None) -> dict[str, Any]:
        with self._lock:
            state = self._read_unlocked()
            if script_id:
                ids = {str(x.get("id")) for x in state.get("scripts", [])}
                if str(script_id) not in ids:
                    raise ValueError("脚本不存在")
                state["last_study_id"] = str(script_id)
                state["last_study_title"] = str(title or "").strip() or None
            else:
                state["last_study_id"] = None
                state["last_study_title"] = None
            state["updated_at"] = _now_ms()
            self._write_unlocked(state)
            return copy.deepcopy(state)


class PineCompilerService:
    def __init__(self, cli_path: Path, node_bin: str | None = None, timeout_seconds: float = 8.0, cache_size: int = 128) -> None:
        self.cli_path = Path(cli_path)
        self.node_bin = node_bin or os.environ.get("TV_PINE_NODE_BIN") or shutil.which("node") or "node"
        self.timeout_seconds = float(timeout_seconds)
        self.cache_size = max(8, int(cache_size))
        self._cache: OrderedDict[str, dict[str, Any]] = OrderedDict()
        self._lock = threading.RLock()

    def available(self) -> bool:
        if os.path.isabs(self.node_bin):
            return Path(self.node_bin).exists() and self.cli_path.exists()
        return shutil.which(self.node_bin) is not None and self.cli_path.exists()

    @staticmethod
    def source_signature(code: str) -> str:
        raw = str(code or "").encode("utf-8")
        return hashlib.sha256(raw).hexdigest()[:24] + f":{len(str(code or ''))}"

    def _run(self, codes: list[str]) -> list[dict[str, Any]]:
        payload = json.dumps({"codes": codes}, ensure_ascii=False)
        proc = subprocess.run(
            [self.node_bin, str(self.cli_path)],
            input=payload,
            text=True,
            capture_output=True,
            timeout=self.timeout_seconds,
            check=False,
            cwd=str(self.cli_path.parent),
        )
        if proc.returncode != 0 and not proc.stdout.strip():
            raise RuntimeError(proc.stderr.strip() or f"Pine compiler exited {proc.returncode}")
        try:
            data = json.loads(proc.stdout)
        except Exception as exc:
            raise RuntimeError(f"Pine compiler returned invalid JSON: {exc}") from exc
        if not data.get("ok") or not isinstance(data.get("results"), list):
            raise RuntimeError(str(data.get("error") or "Pine compiler failed"))
        return data["results"]

    def compile_many(self, codes: list[str]) -> list[dict[str, Any]]:
        results: list[dict[str, Any] | None] = [None] * len(codes)
        misses: list[str] = []
        miss_indexes: list[int] = []
        with self._lock:
            for idx, code in enumerate(codes):
                key = self.source_signature(code)
                cached = self._cache.get(key)
                if cached is not None:
                    self._cache.move_to_end(key)
                    results[idx] = copy.deepcopy(cached)
                else:
                    misses.append(str(code or ""))
                    miss_indexes.append(idx)
        if misses:
            compiled = self._run(misses)
            with self._lock:
                for idx, code, result in zip(miss_indexes, misses, compiled):
                    key = self.source_signature(code)
                    if isinstance(result, dict) and result.get("ok"):
                        result["signature"] = result.get("signature") or key
                    self._cache[key] = copy.deepcopy(result)
                    self._cache.move_to_end(key)
                    while len(self._cache) > self.cache_size:
                        self._cache.popitem(last=False)
                    results[idx] = copy.deepcopy(result)
        return [r if isinstance(r, dict) else {"ok": False, "error": {"message": "编译失败", "line": 0, "col": 0}} for r in results]

    def compile_one(self, code: str) -> dict[str, Any]:
        return self.compile_many([str(code or "")])[0]
