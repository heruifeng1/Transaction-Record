"""moomoo US-equity market-data provider (local OpenD bridge).

通过本机运行的 moomoo OpenD (127.0.0.1:11111) 提供真实美股行情：

- 历史 K 线：``request_history_kline``（start/end 分页，end 安全截断到过去避免
  OpenD 等待未来时刻）
- 实时 K 线：``subscribe`` + ``get_cur_kline``（返回最新 N 根，含未完成 bar 的价格跳动）
- 快照/名称：``get_market_snapshot``

连接使用官方 SDK ``moomoo-api``，单例复用 + 全局锁串行化调用。
"""
from __future__ import annotations

import logging
import threading
import time
from datetime import datetime, timedelta, timezone
from typing import Any
from zoneinfo import ZoneInfo

from .base import Bar, KlineStream, MarketDataProvider, ProviderError

LOG = logging.getLogger("moomoo-us")

_NY_TZ = ZoneInfo("America/New_York")
_UTC = timezone.utc

try:
    from moomoo import AuType, KLType, OpenQuoteContext, RET_OK
except Exception as exc:  # pragma: no cover
    OpenQuoteContext = None
    KLType = None
    AuType = None
    RET_OK = 0
    _SDK_IMPORT_ERROR = exc
else:
    _SDK_IMPORT_ERROR = None

_HOST = "127.0.0.1"
_PORT = 11111

# 仅声明已实测可用的周期（OpenD 对 K_3M/K_120M 历史请求会挂起，故不列入）
_RESOLUTIONS = ("1", "5", "15", "30", "60", "240", "1D", "1W", "1M")

_KL_ATTR = {
    "1": "K_1M", "5": "K_5M", "15": "K_15M", "30": "K_30M",
    "60": "K_60M", "240": "K_240M",
    "D": "K_DAY", "W": "K_WEEK", "M": "K_MON",
}
_SPAN_SEC = {
    "1": 60, "5": 300, "15": 900, "30": 1800, "60": 3600,
    "240": 14400, "D": 86400, "W": 604800, "M": 2592000,
}

# 常用美股/ETF 清单（搜索与快速跳转）。moomoo 美股代码格式 US.XXXX。
_US_SYMBOLS = [
    ("US.QQQ", "纳指100 ETF (QQQ)", "Invesco QQQ Trust"),
    ("US.SPY", "标普500 ETF (SPY)", "SPDR S&P 500 ETF Trust"),
    ("US.DIA", "道指 ETF (DIA)", "SPDR Dow Jones Industrial Average ETF"),
    ("US.IWM", "罗素2000 ETF (IWM)", "iShares Russell 2000 ETF"),
    ("US.VTI", "全市场 ETF (VTI)", "Vanguard Total Stock Market ETF"),
    ("US.AAPL", "苹果 (AAPL)", "Apple Inc."),
    ("US.MSFT", "微软 (MSFT)", "Microsoft Corporation"),
    ("US.NVDA", "英伟达 (NVDA)", "NVIDIA Corporation"),
    ("US.TSLA", "特斯拉 (TSLA)", "Tesla Inc."),
    ("US.AMZN", "亚马逊 (AMZN)", "Amazon.com Inc."),
    ("US.GOOGL", "谷歌 (GOOGL)", "Alphabet Inc. Class A"),
    ("US.META", "Meta (META)", "Meta Platforms Inc."),
    ("US.NFLX", "奈飞 (NFLX)", "Netflix Inc."),
    ("US.AMD", "AMD (AMD)", "Advanced Micro Devices Inc."),
    ("US.INTC", "英特尔 (INTC)", "Intel Corporation"),
    ("US.AVGO", "博通 (AVGO)", "Broadcom Inc."),
    ("US.JPM", "摩根大通 (JPM)", "JPMorgan Chase & Co."),
    ("US.BAC", "美国银行 (BAC)", "Bank of America Corporation"),
    ("US.KO", "可口可乐 (KO)", "The Coca-Cola Company"),
    ("US.PEP", "百事 (PEP)", "PepsiCo Inc."),
    ("US.DIS", "迪士尼 (DIS)", "The Walt Disney Company"),
    ("US.MCD", "麦当劳 (MCD)", "McDonald's Corporation"),
    ("US.V", "Visa (V)", "Visa Inc."),
    ("US.MA", "万事达 (MA)", "Mastercard Incorporated"),
    ("US.XOM", "埃克森美孚 (XOM)", "Exxon Mobil Corporation"),
    ("US.UNH", "联合健康 (UNH)", "UnitedHealth Group Inc."),
    ("US.LMT", "洛克希德马丁 (LMT)", "Lockheed Martin Corporation"),
    ("US.BA", "波音 (BA)", "The Boeing Company"),
    ("US.PLTR", "Palantir (PLTR)", "Palantir Technologies Inc."),
    ("US.TSM", "台积电 (TSM)", "Taiwan Semiconductor Manufacturing"),
]

_ALIASES = {
    "QQQ": "US.QQQ", "SPY": "US.SPY", "AAPL": "US.AAPL", "MSFT": "US.MSFT",
    "NVDA": "US.NVDA", "TSLA": "US.TSLA", "AMZN": "US.AMZN",
    "GOOGL": "US.GOOGL", "META": "US.META", "NFLX": "US.NFLX", "AMD": "US.AMD",
}


def _short_res(resolution: str) -> str:
    value = str(resolution or "1D").upper()
    if value in ("D", "DAY", "1D"):
        return "D"
    if value in ("W", "WEEK", "1W"):
        return "W"
    if value in ("M", "MONTH", "1M"):
        return "M"
    return value


def _kl_type(res: str):
    attr = _KL_ATTR.get(res)
    if attr is None or KLType is None:
        return None
    return getattr(KLType, attr)


def _safe_end_ts(to_ts: int) -> int:
    """OpenD 对“未来/未收盘当日”的 end 会挂起等待，统一截断到明确的过去时刻。"""
    now = int(time.time())
    end = min(int(to_ts), now - 60)
    et = datetime.fromtimestamp(end, _NY_TZ)
    # 若落在美东周六/周日或尚未到常规收盘 16:00（即今天还没走完），回退到最近完整收盘日
    if et.weekday() >= 5 or et.hour < 16:
        cursor = et - timedelta(days=1)
        while cursor.weekday() >= 5:
            cursor -= timedelta(days=1)
        return int(cursor.replace(hour=23, minute=59, second=59, tzinfo=_NY_TZ).timestamp())
    return end


def _row_to_bar(row) -> Bar:
    t = row["time_key"]
    if isinstance(t, str):
        dt = datetime.strptime(t[:19], "%Y-%m-%d %H:%M:%S")
    else:
        try:
            dt = t.to_pydatetime()
        except Exception:
            dt = t
    if dt.tzinfo is None:
        # moomoo 返回的美东本地时间（naive），显式按纽约时区解释
        dt = dt.replace(tzinfo=_NY_TZ)
    ts_ms = int(dt.timestamp() * 1000)
    return {
        "time": ts_ms,
        "open": float(row["open"]),
        "high": float(row["high"]),
        "low": float(row["low"]),
        "close": float(row["close"]),
        "volume": float(row["volume"]) if row.get("volume") is not None else 0.0,
    }


def _df_to_bars(df) -> list[Bar]:
    if df is None or len(df) == 0:
        return []
    return [_row_to_bar(row) for _, row in df.iterrows()]


class _MoomooConnection:
    """进程内单例 OpenQuoteContext + 全局锁（SDK 连接复用，调用串行化）。"""

    _instance: "OpenQuoteContext | None" = None
    _create_lock = threading.Lock()
    _call_lock = threading.RLock()

    @classmethod
    def get(cls):
        if cls._instance is None:
            with cls._create_lock:
                if cls._instance is None:
                    if OpenQuoteContext is None:
                        raise ProviderError(
                            f"moomoo-api SDK 未安装或导入失败: {_SDK_IMPORT_ERROR}",
                            retryable=False,
                            code="sdk_missing",
                        )
                    try:
                        cls._instance = OpenQuoteContext(host=_HOST, port=_PORT, is_encrypt=None)
                    except Exception as exc:  # noqa: BLE001
                        LOG.error("moomoo OpenD 连接失败: %s", exc)
                        raise ProviderError(
                            f"moomoo OpenD 连接失败: {exc}",
                            retryable=True,
                            code="opend_unreachable",
                        ) from exc
        return cls._instance

    @classmethod
    def reset(cls) -> None:
        with cls._create_lock:
            if cls._instance is not None:
                try:
                    cls._instance.close()
                except Exception:  # noqa: BLE001
                    pass
                cls._instance = None


class MoomooUSProvider(MarketDataProvider):
    """真实美股行情提供者（moomoo OpenD 本地桥）。"""

    code = "MOOMOO"
    display_name = "moomoo 美股"
    supported_resolutions = tuple(_RESOLUTIONS)

    def normalize_symbol(self, symbol: str) -> str:
        value = str(symbol or "").strip().upper()
        if not value:
            return ""
        if value in _ALIASES:
            return _ALIASES[value]
        if value.startswith("US.") and value[3:] and value[3:].replace(".", "").isalnum():
            return value
        # 纯 ticker（如 AAPL）自动补 US. 前缀
        if value.isalnum() and 1 <= len(value) <= 6:
            return "US." + value
        return ""

    def _snapshot_names(self, codes: list[str]) -> dict[str, str]:
        try:
            ctx = _MoomooConnection.get()
            with _MoomooConnection._call_lock:
                ret, data = ctx.get_market_snapshot(codes)
            if ret != RET_OK or data is None or len(data) == 0:
                return {}
            mapping = {}
            for _, row in data.iterrows():
                try:
                    mapping[str(row["code"])] = str(row["name"])
                except Exception:  # noqa: BLE001
                    continue
            return mapping
        except Exception as exc:  # noqa: BLE001
            LOG.warning("moomoo snapshot 失败: %s", exc)
            return {}

    def symbol_info(self, symbol: str) -> dict[str, Any]:
        symbol = self.normalize_symbol(symbol)
        if not symbol:
            raise ProviderError("invalid moomoo US symbol", retryable=False, code="bad_symbol")
        ticker = symbol.split(".", 1)[1] if symbol.startswith("US.") else symbol
        names = self._snapshot_names([symbol])
        name = names.get(symbol) or f"{ticker}"
        canonical = f"{self.code}:{symbol}"
        return {
            "s": "ok",
            "name": canonical,
            "ticker": canonical,
            "description": name,
            "type": "stock",
            "session": "24x7",
            "exchange": self.code,
            "listed_exchange": "NASDAQ",
            "timezone": "America/New_York",
            "has_intraday": True,
            "has_daily": True,
            "has_weekly_and_monthly": True,
            "supported_resolutions": list(self.supported_resolutions),
            "pricescale": 100,
            "minmov": 1,
            "fractional": False,
            "currency_code": "USD",
            "volume_precision": 0,
            "data_status": "streaming",
        }

    def search(self, query: str, limit: int = 30) -> list[dict[str, Any]]:
        q = str(query or "").strip().upper()
        results: list[dict[str, Any]] = []
        matched = []
        for code, cn, en in _US_SYMBOLS:
            ticker = code.split(".", 1)[1]
            if q and q not in code and q not in ticker and q not in cn.upper() and q not in en.upper():
                continue
            matched.append((code, cn))
            if len(matched) >= limit:
                break
        if not matched:
            # 允许任意合法 ticker 直通搜索（用户输入如 PLTR）
            try:
                normalized = self.normalize_symbol(q)
                if normalized:
                    matched.append((normalized, normalized))
            except Exception:  # noqa: BLE001
                pass
        names = self._snapshot_names([code for code, _ in matched]) if matched else {}
        for code, cn in matched:
            canonical = f"{self.code}:{code}"
            results.append({
                "symbol": canonical,
                "full_name": canonical,
                "description": names.get(code) or cn,
                "exchange": self.code,
                "ticker": canonical,
                "type": "stock",
            })
        return results[:limit]

    def earliest_available_time(self, symbol: str) -> int | None:
        return int(datetime(2022, 1, 3, 9, 30, tzinfo=_NY_TZ).timestamp())

    def health(self) -> dict[str, Any]:
        return {
            "provider": self.code,
            "name": self.display_name,
            "supported_resolutions": list(self.supported_resolutions),
            "source": "moomoo-opend",
            "endpoint": f"{_HOST}:{_PORT}",
        }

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
            raise ProviderError("invalid moomoo US symbol", retryable=False, code="bad_symbol")
        res = _short_res(resolution)
        kl = _kl_type(res)
        if kl is None:
            raise ProviderError(
                f"MOOMOO does not support resolution {resolution!r}",
                retryable=False,
                code="unsupported_resolution",
            )
        ctx = _MoomooConnection.get()
        with _MoomooConnection._call_lock:
            if count_back > 0:
                # 最新 N 根（含未完成 bar）：subscribe + get_cur_kline
                subtype = getattr(KLType, _KL_ATTR[res])
                try:
                    sret, _msg = ctx.subscribe([symbol], [subtype])
                    if sret != RET_OK:
                        LOG.warning("moomoo subscribe %s/%s failed: %s", symbol, res, _msg)
                except Exception as exc:  # noqa: BLE001
                    LOG.warning("moomoo subscribe error: %s", exc)
                ret, data = ctx.get_cur_kline(symbol, max(1, int(count_back)), kl, AuType.QFQ)
                if ret != RET_OK:
                    raise ProviderError(
                        f"moomoo get_cur_kline {symbol}/{res} 失败: {data}",
                        retryable=True,
                        code="opend_kline_error",
                    )
                bars = _df_to_bars(data)
                to_ms = int(to_ts) * 1000
                return [b for b in bars if b["time"] < to_ms][-count_back:]
            # 分页历史：start/end
            start_dt = datetime.fromtimestamp(int(from_ts), _UTC).strftime("%Y-%m-%d %H:%M:%S")
            end_dt = datetime.fromtimestamp(_safe_end_ts(to_ts), _UTC).strftime("%Y-%m-%d %H:%M:%S")
            all_bars: list[Bar] = []
            page_key = None
            for _page in range(200):  # 防呆上限 200 页
                try:
                    ret, data, page_key = ctx.request_history_kline(
                        symbol,
                        start=start_dt,
                        end=end_dt,
                        ktype=kl,
                        autype=AuType.QFQ,
                        max_count=1000,
                        page_req_key=page_key,
                    )
                except Exception as exc:  # noqa: BLE001
                    raise ProviderError(
                        f"moomoo request_history_kline {symbol}/{res} 异常: {exc}",
                        retryable=True,
                        code="opend_kline_error",
                    ) from exc
                if ret != RET_OK:
                    # 区间无交易数据（如周末/休市）时 moomoo 返回"无效时间段"等提示，
                    # 此时返回空列表（no_data）而非抛错，避免图表库加载中断。
                    if data is not None and isinstance(data, str) and (
                        "无效" in data or "invalid" in data.lower() or "no data" in data.lower()
                    ):
                        return []
                    raise ProviderError(
                        f"moomoo history {symbol}/{res} 失败: {data}",
                        retryable=True,
                        code="opend_kline_error",
                    )
                all_bars.extend(_df_to_bars(data))
                if page_key is None or page_key == "" or len(data) == 0:
                    break
            from_ms = int(from_ts) * 1000
            to_ms = int(to_ts) * 1000
            bars = [b for b in all_bars if b["time"] >= from_ms and b["time"] < to_ms]
            bars.sort(key=lambda b: int(b["time"]))
            return bars

    # ---------------- live stream ----------------

    def open_kline_stream(self, symbol: str, resolution: str) -> KlineStream:
        symbol = self.normalize_symbol(symbol)
        if not symbol:
            raise ProviderError("invalid moomoo US symbol", retryable=False, code="bad_symbol")
        res = _short_res(resolution)
        if _kl_type(res) is None:
            raise ProviderError(
                f"MOOMOO does not support resolution {resolution!r}",
                retryable=False,
                code="unsupported_resolution",
            )
        return _MoomooKlineStream(self, symbol, res)


class _MoomooKlineStream(KlineStream):
    def __init__(self, provider: MoomooUSProvider, symbol: str, res: str):
        self._provider = provider
        self._symbol = symbol
        self._res = res
        self._kl = _kl_type(res)
        self._subtype = getattr(KLType, _KL_ATTR[res])
        self._last_key: tuple | None = None  # (time, close) 去重，盘中价格跳动会更新
        self._closed = False

    def recv(self) -> Bar | None:
        if self._closed:
            return None
        try:
            ctx = _MoomooConnection.get()
            with _MoomooConnection._call_lock:
                try:
                    sret, _msg = ctx.subscribe([self._symbol], [self._subtype])
                    if sret != RET_OK:
                        LOG.debug("moomoo subscribe %s/%s: %s", self._symbol, self._res, _msg)
                except Exception as exc:  # noqa: BLE001
                    LOG.debug("moomoo subscribe error: %s", exc)
                ret, data = ctx.get_cur_kline(self._symbol, 1, self._kl, AuType.QFQ)
            if ret != RET_OK or data is None or len(data) == 0:
                return None
            bar = _row_to_bar(data.iloc[-1])
            key = (bar["time"], round(float(bar["close"]), 4))
            if self._last_key == key:
                return None  # 同一根且价格未变：休市或静默
            self._last_key = key
            return bar
        except ProviderError as exc:
            LOG.warning("moomoo stream 错误: %s", exc)
            return None
        except Exception as exc:  # noqa: BLE001
            LOG.warning("moomoo stream 异常: %s", exc)
            return None

    def close(self) -> None:
        self._closed = True
