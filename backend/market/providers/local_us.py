"""Local US-equity synthetic provider (no exchange dependency).

Merged from the legacy Flask deployment's ``app.py`` US pipeline.  The old
deployment depended on a local CSV directory that is no longer present; this
provider instead synthesizes a continuous, deterministic OHLCV history from a
fixed anchor price per symbol and streams a live synthetic ticker, so the
merged site keeps US.SPY / US.QQQ / US.AAPL / US.NVDA / US.TSLA / USA500
usable while the rest of the site (Pine server compiler, alerts, replay,
paper trading) follows the official TradingView UI/logic.

Data model:
  - A single base 1-minute random-walk chain (seed per symbol) drives every
    resolution via OHLCV aggregation, exactly like the legacy bridge chain.
  - Prices are anchored so symbols sit in their real-world magnitude bands
    (SPY ~ 55x base, QQQ ~ 60x base, AAPL ~ 30x, NVDA ~ 17.6x, TSLA ~ 40.5x).
  - US market-hours gating: the live stream freezes outside US equity hours /
    holidays (matching the official chart that stops refreshing when closed).
"""

from __future__ import annotations

from bisect import bisect_left
import math
import os
import random
import re
import threading
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Iterable
from zoneinfo import ZoneInfo

from .base import Bar, KlineStream, MarketDataProvider, ProviderError

_NY_TZ = ZoneInfo("America/New_York")

# 常规交易时段（美东 RTH）：周一至五 09:30 - 15:59（1 分钟粒度最后一根）
_RTH_START_HHMM = 930
_RTH_END_HHMM = 1559  # 15:59（16:00 是日线收盘点，不产生 1 分钟 bar）

_RESOLUTIONS = ("1", "5", "15", "30", "60", "240", "1D", "1W", "1M")
_SPAN_SEC = {
    "1": 60, "5": 300, "15": 900, "30": 1800, "60": 3600,
    "240": 14400, "D": 86400, "W": 604800, "M": 2592000,
}

# 合成参数校准自真实标普500各周期的中位数统计（与旧部署一致）：
# ret=相邻收盘价变动中位数 | up/dn=上下影线中位数 | vol=成交量中位数
_SYNTH_STATS = {
    "1":   {"ret": 0.52, "up": 0.26, "dn": 0.29, "vol": 40.0},
    "5":   {"ret": 1.49, "up": 0.64, "dn": 0.71, "vol": 222.0},
    "15":  {"ret": 2.35, "up": 1.19, "dn": 1.22, "vol": 656.0},
    "30":  {"ret": 4.10, "up": 2.01, "dn": 2.02, "vol": 1702.0},
    "60":  {"ret": 5.95, "up": 3.00, "dn": 3.22, "vol": 3447.0},
    "240": {"ret": 11.61, "up": 4.93, "dn": 6.10, "vol": 10283.0},
    "D":   {"ret": 23.93, "up": 9.74, "dn": 13.70, "vol": 48972.0},
    "W":   {"ret": 70.88, "up": 24.65, "dn": 28.32, "vol": 230898.0},
    "M":   {"ret": 185.41, "up": 34.30, "dn": 79.78, "vol": 1234768.0},
}

_ALIASES = {
    "USA500": "USA500", "USA 500": "USA500", "SP500": "USA500", "S&P500": "USA500",
    "ES": "USA500", "ES1!": "USA500", "ES=F": "USA500",
    "SPY": "US.SPY", "QQQ": "US.QQQ", "AAPL": "US.AAPL",
    "NVDA": "US.NVDA", "TSLA": "US.TSLA",
}

# 代码 -> (中文名, pricescale, minmov, 英文名, 基准缩放, 基准偏移, 锚点基准价)
_LOCAL_SYMBOLS = {
    "USA500": ("标普500本地连续数据", 1000, 1, "USA 500 Local Historical Data", 1.0, 0.0, 5020.0),
    "US.SPY": ("标普500 ETF (SPY)", 100, 1, "SPDR S&P 500 ETF Trust", 0.1, 0.0, 5020.0),
    "US.QQQ": ("纳斯达克100 ETF (QQQ)", 100, 1, "Invesco QQQ Trust", 0.06, 0.0, 5020.0),
    "US.AAPL": ("苹果 (AAPL)", 100, 1, "Apple Inc.", 0.03, 0.0, 5020.0),
    "US.NVDA": ("英伟达 (NVDA)", 100, 1, "NVIDIA Corporation", 0.0176, 0.0, 5020.0),
    "US.TSLA": ("特斯拉 (TSLA)", 100, 1, "Tesla Inc.", 0.0405, 0.0, 5020.0),
    "MES": ("MES 12-26 1分钟文件", 100, 25, "Micro E-mini S&P 500 Dec 2026", 1.0, 0.0, 0.0),
    "MNQ": ("MNQ 12-26 1分钟文件", 100, 25, "Micro E-mini Nasdaq-100 Dec 2026", 1.0, 0.0, 0.0),
    "MYM": ("MYM 1分钟文件", 1, 1, "Micro E-mini Dow", 1.0, 0.0, 0.0),
    "M2K": ("M2K 1分钟文件", 10, 1, "Micro E-mini Russell 2000", 1.0, 0.0, 0.0),
    "MGC": ("MGC 1分钟文件", 10, 1, "Micro Gold", 1.0, 0.0, 0.0),
    "MCL": ("MCL 1分钟文件", 100, 1, "Micro Crude Oil", 1.0, 0.0, 0.0),
    "NQ": ("NQ 1分钟文件", 100, 25, "E-mini Nasdaq-100", 1.0, 0.0, 0.0),
}

_FILE_SYMBOL_ROOTS = ("MES", "MNQ", "MYM", "M2K", "MGC", "MCL", "NQ")
_DEFAULT_FILENAMES = {
    "MES": "MES 12-26.Last.txt",
    "MNQ": "MNQ 12-26.Last.txt",
}


def normalize_file_symbol(raw: str) -> str:
    """将文件名、合约名或 LOCAL: 前缀代码归一为本地 K 线品种根代码（如 MNQ 12-26.Last.txt -> MNQ）。"""
    value = str(raw or "").strip()
    if not value:
        return ""
    if value.upper().startswith("LOCAL:"):
        value = value[6:].strip()
    value = value.replace("\\", "/").rsplit("/", 1)[-1]
    value = re.sub(r"\.(?:last\.)?txt$", "", value, flags=re.IGNORECASE).strip()
    if not value:
        return ""
    token = re.split(r"[\s.]+", value)[0].upper()
    if token in _FILE_SYMBOL_ROOTS:
        return token
    stripped = re.sub(r"(?:1!|[FGHJKMNQUVXZ]\d{1,4})$", "", token)
    if stripped in _FILE_SYMBOL_ROOTS:
        return stripped
    return ""


def detect_symbol_from_filename(filename: str) -> str:
    return normalize_file_symbol(filename) or "MES"


def _is_file_symbol(symbol: str) -> bool:
    return symbol in _FILE_SYMBOL_ROOTS


def _short_res(resolution: str) -> str:
    value = str(resolution or "1D").upper()
    if value in ("D", "DAY", "1D"):
        return "D"
    if value in ("W", "WEEK", "1W"):
        return "W"
    if value in ("M", "MONTH", "1M"):
        return "M"
    return value


def _us_market_closed(dt_utc: datetime) -> bool:
    """美股是否休市：周末、主要节假日，以及常规交易时段（美东 09:30-16:00）之外。"""
    et = dt_utc.astimezone(_NY_TZ)
    wd = et.weekday()
    if wd >= 5:
        return True
    m, d = et.month, et.day
    if (m, d) in ((1, 1), (7, 4), (12, 25), (12, 31)):
        return True
    if m == 1 and wd == 0 and (d - 1) // 7 == 2:
        return True
    if m == 2 and wd == 0 and (d - 1) // 7 == 2:
        return True
    if m == 5 and wd == 0 and d >= 25:
        return True
    if m == 9 and wd == 0 and d <= 7:
        return True
    if m == 11 and wd == 3 and 22 <= d <= 28:
        return True
    # 常规交易时段之外（16:00 - 次日 09:30）视为休市，不产生新 bar
    hm = et.hour * 100 + et.minute
    if hm < 930 or hm >= 1600:
        return True
    return False


def _logn(rng: random.Random, median: float, sigma: float) -> float:
    return math.exp(rng.gauss(math.log(median), sigma))


def _laplace_ret(rng: random.Random, median: float) -> float:
    u = rng.random()
    if u <= 0.0 or u >= 1.0:
        return 0.0
    b = median / 0.6931471805599453
    return b * math.log(2.0 * u) if u <= 0.5 else -b * math.log(2.0 - 2.0 * u)


def _ny_dt(t_ms: int) -> datetime:
    return datetime.fromtimestamp(t_ms / 1000, _NY_TZ)


def _next_slot_ms(res: str, t_ms: int) -> int:
    d = _ny_dt(t_ms)
    if res == "D":
        # 下一交易日（周一至五）美东 16:00 收盘点
        nxt = d + timedelta(days=1)
        while nxt.weekday() >= 5:
            nxt += timedelta(days=1)
        nxt = nxt.replace(hour=16, minute=0, second=0, microsecond=0)
        return int(nxt.timestamp()) * 1000
    if res == "W":
        nxt = d + timedelta(days=7 - ((d.weekday() + 1) % 7))
        return int(nxt.replace(hour=0, minute=0, second=0, microsecond=0).timestamp()) * 1000
    if res == "M":
        if d.month == 12:
            nxt = d.replace(year=d.year + 1, month=1, day=1)
        else:
            nxt = d.replace(month=d.month + 1, day=1)
        return int(nxt.replace(hour=0, minute=0, second=0, microsecond=0).timestamp()) * 1000
    # 分钟级：美东常规交易时段 09:30-15:59（周一至五），非交易时段不产生 bar
    if d.weekday() >= 5:
        nxt = d + timedelta(days=(7 - d.weekday()))  # 下周一
        nxt = nxt.replace(hour=_RTH_START_HHMM // 100, minute=_RTH_START_HHMM % 100, second=0, microsecond=0)
        return int(nxt.timestamp()) * 1000
    hhmm = d.hour * 100 + d.minute
    if hhmm < _RTH_START_HHMM:
        # 盘前/深夜：跳到当日开盘
        nxt = d.replace(hour=_RTH_START_HHMM // 100, minute=_RTH_START_HHMM % 100, second=0, microsecond=0)
        return int(nxt.timestamp()) * 1000
    if hhmm < _RTH_END_HHMM:
        return int(t_ms) + _SPAN_SEC.get(res, 60) * 1000
    # 15:59 及之后：下一交易日开盘
    nxt = d + timedelta(days=1)
    while nxt.weekday() >= 5:
        nxt += timedelta(days=1)
    nxt = nxt.replace(hour=_RTH_START_HHMM // 100, minute=_RTH_START_HHMM % 100, second=0, microsecond=0)
    return int(nxt.timestamp()) * 1000


class LocalUSProvider(MarketDataProvider):
    """Deterministic synthetic US equity data with a live streaming ticker."""

    code = "LOCAL"
    display_name = "本地美股"
    supported_resolutions = tuple(_RESOLUTIONS)

    def __init__(self) -> None:
        self._minute_cache: dict[str, list[Bar]] = {}
        self._agg_cache: dict[tuple[str, str], tuple[int, list[Bar], list[int]]] = {}
        self._file_version_seen: int = _FILE_VERSION
        self._lock = threading.Lock()

    # ---------------- symbol plumbing ----------------

    def normalize_symbol(self, symbol: str) -> str:
        value = str(symbol or "").strip().upper()
        if not value:
            return ""
        file_sym = normalize_file_symbol(value)
        if file_sym:
            return file_sym
        if value in _ALIASES:
            return _ALIASES[value]
        if value in _LOCAL_SYMBOLS:
            return value
        # US.XXXX-style raw codes pass through
        if value.startswith("US.") and value[3:] and value[3:].replace(".", "").isalnum():
            return value
        return ""

    def symbol_info(self, symbol: str) -> dict[str, Any]:
        symbol = self.normalize_symbol(symbol)
        if not symbol:
            raise ProviderError("invalid LOCAL US symbol", retryable=False, code="bad_symbol")
        entry = _LOCAL_SYMBOLS.get(symbol)
        if entry is None:
            name, pricescale, minmov = f"{symbol} 本地连续数据", 100, 1
        else:
            name, pricescale, minmov, _, _, _, _ = entry
        canonical = f"{self.code}:{symbol}"
        return {
            "s": "ok",
            "name": canonical,
            "ticker": canonical,
            "description": name,
            "type": "stock",
            "session": "24x7",
            "exchange": self.code,
            "listed_exchange": self.code,
            "timezone": "Asia/Shanghai",
            "has_intraday": True,
            "has_daily": True,
            "has_weekly_and_monthly": True,
            "supported_resolutions": list(self.supported_resolutions),
            "pricescale": pricescale,
            "minmov": minmov,
            "fractional": False,
            "currency_code": "USD",
            "volume_precision": 0,
            "data_status": "streaming" if not _is_file_symbol(symbol) else "endofday",
        }

    def search(self, query: str, limit: int = 30) -> list[dict[str, Any]]:
        q = str(query or "").strip().upper()
        results: list[dict[str, Any]] = []
        for code, entry in _LOCAL_SYMBOLS.items():
            if code == "USA500":
                continue
            name, _, _, en_name, _, _, _ = entry
            if q and q not in code.upper() and q not in name.upper() and q not in en_name.upper():
                continue
            canonical = f"{self.code}:{code}"
            results.append({
                "symbol": canonical,
                "full_name": canonical,
                "description": name,
                "exchange": self.code,
                "ticker": canonical,
                "type": "stock",
            })
            if len(results) >= limit:
                break
        return results

    def earliest_available_time(self, symbol: str) -> int | None:
        symbol = self.normalize_symbol(symbol)
        if _is_file_symbol(symbol):
            bars = _load_file_bars(symbol)
            if bars:
                return int(bars[0]["time"]) // 1000
        return int(datetime(2022, 1, 3, 9, 30, tzinfo=_NY_TZ).timestamp())

    def health(self) -> dict[str, Any]:
        return {
            "provider": self.code,
            "name": self.display_name,
            "supported_resolutions": list(self.supported_resolutions),
            "source": "local-synthetic",
        }

    # ---------------- transform ----------------

    # 合成链统一在基准空间（标普500 约 5000 点量级）生成，出口再变换到品种量级。
    BASE_ANCHOR = 5020.0

    @staticmethod
    def _transform(symbol: str, bar: Bar) -> Bar:
        entry = _LOCAL_SYMBOLS.get(symbol)
        scale = 1.0
        offset = 0.0
        if entry is not None:
            scale, offset = entry[4], entry[5]
        if scale == 1.0 and offset == 0.0:
            return bar
        nb = dict(bar)
        for key in ("open", "high", "low", "close"):
            nb[key] = round(float(bar[key]) * scale + offset, 2)
        return nb

    # ---------------- synthetic chain ----------------

    def _day_chain(self, symbol: str, end_slot_ms: int) -> list[Bar]:
        """日/周/月线直接用对应周期统计特征独立合成（不从分钟链聚合）。

        生成从 2022-01-03 起、逐根推进到 end_slot_ms 的确定性 K 线，
        避免分钟链聚合在深历史请求时产生数百万根中间数据。
        """
        # 防止"未来时间"请求（图表预加载会把 to 推到当前之后）导致缓存无限续写、
        # 内存无限增长并污染历史链：一律截断到当前时间。
        now_ms = int(time.time()) * 1000
        if end_slot_ms > now_ms:
            end_slot_ms = now_ms
        with self._lock:
            key = "D:" + symbol
            cached = self._agg_cache.get((symbol, "D"))
            if cached:
                bars = cached[1]
                last_ms = int(bars[-1]["time"])
                if end_slot_ms <= last_ms:
                    return [b for b in bars if int(b["time"]) <= end_slot_ms]
                base = list(bars)
                prev = float(bars[-1]["close"])
                anchor = float(bars[0]["close"])
                rng = random.Random("local-us-D-" + symbol.lower() + "-" + str(len(bars)))
                t = _next_slot_ms("D", last_ms)
            else:
                base = []
                rng = random.Random("local-us-D-" + symbol.lower())
                start = int(datetime(2022, 1, 3, 16, 0, tzinfo=_NY_TZ).timestamp()) * 1000
                anchor = self.BASE_ANCHOR
                prev = anchor
                t = start
                # 预热：先跑一段让价格离开锚点再开始返回
                warm_until = start + 60 * 86400000
                while t <= min(warm_until, end_slot_ms):
                    bar = self._synth_bar(rng, "D", prev, anchor)
                    bar["time"] = t
                    base.append(bar)
                    prev = float(bar["close"])
                    t = _next_slot_ms("D", t)
                self._agg_cache[(symbol, "D")] = (len(base), base)
                if end_slot_ms <= warm_until:
                    return [b for b in base if int(b["time"]) <= end_slot_ms]
            new_bars: list[Bar] = []
            while t <= end_slot_ms:
                bar = self._synth_bar(rng, "D", prev, anchor)
                bar["time"] = t
                new_bars.append(bar)
                prev = float(bar["close"])
                t = _next_slot_ms("D", t)
            base.extend(new_bars)
            self._agg_cache[(symbol, "D")] = (len(base), base)
            return [b for b in base if int(b["time"]) <= end_slot_ms]

    def _week_chain(self, symbol: str, end_slot_ms: int) -> list[Bar]:
        """周线从日线聚合（日线已独立合成，聚合成本低）。"""
        days = self._day_chain(symbol, end_slot_ms)
        return self._aggregate(symbol, "W", days)

    def _month_chain(self, symbol: str, end_slot_ms: int) -> list[Bar]:
        days = self._day_chain(symbol, end_slot_ms)
        return self._aggregate(symbol, "M", days)

    def _minute_chain(self, symbol: str, end_slot_ms: int) -> list[Bar]:
        # 同 _day_chain：截断未来时间，防止缓存无限续写/污染。
        now_ms = int(time.time()) * 1000
        if end_slot_ms > now_ms:
            end_slot_ms = now_ms
        with self._lock:
            cached = self._minute_cache.get(symbol)
            if cached:
                last_ms = int(cached[-1]["time"])
                if end_slot_ms <= last_ms:
                    return [b for b in cached if int(b["time"]) <= end_slot_ms]
                base = cached
                rng = random.Random("local-us-1m-" + symbol.lower())
                start_close = float(cached[-1]["close"])
            else:
                base = []
                rng = random.Random("local-us-1m-" + symbol.lower())
                # 从 2022-01-03 09:30 美东（周一开盘）起生成，基准空间锚点
                start = int(datetime(2022, 1, 3, 9, 30, tzinfo=_NY_TZ).timestamp()) * 1000
                start_close = self.BASE_ANCHOR
                # 播种一个稳定的游走起点：先跑一段让价格离开锚点
                anchor = start_close
                prev = start_close
                t = start
                horizon = min(end_slot_ms, start + 200 * 60000)
                while t <= horizon:
                    bar = self._synth_bar(rng, "1", prev, anchor)
                    bar["time"] = t
                    base.append(bar)
                    prev = float(bar["close"])
                    t = _next_slot_ms("1", t)
                # 继续推进到 end_slot_ms，保持确定性但逐段缓存
                while t <= end_slot_ms:
                    bar = self._synth_bar(rng, "1", prev, anchor)
                    bar["time"] = t
                    base.append(bar)
                    prev = float(bar["close"])
                    t = _next_slot_ms("1", t)
                self._minute_cache[symbol] = base if len(base) <= 500000 else base[-500000:]
                return [b for b in base if int(b["time"]) <= end_slot_ms]

            # cached 非空且 end_slot_ms 更大：续写
            prev = start_close
            anchor = float(cached[0]["close"])
            t = _next_slot_ms("1", last_ms)
            new_bars: list[Bar] = []
            while t <= end_slot_ms:
                bar = self._synth_bar(rng, "1", prev, anchor)
                bar["time"] = t
                new_bars.append(bar)
                prev = float(bar["close"])
                t = _next_slot_ms("1", t)
            base.extend(new_bars)
            # 缓存只保留最近 50 万根（约 347 天分钟线），防止长期运行内存无限增长；
            # 锚点随截断后首根变化，仅影响均值回归基准，不影响连续性。
            if len(base) > 500000:
                base = base[-500000:]
            self._minute_cache[symbol] = base
            return [b for b in base if int(b["time"]) <= end_slot_ms]

    def _synth_bar(self, rng: random.Random, res: str, prev_close: float, anchor_close: float) -> Bar:
        st = _SYNTH_STATS[res]
        ret = _laplace_ret(rng, st["ret"])
        if anchor_close:
            # 均值回归必须足够强，否则价格在多年游走后远离锚点，导致
            # 历史链与实时分钟链漂移到不同量级（曾出现日线 ~177 vs 实时 ~312 断层）。
            # 每根回撤 5% 的偏差：稳态偏差 ≈ σ/rate ≈ 日波动24/0.05 ≈ 500（约 10%）。
            ret -= 0.05 * (prev_close - anchor_close)
        open_ = round(prev_close, 2)
        close = round(open_ + ret, 2)
        up_wick = _logn(rng, st["up"], 0.6)
        dn_wick = _logn(rng, st["dn"], 0.6)
        if close >= open_:
            high = round(close + up_wick, 2)
            low = round(open_ - dn_wick, 2)
        else:
            high = round(open_ + up_wick, 2)
            low = round(close - dn_wick, 2)
        return {
            "open": open_,
            "high": high,
            "low": low,
            "close": close,
            "volume": round(_logn(rng, st["vol"], 0.75), 1),
        }

    def _aggregate(self, symbol: str, res: str, chain: list[Bar]) -> tuple[list[Bar], list[int]]:
        key = (symbol, res)
        cached = self._agg_cache.get(key)
        if cached is not None and cached[0] == len(chain):
            return cached[1], cached[2]
        bars: list[Bar] = []
        times: list[int] = []
        cur: Bar | None = None
        for b in chain:
            slot = _slot_of_ms(res, int(b["time"]))
            if cur is None or int(cur["time"]) != slot:
                if cur is not None:
                    bars.append(cur)
                    times.append(int(cur["time"]))
                cur = {
                    "time": slot,
                    "open": float(b["open"]),
                    "high": float(b["high"]),
                    "low": float(b["low"]),
                    "close": float(b["close"]),
                    "volume": float(b["volume"]),
                }
            else:
                cur["high"] = max(float(cur["high"]), float(b["high"]))
                cur["low"] = min(float(cur["low"]), float(b["low"]))
                cur["close"] = float(b["close"])
                cur["volume"] = float(cur["volume"]) + float(b["volume"])
        if cur is not None:
            bars.append(cur)
            times.append(int(cur["time"]))
        self._agg_cache[key] = (len(chain), bars, times)
        return bars, times

    # ---------------- history ----------------

    def history(
        self,
        symbol: str,
        resolution: str,
        from_ts: int,
        to_ts: int,
        count_back: int = 0,
    ) -> list[Bar]:
        symbol = self.normalize_symbol(symbol)
        if not symbol:
            raise ProviderError("invalid LOCAL US symbol", retryable=False, code="bad_symbol")
        res = _short_res(resolution)
        if res not in _SYNTH_STATS:
            raise ProviderError(
                f"LOCAL US does not support resolution {resolution!r}",
                retryable=False,
                code="unsupported_resolution",
            )
        to_ms = int(to_ts) * 1000
        from_ms = int(from_ts) * 1000
        if _is_file_symbol(symbol):
            chain, times = _load_file_bars_indexed(symbol)
            if self._file_version_seen != _FILE_VERSION:
                for k in [k for k in self._agg_cache if _is_file_symbol(k[0])]:
                    self._agg_cache.pop(k, None)
                self._file_version_seen = _FILE_VERSION
            if res != "1":
                chain, times = self._aggregate(symbol, res, chain)
            end_idx = bisect_left(times, to_ms)
            if count_back > 0:
                start_idx = max(0, end_idx - count_back)
                return [dict(b) for b in chain[start_idx:end_idx]]
            start_idx = bisect_left(times, from_ms)
            return [dict(b) for b in chain[start_idx:end_idx]]
        if res == "D":
            chain = self._day_chain(symbol, to_ms)
        elif res == "W":
            chain = self._week_chain(symbol, to_ms)
        elif res == "M":
            chain = self._month_chain(symbol, to_ms)
        else:
            chain = self._minute_chain(symbol, to_ms)
        # 链在基准空间合成，出口统一变换到品种量级
        if count_back > 0:
            # countback 优先：从 to 往前取 N 根
            bars = [b for b in chain if int(b["time"]) < to_ms]
            bars = bars[-count_back:]
            return [self._transform(symbol, b) for b in bars]
        bars = [b for b in chain if int(b["time"]) >= from_ms and int(b["time"]) < to_ms]
        return [self._transform(symbol, b) for b in bars]

    def previous_bar_time(self, symbol: str, resolution: str, to_ts: int) -> int | None:
        """请求区间没有 K 线时，返回更早一根的时间（毫秒）。图表据此继续向前翻。"""
        symbol = self.normalize_symbol(symbol)
        if not _is_file_symbol(symbol):
            return None
        res = _short_res(resolution)
        chain, times = _load_file_bars_indexed(symbol)
        if self._file_version_seen != _FILE_VERSION:
            for k in [k for k in self._agg_cache if _is_file_symbol(k[0])]:
                self._agg_cache.pop(k, None)
            self._file_version_seen = _FILE_VERSION
        if res != "1":
            chain, times = self._aggregate(symbol, res, chain)
        to_ms = int(to_ts) * 1000
        idx = bisect_left(times, to_ms) - 1
        return times[idx] if idx >= 0 else None

    # ---------------- live stream ----------------

    def open_kline_stream(self, symbol: str, resolution: str) -> KlineStream:
        symbol = self.normalize_symbol(symbol)
        if not symbol:
            raise ProviderError("invalid LOCAL US symbol", retryable=False, code="bad_symbol")
        if _is_file_symbol(symbol):
            return _IdleKlineStream()
        return _LocalUSKlineStream(self, symbol, _short_res(resolution))


class _LocalUSKlineStream(KlineStream):
    def __init__(self, provider: LocalUSProvider, symbol: str, res: str):
        self._provider = provider
        self._symbol = symbol
        self._res = res
        self._closed = False
        # 从历史分钟链的最后一根收盘价继续（基准空间），保证实时与历史无缝衔接
        try:
            now_ms = int(time.time()) * 1000
            chain = provider._minute_chain(symbol, now_ms)
            if chain:
                self._last_close = float(chain[-1]["close"])
            else:
                self._last_close = provider.BASE_ANCHOR
        except Exception:
            self._last_close = provider.BASE_ANCHOR
        self._last_bar: Bar | None = None
        self._last_slot = 0

    def recv(self) -> Bar | None:
        if self._closed:
            return None
        now = datetime.now(timezone.utc)
        if _us_market_closed(now):
            return None
        res = self._res
        slot = _slot_of_ms(res, int(now.timestamp()) * 1000)
        if self._last_bar is None or int(self._last_bar["time"]) != slot:
            base = self._last_close if self._last_close else self._provider.BASE_ANCHOR
            st = _SYNTH_STATS.get(res)
            rng = random.Random("local-us-tick-" + self._symbol.lower() + "-" + str(slot))
            if st:
                bar = self._provider._synth_bar(rng, res, base, base)
            else:
                bar = {"open": base, "high": base, "low": base, "close": base, "volume": 0.0}
            bar["time"] = slot
            bar["volume"] = 0.0
            self._last_bar = bar
            return self._provider._transform(self._symbol, bar)
        # 当前槽位内：逐秒微调（基准空间漂移）
        bar = self._last_bar
        st = _SYNTH_STATS.get(res)
        span_sec = _SPAN_SEC.get(res, 60)
        base_close = float(bar["close"])
        if st:
            per_sec = max(0.06, 0.4 * st["ret"] / math.sqrt(span_sec) * 12)
            drift = random.uniform(-1.0, 1.0) * per_sec
            bar["volume"] = float(bar["volume"]) + (st["vol"] / span_sec) * random.uniform(0.2, 1.8)
        else:
            drift = random.uniform(-1.0, 1.0) * max(0.5, abs(base_close) * 0.0004)
            bar["volume"] = float(bar["volume"]) + random.randint(3, 40)
        new_close = round(base_close + drift, 2)
        bar["high"] = max(float(bar["high"]), new_close)
        bar["low"] = min(float(bar["low"]), new_close)
        bar["close"] = new_close
        self._last_close = new_close
        return self._provider._transform(self._symbol, bar)

    def close(self) -> None:
        self._closed = True


class _IdleKlineStream(KlineStream):
    def __init__(self) -> None:
        self._closed = False

    def recv(self) -> Bar | None:
        return None

    def close(self) -> None:
        self._closed = True


_FILE_CACHE: dict[str, list[Bar]] = {}
_FILE_TIMES: dict[str, list[int]] = {}
_FILE_VERSION: int = 0
_FILE_LOCK = threading.Lock()
_BJ_TZ = ZoneInfo("Asia/Shanghai")


def _bars_file_path(symbol: str = "MES") -> Path:
    sym = normalize_file_symbol(symbol) or "MES"
    env_specific = os.environ.get(f"TV_{sym}_BARS_FILE", "").strip()
    if env_specific:
        return Path(env_specific)
    base_dir_cfg = os.environ.get("TV_BARS_DIR", "").strip()
    base_dir = Path(base_dir_cfg) if base_dir_cfg else Path(__file__).resolve().parents[3]
    filename = _DEFAULT_FILENAMES.get(sym, f"{sym}.Last.txt")
    return base_dir / filename


def _mes_bars_path() -> Path:
    return _bars_file_path("MES")


def parse_ninjatrader_bars_text(raw_text: str) -> dict[str, tuple[float, float, float, float, float]]:
    """解析 NinjaTrader .Last.txt 文本，返回 {原始stamp: (O, H, L, C, V)}。"""
    rows: dict[str, tuple[float, float, float, float, float]] = {}
    for line_no, raw in enumerate(raw_text.splitlines(), start=1):
        line = raw.strip()
        if not line:
            continue
        try:
            stamp, open_, high, low, close, volume = line.split(";")
            stamp = stamp.strip()
            datetime.strptime(stamp, "%Y%m%d %H%M%S")
            values = (float(open_), float(high), float(low), float(close), float(volume))
        except ValueError as exc:
            raise ProviderError(f"第 {line_no} 行无法解析为 K 线数据", retryable=False, code="bad_file") from exc
        rows[stamp] = values
    if not rows:
        raise ProviderError("上传的 K 线文本没有有效数据", retryable=False, code="empty_file")
    return rows


def _read_existing_raw_bars(symbol: str = "MES") -> dict[str, tuple[float, float, float, float, float]]:
    path = _bars_file_path(symbol)
    if not path.is_file():
        return {}
    text = path.read_text(encoding="utf-8")
    if not text.strip():
        return {}
    return parse_ninjatrader_bars_text(text)


def _stamp_display_bj(stamp: str) -> str:
    # NinjaTrader stamp 为 UTC 收盘时间，减 1 分钟后转为北京时间开盘时间显示。
    dt_open_utc = datetime.strptime(stamp, "%Y%m%d %H%M%S").replace(tzinfo=timezone.utc) - timedelta(minutes=1)
    return dt_open_utc.astimezone(_BJ_TZ).strftime("%Y-%m-%d %H:%M")


def _stamp_utc_dt(stamp: str) -> datetime:
    return datetime.strptime(stamp, "%Y%m%d %H%M%S").replace(tzinfo=timezone.utc)


def _bars_equal(a: tuple[float, float, float, float, float], b: tuple[float, float, float, float, float]) -> bool:
    return all(abs(x - y) <= 1e-6 for x, y in zip(a, b))


def _bar_dict(vals: tuple[float, float, float, float, float]) -> dict[str, float]:
    return {
        "open": vals[0],
        "high": vals[1],
        "low": vals[2],
        "close": vals[3],
        "volume": vals[4],
    }


def _segment_bar_blocks(
    incoming: dict[str, tuple[float, float, float, float, float]],
    existing: dict[str, tuple[float, float, float, float, float]],
    gap_hours: float = 2.0,
) -> list[dict[str, Any]]:
    stamps = sorted(incoming.keys())
    gap_sec = gap_hours * 3600.0
    blocks: list[list[str]] = []
    current: list[str] = []
    prev_dt: datetime | None = None

    for stamp in stamps:
        dt = _stamp_utc_dt(stamp)
        if current and prev_dt is not None and (dt - prev_dt).total_seconds() >= gap_sec:
            blocks.append(current)
            current = []
        current.append(stamp)
        prev_dt = dt
    if current:
        blocks.append(current)

    existing_stamps = sorted(existing.keys())
    result_blocks: list[dict[str, Any]] = []
    for idx, blk_stamps in enumerate(blocks, start=1):
        new_stamps: list[str] = []
        dup_stamps: list[str] = []
        conflict_stamps: list[str] = []
        conflicts: list[dict[str, Any]] = []

        for stamp in blk_stamps:
            inc_vals = incoming[stamp]
            ex_vals = existing.get(stamp)
            if ex_vals is None:
                new_stamps.append(stamp)
            elif _bars_equal(ex_vals, inc_vals):
                dup_stamps.append(stamp)
            else:
                conflict_stamps.append(stamp)
                if len(conflicts) < 100:
                    conflicts.append({
                        "stamp": stamp,
                        "displayTime": _stamp_display_bj(stamp),
                        "existing": _bar_dict(ex_vals),
                        "incoming": _bar_dict(inc_vals),
                    })

        total = len(blk_stamps)
        new_cnt = len(new_stamps)
        dup_cnt = len(dup_stamps)
        conf_cnt = len(conflict_stamps)
        if conf_cnt > 0:
            status = "conflict"
        elif new_cnt == total:
            status = "new"
        elif dup_cnt == total:
            status = "duplicate"
        else:
            status = "partial"

        raw_start = blk_stamps[0]
        raw_end = blk_stamps[-1]
        overlapping_existing = [s for s in existing_stamps if raw_start <= s <= raw_end]
        overlap_range = None
        if overlapping_existing:
            overlap_range = {
                "startTime": _stamp_display_bj(overlapping_existing[0]),
                "endTime": _stamp_display_bj(overlapping_existing[-1]),
                "count": len(overlapping_existing),
            }

        result_blocks.append({
            "blockId": f"kblk-{idx}",
            "startTime": _stamp_display_bj(raw_start),
            "endTime": _stamp_display_bj(raw_end),
            "rawStartStamp": raw_start,
            "rawEndStamp": raw_end,
            "status": status,
            "counts": {
                "total": total,
                "newCount": new_cnt,
                "duplicateCount": dup_cnt,
                "conflictCount": conf_cnt,
            },
            "existingOverlapRange": overlap_range,
            "conflicts": conflicts,
            "_newStamps": new_stamps,
            "_dupStamps": dup_stamps,
            "_conflictStamps": conflict_stamps,
        })
    return result_blocks


def _resolve_import_symbol(symbol: str | None = None, filename: str | None = None) -> str:
    if symbol and str(symbol).strip():
        norm = normalize_file_symbol(symbol)
        if not norm:
            raise ProviderError(f"暂不支持的本地 K 线品种: {symbol}", retryable=False, code="bad_symbol")
        return norm
    if filename and str(filename).strip():
        return detect_symbol_from_filename(filename)
    return "MES"


def preview_bars_import(
    raw_text: str,
    symbol: str | None = None,
    filename: str | None = None,
    gap_hours: float = 2.0,
) -> dict[str, Any]:
    sym = _resolve_import_symbol(symbol, filename)
    incoming = parse_ninjatrader_bars_text(raw_text)
    with _FILE_LOCK:
        existing = _read_existing_raw_bars(sym)
        target_path = _bars_file_path(sym)
    blocks = _segment_bar_blocks(incoming, existing, gap_hours=gap_hours)
    public_blocks = []
    for blk in blocks:
        public_blocks.append({k: v for k, v in blk.items() if not k.startswith("_")})
    return {
        "symbol": sym,
        "targetFile": target_path.name,
        "availableSymbols": list(_FILE_SYMBOL_ROOTS),
        "summary": {
            "total": len(incoming),
            "existingTotal": len(existing),
            "blocks": len(public_blocks),
            "newCount": sum(b["counts"]["newCount"] for b in public_blocks),
            "duplicateCount": sum(b["counts"]["duplicateCount"] for b in public_blocks),
            "conflictCount": sum(b["counts"]["conflictCount"] for b in public_blocks),
        },
        "blocks": public_blocks,
    }


def preview_mes_bars_import(raw_text: str, gap_hours: float = 2.0) -> dict[str, Any]:
    return preview_bars_import(raw_text, symbol="MES", gap_hours=gap_hours)


def _fmt_bar_num(value: float) -> str:
    if abs(value - round(value)) <= 1e-9:
        return str(int(round(value)))
    return f"{value:.6f}".rstrip("0").rstrip(".")


def commit_bars_import(
    raw_text: str,
    block_decisions: dict[str, dict[str, Any]] | None = None,
    symbol: str | None = None,
    filename: str | None = None,
) -> dict[str, Any]:
    global _FILE_VERSION
    sym = _resolve_import_symbol(symbol, filename)
    incoming = parse_ninjatrader_bars_text(raw_text)
    decisions = block_decisions or {}

    with _FILE_LOCK:
        existing = _read_existing_raw_bars(sym)
        blocks = _segment_bar_blocks(incoming, existing)
        merged = dict(existing)

        inserted = 0
        overwritten = 0
        skipped = 0

        for blk in blocks:
            dec = decisions.get(blk["blockId"]) or {}
            import_new = dec.get("importNew", True)
            conflict_action = dec.get("conflictAction", "skip")

            for stamp in blk["_newStamps"]:
                if import_new:
                    merged[stamp] = incoming[stamp]
                    inserted += 1
                else:
                    skipped += 1

            skipped += len(blk["_dupStamps"])

            for stamp in blk["_conflictStamps"]:
                if conflict_action == "overwrite":
                    merged[stamp] = incoming[stamp]
                    overwritten += 1
                else:
                    skipped += 1

        path = _bars_file_path(sym)
        path.parent.mkdir(parents=True, exist_ok=True)
        lines = [
            f"{stamp};{_fmt_bar_num(vals[0])};{_fmt_bar_num(vals[1])};{_fmt_bar_num(vals[2])};{_fmt_bar_num(vals[3])};{_fmt_bar_num(vals[4])}"
            for stamp, vals in sorted(merged.items())
        ]
        tmp_path = path.with_name(f".{path.name}.tmp.{os.getpid()}")
        tmp_path.write_text("\n".join(lines) + "\n", encoding="utf-8")
        os.replace(tmp_path, path)
        _FILE_CACHE.pop(sym, None)
        _FILE_TIMES.pop(sym, None)
        _FILE_VERSION += 1

    return {
        "symbol": sym,
        "targetFile": path.name,
        "inserted": inserted,
        "overwritten": overwritten,
        "skipped": skipped,
        "totalBars": len(merged),
    }


def commit_mes_bars_import(raw_text: str, block_decisions: dict[str, dict[str, Any]] | None = None) -> dict[str, Any]:
    return commit_bars_import(raw_text, block_decisions=block_decisions, symbol="MES")


def _load_file_bars_indexed(symbol: str) -> tuple[list[Bar], list[int]]:
    sym = normalize_file_symbol(symbol) or symbol
    with _FILE_LOCK:
        cached = _FILE_CACHE.get(sym)
        cached_times = _FILE_TIMES.get(sym)
        if cached is not None and cached_times is not None:
            return cached, cached_times
        path = _bars_file_path(sym)
        if not path.is_file():
            raise ProviderError(f"找不到 {sym} K 线文件，请先导入 {sym} 的 1 分钟 K 线数据", retryable=False, code="missing_file")
        bars: list[Bar] = []
        for line_no, raw in enumerate(path.read_text(encoding="utf-8").splitlines(), start=1):
            line = raw.strip()
            if not line:
                continue
            try:
                stamp, open_, high, low, close, volume = line.split(";")
                # NinjaTrader 导出的分钟线时间戳是 K 线收盘（结束）时间，而图表按开盘（开始）时间索引，需回退 1 分钟。
                instant = datetime.strptime(stamp, "%Y%m%d %H%M%S").replace(tzinfo=timezone.utc) - timedelta(minutes=1)
            except ValueError as exc:
                raise ProviderError(f"{path.name} 第 {line_no} 行无法解析", retryable=False, code="bad_file") from exc
            bars.append({
                "time": int(instant.timestamp()) * 1000,
                "open": float(open_),
                "high": float(high),
                "low": float(low),
                "close": float(close),
                "volume": float(volume),
            })
        if not bars:
            raise ProviderError(f"{path.name} 没有 K 线", retryable=False, code="empty_file")
        bars.sort(key=lambda row: int(row["time"]))
        times = [int(row["time"]) for row in bars]
        _FILE_CACHE[sym] = bars
        _FILE_TIMES[sym] = times
        return bars, times


def _load_file_bars(symbol: str) -> list[Bar]:
    return _load_file_bars_indexed(symbol)[0]


def _slot_of_ms(res: str, t_ms: int) -> int:
    d = datetime.fromtimestamp(t_ms / 1000, timezone.utc)
    if res == "D":
        return int(d.replace(hour=0, minute=0, second=0, microsecond=0).timestamp()) * 1000
    if res == "W":
        wd = (d.weekday() + 1) % 7  # 周日为周起点
        return int((d - timedelta(days=wd)).replace(hour=0, minute=0, second=0, microsecond=0).timestamp()) * 1000
    if res == "M":
        return int(d.replace(day=1, hour=0, minute=0, second=0, microsecond=0).timestamp()) * 1000
    span = _SPAN_SEC.get(res, 60) * 1000
    return int(t_ms // span) * span
