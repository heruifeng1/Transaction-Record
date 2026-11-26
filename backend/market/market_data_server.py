#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""TradingView market-data gateway for moomoo US equities (OpenD bridge).

Public routes are deliberately prefix-agnostic. Nginx may expose this service
under /tv, /chart, or any other external prefix while the application itself
continues to serve /api, /ws and /static.
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import threading
import time
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Optional

from fastapi import Body, FastAPI, Query, Request, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

from providers import LocalUSProvider, MoomooUSProvider, ProviderError, ProviderManager
from providers.local_us import commit_bars_import, preview_bars_import
from paper_trading import PaperTradingEngine, PaperTradingError
from price_alerts import PriceAlertEngine, PriceAlertError
from market_watch import BackgroundMarketListener
from pine_service import PineCompilerService, PineScriptStore

LOG = logging.getLogger("market-data-tv")
logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")

BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR.parents[1] / "frontend" / "chart"
SERVER_HOST = os.environ.get("SERVER_HOST", "0.0.0.0")
SERVER_PORT = int(os.environ.get("SERVER_PORT", "5001"))
APP_BUILD = "20260920.7"

PROVIDER_MANAGER = ProviderManager([MoomooUSProvider(), LocalUSProvider()])
DATA_SOURCE_CHOICES = tuple(provider.code for provider in PROVIDER_MANAGER.providers)
DEFAULT_DATA_SOURCE = os.environ.get("TV_DEFAULT_PROVIDER", "LOCAL").strip().upper() or "LOCAL"
if DEFAULT_DATA_SOURCE not in DATA_SOURCE_CHOICES:
    DEFAULT_DATA_SOURCE = "LOCAL"
DEFAULT_INTERVAL = os.environ.get("TV_DEFAULT_INTERVAL", "1D").strip() or "1D"
DEFAULT_THEME = os.environ.get("TV_DEFAULT_THEME", "dark").strip().lower() or "dark"
if DEFAULT_THEME not in {"light", "dark"}:
    DEFAULT_THEME = "dark"
DEFAULT_RIGHT_TOOLBAR_VISIBLE = os.environ.get("TV_DEFAULT_RIGHT_TOOLBAR", "1").strip().lower() not in {"0", "false", "no", "off"}
DEFAULT_PAPER_TRADING_ENABLED = os.environ.get("TV_DEFAULT_PAPER_TRADING", "0").strip().lower() in {"1", "true", "yes", "on"}

# Single-user runtime preference. This file is intentionally absent from release ZIPs,
# so replacing application files does not reset the chosen exchange.
RUNTIME_SETTINGS_FILE = Path(
    os.environ.get("TV_RUNTIME_SETTINGS_FILE", str(BASE_DIR / "runtime" / "market_settings.json"))
).expanduser()
RUNTIME_SETTINGS_LOCK = threading.RLock()

PAPER_STATE_FILE = Path(
    os.environ.get("TV_PAPER_STATE_FILE", str(BASE_DIR / "runtime" / "paper_trading.json"))
).expanduser()
PAPER_ENGINE = PaperTradingEngine(
    PAPER_STATE_FILE,
    starting_balance=float(os.environ.get("TV_PAPER_STARTING_BALANCE", "100000")),
    fee_rate=float(os.environ.get("TV_PAPER_FEE_RATE", "0.0005")),
    leverage=float(os.environ.get("TV_PAPER_LEVERAGE", "10")),
)

ALERT_STATE_FILE = Path(
    os.environ.get("TV_ALERT_STATE_FILE", str(BASE_DIR / "runtime" / "price_alerts.json"))
).expanduser()
ALERT_ENGINE = PriceAlertEngine(
    ALERT_STATE_FILE,
    max_events=int(os.environ.get("TV_ALERT_MAX_EVENTS", "500")),
)

PINE_STATE_FILE = Path(
    os.environ.get("TV_PINE_STATE_FILE", str(BASE_DIR / "runtime" / "pine_scripts.json"))
).expanduser()
PINE_STORE = PineScriptStore(
    PINE_STATE_FILE,
    max_source_bytes=int(os.environ.get("TV_PINE_MAX_SOURCE_BYTES", "512000")),
)
PINE_COMPILER = PineCompilerService(
    BASE_DIR / "pine_compiler_cli.js",
    node_bin=os.environ.get("TV_PINE_NODE_BIN") or None,
    timeout_seconds=float(os.environ.get("TV_PINE_COMPILE_TIMEOUT_SECONDS", "8")),
    cache_size=int(os.environ.get("TV_PINE_COMPILE_CACHE_SIZE", "128")),
)


def _read_runtime_settings_unlocked() -> dict:
    try:
        raw = json.loads(RUNTIME_SETTINGS_FILE.read_text(encoding="utf-8"))
        return raw if isinstance(raw, dict) else {}
    except FileNotFoundError:
        return {}
    except Exception as exc:  # noqa: BLE001
        LOG.warning("读取运行设置失败 %s: %s", RUNTIME_SETTINGS_FILE, exc)
        return {}


def _write_runtime_settings_unlocked(settings: dict) -> None:
    RUNTIME_SETTINGS_FILE.parent.mkdir(parents=True, exist_ok=True)
    tmp = RUNTIME_SETTINGS_FILE.with_suffix(RUNTIME_SETTINGS_FILE.suffix + ".tmp")
    tmp.write_text(json.dumps(settings, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp, RUNTIME_SETTINGS_FILE)


def _default_symbol_for_source(source: str) -> str:
    value = str(source).upper()
    if value == "MOOMOO":
        return "MOOMOO:US.QQQ"
    return "LOCAL:US.QQQ"


def get_chart_preferences() -> dict:
    with RUNTIME_SETTINGS_LOCK:
        current = _read_runtime_settings_unlocked()
    source = str(current.get("data_source", DEFAULT_DATA_SOURCE)).strip().upper()
    if source not in DATA_SOURCE_CHOICES:
        source = DEFAULT_DATA_SOURCE
    symbol = str(current.get("symbol") or _default_symbol_for_source(source)).strip()
    interval = str(current.get("interval") or DEFAULT_INTERVAL).strip() or DEFAULT_INTERVAL
    extended = bool(current.get("extended", False))
    theme = str(current.get("theme", DEFAULT_THEME)).strip().lower()
    if theme not in {"light", "dark"}:
        theme = DEFAULT_THEME
    right_toolbar_visible = bool(current.get("right_toolbar_visible", DEFAULT_RIGHT_TOOLBAR_VISIBLE))
    return {
        "symbol": symbol,
        "interval": interval,
        "extended": extended,
        "theme": theme,
        "right_toolbar_visible": right_toolbar_visible,
        "paper_trading_enabled": get_paper_trading_enabled(),
    }


def set_chart_preferences(symbol: str, interval: str, extended: bool = False) -> dict:
    symbol_value = str(symbol or "").strip()
    interval_value = str(interval or "").strip()
    if not symbol_value:
        raise ValueError("symbol 不能为空")
    if not interval_value:
        raise ValueError("interval 不能为空")
    if len(symbol_value) > 128 or len(interval_value) > 16:
        raise ValueError("图表设置长度无效")
    with RUNTIME_SETTINGS_LOCK:
        current = _read_runtime_settings_unlocked()
        current["symbol"] = symbol_value
        current["interval"] = interval_value
        current["extended"] = bool(extended)
        current["updated_at"] = datetime.now(timezone.utc).isoformat()
        _write_runtime_settings_unlocked(current)
    return {"symbol": symbol_value, "interval": interval_value, "extended": bool(extended)}




def get_selected_theme() -> str:
    with RUNTIME_SETTINGS_LOCK:
        value = str(_read_runtime_settings_unlocked().get("theme", DEFAULT_THEME)).strip().lower()
    return value if value in {"light", "dark"} else DEFAULT_THEME


def set_selected_theme(value: str) -> str:
    theme = str(value or "").strip().lower()
    if theme not in {"light", "dark"}:
        raise ValueError(f"不支持的主题: {value}")
    with RUNTIME_SETTINGS_LOCK:
        current = _read_runtime_settings_unlocked()
        current["theme"] = theme
        current["updated_at"] = datetime.now(timezone.utc).isoformat()
        _write_runtime_settings_unlocked(current)
    return theme

def get_right_toolbar_visible() -> bool:
    with RUNTIME_SETTINGS_LOCK:
        current = _read_runtime_settings_unlocked()
    return bool(current.get("right_toolbar_visible", DEFAULT_RIGHT_TOOLBAR_VISIBLE))


def set_right_toolbar_visible(value: bool) -> bool:
    visible = bool(value)
    with RUNTIME_SETTINGS_LOCK:
        current = _read_runtime_settings_unlocked()
        current["right_toolbar_visible"] = visible
        current["updated_at"] = datetime.now(timezone.utc).isoformat()
        _write_runtime_settings_unlocked(current)
    return visible


def get_paper_trading_enabled() -> bool:
    with RUNTIME_SETTINGS_LOCK:
        current = _read_runtime_settings_unlocked()
    return bool(current.get("paper_trading_enabled", DEFAULT_PAPER_TRADING_ENABLED))


def set_paper_trading_enabled(value: bool) -> bool:
    enabled = bool(value)
    with RUNTIME_SETTINGS_LOCK:
        current = _read_runtime_settings_unlocked()
        current["paper_trading_enabled"] = enabled
        current["updated_at"] = datetime.now(timezone.utc).isoformat()
        _write_runtime_settings_unlocked(current)
    return enabled


def get_selected_data_source() -> str:
    with RUNTIME_SETTINGS_LOCK:
        value = str(_read_runtime_settings_unlocked().get("data_source", DEFAULT_DATA_SOURCE)).strip().upper()
    return value if value in DATA_SOURCE_CHOICES else DEFAULT_DATA_SOURCE


def set_selected_data_source(value: str) -> str:
    source = str(value or "").strip().upper()
    if source not in DATA_SOURCE_CHOICES:
        raise ValueError(f"不支持的数据源: {value}")
    with RUNTIME_SETTINGS_LOCK:
        current = _read_runtime_settings_unlocked()
        current["data_source"] = source
        current["updated_at"] = datetime.now(timezone.utc).isoformat()
        _write_runtime_settings_unlocked(current)
    PROVIDER_MANAGER.default_provider = source
    return source


def apply_selected_data_source() -> str:
    source = get_selected_data_source()
    PROVIDER_MANAGER.default_provider = source
    return source


apply_selected_data_source()


def _background_market_symbols() -> set[str]:
    symbols = set(ALERT_ENGINE.active_symbols())
    if get_paper_trading_enabled():
        symbols.update(PAPER_ENGINE.active_symbols())
    return symbols


def _background_market_bar(canonical: str, bar: dict) -> None:
    if get_paper_trading_enabled():
        PAPER_ENGINE.update_market_bar(canonical, bar)
    events = ALERT_ENGINE.update_market_bar(canonical, bar)
    for event in events:
        LOG.info(
            "价格警报触发 %s %s target=%s market=%s",
            event.get("symbol"), event.get("condition"), event.get("alertPrice"), event.get("marketPrice")
        )
    if events:
        # One-shot alerts are removed immediately after firing; wake the supervisor
        # so symbols that are no longer needed can close their provider stream now.
        try:
            BACKGROUND_MARKET.wake()
        except NameError:
            pass


BACKGROUND_MARKET = BackgroundMarketListener(
    PROVIDER_MANAGER,
    _background_market_symbols,
    _background_market_bar,
    enabled=lambda: bool(_background_market_symbols()),
    resolution=os.environ.get("TV_BACKGROUND_MARKET_RESOLUTION", "1"),
    reconcile_interval=float(os.environ.get("TV_BACKGROUND_MARKET_RECONCILE_SECONDS", "1")),
    reconnect_max_seconds=float(os.environ.get("TV_BACKGROUND_MARKET_RECONNECT_MAX_SECONDS", "30")),
    logger=LOG,
)

@asynccontextmanager
async def _lifespan(_app: FastAPI):
    BACKGROUND_MARKET.start()
    try:
        yield
    finally:
        await asyncio.to_thread(BACKGROUND_MARKET.stop)


app = FastAPI(title="TradingView Market Data Gateway", version="2.2.0", lifespan=_lifespan)
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.middleware("http")
async def cache_policy(request: Request, call_next):
    """Cache immutable TradingView library aggressively while keeping app shell fresh."""
    response = await call_next(request)
    path = request.url.path
    query = request.url.query
    if path == "/" or path.endswith("/market_chart.html"):
        response.headers["Cache-Control"] = "no-cache, max-age=0, must-revalidate"
    elif path.startswith("/static/charting_library/"):
        response.headers["Cache-Control"] = "public, max-age=31536000, immutable"
    elif path.startswith("/static/"):
        # Project JS/CSS are versioned with ?v=... in market_chart.html.
        response.headers["Cache-Control"] = (
            "public, max-age=604800, immutable" if query else "no-cache, max-age=0, must-revalidate"
        )
    elif path.startswith("/api/"):
        response.headers["Cache-Control"] = "no-store"
    return response


STATIC_DIR.mkdir(parents=True, exist_ok=True)
app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")


@app.get("/")
async def root():
    # Serve the chart shell directly so a clean public URL such as /tv/ stays
    # visible in the browser instead of redirecting to /tv/static/market_chart.html.
    return FileResponse(STATIC_DIR / "market_chart.html", media_type="text/html")


@app.get("/moomoo_demo.html")
async def legacy_moomoo_entry():
    # 旧 Flask 部署的入口 URL：重定向到官网一致的新图表页，保留 query 参数
    # （symbol/interval/extended 等由新页面的 datafeed 自行解析）。
    from starlette.responses import RedirectResponse
    return RedirectResponse("/static/market_chart.html", status_code=302)


def _selected_exchange_config() -> dict[str, str]:
    selected = apply_selected_data_source()
    return next(
        (row for row in PROVIDER_MANAGER.config_exchanges() if row.get("value") == selected),
        {"value": selected, "name": selected, "desc": selected},
    )


@app.get("/api/config")
async def api_config():
    supported = sorted(
        {resolution for provider in PROVIDER_MANAGER.providers for resolution in provider.supported_resolutions},
        key=lambda value: (not str(value).isdigit(), int(value) if str(value).isdigit() else str(value)),
    )
    return JSONResponse({
        "supports_search": True,
        "supports_group_request": False,
        "supports_marks": False,
        "supports_timescale_marks": False,
        "supports_time": True,
        "supported_resolutions": supported,
        # Search UI follows the server-wide selected provider. The main menu changes it.
        "exchanges": [_selected_exchange_config()],
        "selected_data_source": apply_selected_data_source(),
        "data_source_choices": PROVIDER_MANAGER.config_exchanges(),
        "paper_trading_enabled": get_paper_trading_enabled(),
        "app_build": APP_BUILD,
        "symbols_types": [
            {"name": "股票", "value": "stock"},
        ],
    })




def _pine_public_state(state: dict) -> dict:
    return {
        "scripts": state.get("scripts", []),
        "current_id": state.get("current_id"),
        "last_study_id": state.get("last_study_id"),
        "last_study_title": state.get("last_study_title"),
    }


@app.get("/api/pine/scripts")
async def api_pine_scripts():
    """Return the server-owned Pine script library; browser localStorage is not authoritative."""
    return JSONResponse({"s": "ok", **_pine_public_state(PINE_STORE.snapshot())})


@app.put("/api/pine/scripts")
async def api_pine_scripts_replace(payload: dict = Body(...)):
    try:
        scripts = payload.get("scripts") if isinstance(payload, dict) else None
        if not isinstance(scripts, list):
            raise ValueError("scripts 必须是数组")
        state = await asyncio.to_thread(PINE_STORE.replace_scripts, scripts, payload.get("current_id"))
        return JSONResponse({"s": "ok", **_pine_public_state(state)})
    except ValueError as exc:
        return JSONResponse({"s": "error", "errmsg": str(exc)}, status_code=400)


@app.post("/api/pine/state")
async def api_pine_state(payload: dict = Body(...)):
    try:
        state = PINE_STORE.snapshot()
        if "current_id" in payload:
            state = await asyncio.to_thread(PINE_STORE.set_current, payload.get("current_id"))
        if "last_study_id" in payload:
            state = await asyncio.to_thread(
                PINE_STORE.set_last_study,
                payload.get("last_study_id"),
                payload.get("last_study_title"),
            )
        return JSONResponse({"s": "ok", **_pine_public_state(state)})
    except ValueError as exc:
        return JSONResponse({"s": "error", "errmsg": str(exc)}, status_code=400)


@app.post("/api/pine/compile")
async def api_pine_compile(payload: dict = Body(...)):
    code = str((payload or {}).get("code") or "")
    if len(code.encode("utf-8")) > PINE_STORE.max_source_bytes:
        return JSONResponse({"s": "error", "errmsg": "Pine 源码超过服务器限制"}, status_code=413)
    if not PINE_COMPILER.available():
        return JSONResponse({"s": "error", "errmsg": "服务器 Pine 编译器不可用：请安装 Node.js 或配置 TV_PINE_NODE_BIN"}, status_code=503)
    try:
        compiled = await asyncio.to_thread(PINE_COMPILER.compile_one, code)
        return JSONResponse({"s": "ok", "compiled": compiled})
    except Exception as exc:  # noqa: BLE001
        LOG.exception("服务器 Pine 编译失败")
        return JSONResponse({"s": "error", "errmsg": str(exc)}, status_code=500)


@app.get("/api/pine/library")
async def api_pine_library():
    state = PINE_STORE.snapshot()
    scripts = state.get("scripts", [])
    if not PINE_COMPILER.available():
        return JSONResponse({"s": "error", "errmsg": "服务器 Pine 编译器不可用"}, status_code=503)
    try:
        compiled_rows = await asyncio.to_thread(PINE_COMPILER.compile_many, [str(x.get("code") or "") for x in scripts])
    except Exception as exc:  # noqa: BLE001
        LOG.exception("构建 Pine 指标库失败")
        return JSONResponse({"s": "error", "errmsg": str(exc)}, status_code=500)
    studies = []
    errors = []
    for script, compiled in zip(scripts, compiled_rows):
        if compiled.get("ok") and not compiled.get("isStrategy") and compiled.get("title"):
            row = dict(compiled)
            row["script_id"] = script.get("id")
            studies.append(row)
        elif not compiled.get("ok"):
            errors.append({"script_id": script.get("id"), "name": script.get("name"), "error": compiled.get("error")})
    return JSONResponse({"s": "ok", "studies": studies, "errors": errors})


@app.get("/api/pine/bootstrap")
async def api_pine_bootstrap():
    state = PINE_STORE.snapshot()
    last_id = state.get("last_study_id")
    last_compiled = None
    if last_id and PINE_COMPILER.available():
        script = next((x for x in state.get("scripts", []) if str(x.get("id")) == str(last_id)), None)
        if script:
            try:
                compiled = await asyncio.to_thread(PINE_COMPILER.compile_one, str(script.get("code") or ""))
                if compiled.get("ok") and not compiled.get("isStrategy"):
                    compiled = dict(compiled)
                    compiled["script_id"] = script.get("id")
                    last_compiled = compiled
            except Exception as exc:  # noqa: BLE001
                LOG.warning("恢复最近 Pine 指标编译失败: %s", exc)
    return JSONResponse({"s": "ok", **_pine_public_state(state), "last_compiled": last_compiled})


def _data_source_response(value: str):
    try:
        selected = set_selected_data_source(value)
    except ValueError as exc:
        return JSONResponse({"s": "error", "errmsg": str(exc)}, status_code=400)
    LOG.info("服务器行情数据源已切换为 %s", selected)
    return JSONResponse({"s": "ok", "data_source": selected})


@app.post("/api/config")
async def api_config_set(data_source: str = Query(..., description="MOOMOO / LOCAL")):
    """Compatibility write endpoint for deployments that only expose /api/config."""
    return _data_source_response(data_source)


@app.get("/api/preferences")
async def api_preferences():
    chart = get_chart_preferences()
    return JSONResponse({
        "s": "ok",
        "data_source": apply_selected_data_source(),
        "data_source_choices": PROVIDER_MANAGER.config_exchanges(),
        "app_build": APP_BUILD,
        **chart,
    })


@app.post("/api/preferences/chart")
async def api_chart_preferences_set(
    symbol: str = Query(..., description="Canonical TradingView symbol"),
    interval: str = Query(..., description="TradingView resolution"),
    extended: int = Query(0, ge=0, le=1),
):
    try:
        chart = set_chart_preferences(symbol, interval, bool(extended))
    except ValueError as exc:
        return JSONResponse({"s": "error", "errmsg": str(exc)}, status_code=400)
    return JSONResponse({"s": "ok", **chart})


@app.post("/api/preferences")
async def api_preferences_set(data_source: str = Query(..., description="MOOMOO / LOCAL")):
    return _data_source_response(data_source)




@app.post("/api/preferences/theme")
async def api_set_theme(theme: str = Query(..., description="light / dark")):
    try:
        selected = set_selected_theme(theme)
    except ValueError as exc:
        return JSONResponse({"s": "error", "errmsg": str(exc)}, status_code=400)
    LOG.info("图表主题已切换为 %s", selected)
    return JSONResponse({"s": "ok", "theme": selected})

@app.post("/api/preferences/right-toolbar")
async def api_set_right_toolbar(visible: int = Query(..., ge=0, le=1)):
    selected = set_right_toolbar_visible(bool(visible))
    LOG.info("桌面右侧工具栏显示状态已切换为 %s", selected)
    return JSONResponse({"s": "ok", "right_toolbar_visible": selected})


@app.post("/api/preferences/paper-trading")
async def api_set_paper_trading(enabled: int = Query(..., ge=0, le=1)):
    selected = set_paper_trading_enabled(bool(enabled))
    BACKGROUND_MARKET.wake()
    LOG.info("模拟交易状态已切换为 %s", selected)
    return JSONResponse({"s": "ok", "paper_trading_enabled": selected})


@app.post("/api/preferences/data-source")
async def api_set_data_source(source: str = Query(..., description="MOOMOO / LOCAL")):
    # Legacy/compatibility alias retained so older frontends continue to work.
    return _data_source_response(source)


def _paper_require_enabled() -> None:
    if not get_paper_trading_enabled():
        raise PaperTradingError("模拟交易当前已关闭")


def _paper_resolve_symbol(raw_symbol: str):
    apply_selected_data_source()
    resolved = PROVIDER_MANAGER.resolve(raw_symbol)
    if resolved is None:
        raise PaperTradingError(f"无法解析品种: {raw_symbol}")
    provider, ref = resolved
    return provider, ref


def _paper_market_price(raw_symbol: str) -> tuple[str, float]:
    provider, ref = _paper_resolve_symbol(raw_symbol)
    canonical = ref.canonical
    now_ms = int(time.time() * 1000)
    cached = ALERT_ENGINE.quote(canonical) or PAPER_ENGINE.quote(canonical)
    if cached and now_ms - int(cached.get("time") or 0) <= 15_000:
        return canonical, float(cached["last"])
    now = int(time.time())
    bars = provider.history(ref.symbol, "1", now - 3600, now + 1, 1)
    if not bars:
        raise PaperTradingError(f"{canonical} 暂无可用价格")
    bar = bars[-1]
    PAPER_ENGINE.update_quote(canonical, float(bar["close"]), ts_ms=int(time.time() * 1000))
    return canonical, float(bar["close"])


@app.get("/api/paper/state")
async def api_paper_state():
    data = PAPER_ENGINE.snapshot()
    return JSONResponse({"s": "ok", "enabled": get_paper_trading_enabled(), **data})


@app.get("/api/paper/quote")
async def api_paper_quote(symbol: str = Query(...)):
    try:
        canonical, price = await asyncio.to_thread(_paper_market_price, symbol)
        row = PAPER_ENGINE.quote(canonical) or {}
        return JSONResponse({"s": "ok", "symbol": canonical, "price": price, "time": row.get("time")})
    except (PaperTradingError, ProviderError) as exc:
        return JSONResponse({"s": "error", "errmsg": str(exc)}, status_code=400)


@app.post("/api/paper/orders")
async def api_paper_place_order(payload: dict = Body(...)):
    try:
        _paper_require_enabled()
        raw_symbol = str(payload.get("symbol") or "")
        canonical, market_price = await asyncio.to_thread(_paper_market_price, raw_symbol)
        normalized = dict(payload)
        normalized["symbol"] = canonical
        order = PAPER_ENGINE.place_order(normalized, market_price=market_price)
        BACKGROUND_MARKET.wake()
        return JSONResponse({"s": "ok", "order": order})
    except (PaperTradingError, ProviderError, ValueError, TypeError) as exc:
        return JSONResponse({"s": "error", "errmsg": str(exc)}, status_code=400)


@app.patch("/api/paper/orders/{order_id}")
async def api_paper_modify_order(order_id: str, payload: dict = Body(...)):
    try:
        _paper_require_enabled()
        order = PAPER_ENGINE.modify_order(order_id, payload)
        BACKGROUND_MARKET.wake()
        return JSONResponse({"s": "ok", "order": order})
    except (PaperTradingError, ValueError, TypeError) as exc:
        return JSONResponse({"s": "error", "errmsg": str(exc)}, status_code=400)


@app.delete("/api/paper/orders/{order_id}")
async def api_paper_cancel_order(order_id: str):
    try:
        _paper_require_enabled()
        order = PAPER_ENGINE.cancel_order(order_id)
        BACKGROUND_MARKET.wake()
        return JSONResponse({"s": "ok", "order": order})
    except PaperTradingError as exc:
        return JSONResponse({"s": "error", "errmsg": str(exc)}, status_code=400)


@app.delete("/api/paper/positions/{position_id}")
async def api_paper_close_position(position_id: str, qty: float | None = Query(None, gt=0)):
    try:
        _paper_require_enabled()
        snap = PAPER_ENGINE.snapshot()
        pos = next((p for p in snap["positions"] if p.get("id") == position_id), None)
        if not pos:
            raise PaperTradingError("持仓不存在")
        canonical, market_price = await asyncio.to_thread(_paper_market_price, pos["symbol"])
        order = PAPER_ENGINE.close_position(position_id, market_price=market_price, qty=qty)
        BACKGROUND_MARKET.wake()
        return JSONResponse({"s": "ok", "order": order, "symbol": canonical})
    except (PaperTradingError, ProviderError) as exc:
        return JSONResponse({"s": "error", "errmsg": str(exc)}, status_code=400)


@app.post("/api/paper/reset")
async def api_paper_reset():
    try:
        _paper_require_enabled()
        data = PAPER_ENGINE.reset()
        BACKGROUND_MARKET.wake()
        return JSONResponse({"s": "ok", **data})
    except PaperTradingError as exc:
        return JSONResponse({"s": "error", "errmsg": str(exc)}, status_code=400)


def _alert_resolve_symbol(raw_symbol: str):
    apply_selected_data_source()
    resolved = PROVIDER_MANAGER.resolve(raw_symbol)
    if resolved is None:
        raise PriceAlertError(f"无法解析品种: {raw_symbol}")
    provider, ref = resolved
    return provider, ref


def _alert_market_price(raw_symbol: str) -> tuple[str, float]:
    provider, ref = _alert_resolve_symbol(raw_symbol)
    canonical = ref.canonical
    cached = PAPER_ENGINE.quote(canonical)
    now_ms = int(time.time() * 1000)
    if cached and now_ms - int(cached.get("time") or 0) <= 15_000:
        return canonical, float(cached["last"])
    now = int(time.time())
    bars = provider.history(ref.symbol, "1", now - 3600, now + 1, 1)
    if not bars:
        raise PriceAlertError(f"{canonical} 暂无可用价格")
    price = float(bars[-1]["close"])
    PAPER_ENGINE.update_quote(canonical, price, ts_ms=now_ms)
    return canonical, price


@app.get("/api/alerts")
async def api_alerts(symbol: str = Query(""), include_disabled: int = Query(1, ge=0, le=1)):
    canonical = ""
    if symbol.strip():
        try:
            _, ref = _alert_resolve_symbol(symbol)
            canonical = ref.canonical
        except (PriceAlertError, ProviderError) as exc:
            return JSONResponse({"s": "error", "errmsg": str(exc)}, status_code=400)
    rows = ALERT_ENGINE.list_alerts(canonical or None, include_disabled=bool(include_disabled))
    return JSONResponse({"s": "ok", "alerts": rows})


@app.post("/api/alerts")
async def api_alert_create(payload: dict = Body(...)):
    try:
        raw_symbol = str(payload.get("symbol") or "").strip()
        canonical, market_price = await asyncio.to_thread(_alert_market_price, raw_symbol)
        row = ALERT_ENGINE.create_alert(
            symbol=canonical,
            price=payload.get("price"),
            condition=payload.get("condition", "cross"),
            frequency=payload.get("frequency", "once"),
            enabled=bool(payload.get("enabled", True)),
            current_price=market_price,
        )
        BACKGROUND_MARKET.wake()
        return JSONResponse({"s": "ok", "alert": row, "marketPrice": market_price})
    except (PriceAlertError, ProviderError, ValueError, TypeError) as exc:
        return JSONResponse({"s": "error", "errmsg": str(exc)}, status_code=400)


@app.patch("/api/alerts/{alert_id}")
async def api_alert_update(alert_id: str, payload: dict = Body(...)):
    try:
        current = ALERT_ENGINE.get_alert(alert_id)
        if not current:
            raise PriceAlertError("警报不存在")
        current_price = None
        if any(key in payload for key in ("price", "condition", "frequency", "enabled")):
            _, current_price = await asyncio.to_thread(_alert_market_price, current["symbol"])
        row = ALERT_ENGINE.update_alert(alert_id, payload, current_price=current_price)
        BACKGROUND_MARKET.wake()
        return JSONResponse({"s": "ok", "alert": row})
    except (PriceAlertError, ProviderError, ValueError, TypeError) as exc:
        return JSONResponse({"s": "error", "errmsg": str(exc)}, status_code=400)


@app.delete("/api/alerts/{alert_id}")
async def api_alert_delete(alert_id: str):
    try:
        row = ALERT_ENGINE.delete_alert(alert_id)
        BACKGROUND_MARKET.wake()
        return JSONResponse({"s": "ok", "alert": row})
    except PriceAlertError as exc:
        return JSONResponse({"s": "error", "errmsg": str(exc)}, status_code=400)


@app.get("/api/alerts/events")
async def api_alert_events(unread: int = Query(1, ge=0, le=1), limit: int = Query(50, ge=1, le=200)):
    return JSONResponse({"s": "ok", "events": ALERT_ENGINE.list_events(unread_only=bool(unread), limit=limit)})


@app.post("/api/alerts/events/ack")
async def api_alert_events_ack(payload: dict = Body(...)):
    ids = payload.get("ids") if isinstance(payload, dict) else []
    if not isinstance(ids, list):
        return JSONResponse({"s": "error", "errmsg": "ids 必须是数组"}, status_code=400)
    count = ALERT_ENGINE.acknowledge_events([str(x) for x in ids])
    return JSONResponse({"s": "ok", "acknowledged": count})


@app.post("/api/kline/import/preview")
async def api_kline_import_preview(payload: dict = Body(...)):
    content = payload.get("content") if isinstance(payload, dict) else None
    if not isinstance(content, str) or not content.strip():
        return JSONResponse({"s": "error", "errmsg": "请提供有效的 K 线文本内容"}, status_code=400)
    symbol = payload.get("symbol") if isinstance(payload, dict) else None
    filename = payload.get("filename") if isinstance(payload, dict) else None
    try:
        preview = await asyncio.to_thread(preview_bars_import, content, symbol=symbol, filename=filename)
        return JSONResponse({"s": "ok", **preview})
    except ProviderError as exc:
        return JSONResponse({"s": "error", "errmsg": str(exc)}, status_code=400)


@app.post("/api/kline/import/commit")
async def api_kline_import_commit(payload: dict = Body(...)):
    content = payload.get("content") if isinstance(payload, dict) else None
    if not isinstance(content, str) or not content.strip():
        return JSONResponse({"s": "error", "errmsg": "请提供有效的 K 线文本内容"}, status_code=400)
    decisions = payload.get("blockDecisions") if isinstance(payload, dict) else None
    if decisions is not None and not isinstance(decisions, dict):
        return JSONResponse({"s": "error", "errmsg": "blockDecisions 格式无效"}, status_code=400)
    symbol = payload.get("symbol") if isinstance(payload, dict) else None
    filename = payload.get("filename") if isinstance(payload, dict) else None
    try:
        result = await asyncio.to_thread(
            commit_bars_import,
            content,
            block_decisions=decisions,
            symbol=symbol,
            filename=filename,
        )
        return JSONResponse({"s": "ok", **result})
    except ProviderError as exc:
        return JSONResponse({"s": "error", "errmsg": str(exc)}, status_code=400)


@app.get("/api/symbols")
async def api_symbols(symbol: str = Query(..., description="US.QQQ / MOOMOO:US.QQQ")):
    apply_selected_data_source()
    try:
        resolved = PROVIDER_MANAGER.resolve(symbol)
        if resolved is None:
            raise ProviderError(f"无法解析品种: {symbol}", retryable=False, code="bad_symbol")
        provider, ref = resolved
        meta = await asyncio.to_thread(provider.symbol_info, ref.symbol)
        return JSONResponse(meta)
    except ProviderError as exc:
        return JSONResponse(
            {"s": "error", "errmsg": str(exc), "retryable": exc.retryable},
            status_code=502 if exc.retryable else 400,
        )


@app.get("/api/search")
async def api_search(
    query: str = Query("", description="搜索关键词"),
    exchange: str = Query("", description="MOOMOO / LOCAL"),
    limit: int = Query(30, ge=1, le=100),
):
    raw_query = (query or "").strip()
    q = raw_query.upper()
    provider_codes = {provider.code for provider in PROVIDER_MANAGER.providers}

    # Explicit prefix is a power-user override. Otherwise the server preference wins.
    provider_hint = ""
    if ":" in raw_query:
        prefix, rest = raw_query.split(":", 1)
        prefix = prefix.strip().upper()
        if prefix in provider_codes:
            provider_hint = prefix
            q = rest.strip().upper()
    if not provider_hint:
        requested_exchange = (exchange or "").strip().upper()
        selected = apply_selected_data_source()
        provider_hint = requested_exchange if requested_exchange == selected else selected

    try:
        results = await asyncio.to_thread(PROVIDER_MANAGER.search, q, provider_hint, limit)
        return JSONResponse(results)
    except ProviderError as exc:
        return JSONResponse(
            {"s": "error", "errmsg": str(exc), "retryable": exc.retryable},
            status_code=502 if exc.retryable else 400,
        )


@app.get("/api/time")
async def api_time():
    return JSONResponse(int(time.time()))


@app.get("/api/health")
async def api_health():
    return JSONResponse({
        "s": "ok",
        "app_build": APP_BUILD,
        "selected_data_source": apply_selected_data_source(),
        "providers": [provider.health() for provider in PROVIDER_MANAGER.providers],
        "background_market": BACKGROUND_MARKET.status(),
        "pine": {
            "storage": "server",
            "compiler": "server",
            "compiler_available": PINE_COMPILER.available(),
            "state_file": str(PINE_STATE_FILE),
        },
        "alerts": {
            "active": len(ALERT_ENGINE.list_alerts(include_disabled=False)),
            "total": len(ALERT_ENGINE.list_alerts()),
            "unread_events": len(ALERT_ENGINE.list_events(unread_only=True, limit=200)),
        },
    })


def _to_epoch_seconds(value: Optional[int], default: int) -> int:
    if value is None:
        return default
    value = int(value)
    return value // 1000 if value > 100_000_000_000 else value


def _parse_utc_date(value: Optional[str], default: int, *, end_of_day: bool = False) -> int:
    if not value:
        return default
    text = value.strip().replace("T", " ")
    for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%d"):
        try:
            dt = datetime.strptime(text, fmt).replace(tzinfo=timezone.utc)
            if fmt == "%Y-%m-%d" and end_of_day:
                dt += timedelta(days=1)
            return int(dt.timestamp())
        except ValueError:
            continue
    raise ValueError(f"日期格式错误: {value}")


def _history_bounds(
    start_date: Optional[str], end_date: Optional[str], from_ts: Optional[int], to_ts: Optional[int]
) -> tuple[int, int]:
    now = int(time.time())
    if from_ts is not None or to_ts is not None:
        start = _to_epoch_seconds(from_ts, now - 365 * 86400)
        end = _to_epoch_seconds(to_ts, now + 1)
    elif start_date or end_date:
        start = _parse_utc_date(start_date, now - 365 * 86400)
        end = _parse_utc_date(end_date, now + 1, end_of_day=True)
    else:
        start, end = now - 365 * 86400, now + 1
    if end < start:
        start, end = end, start
    return start, min(end, now + 1)


def _bars_response(bars: list[dict]) -> dict:
    return {
        "s": "ok",
        "t": [bar["time"] for bar in bars],
        "o": [bar["open"] for bar in bars],
        "h": [bar["high"] for bar in bars],
        "l": [bar["low"] for bar in bars],
        "c": [bar["close"] for bar in bars],
        "v": [bar["volume"] for bar in bars],
    }


def _resolution_seconds(resolution: str) -> int:
    value = str(resolution or "").strip()
    upper = value.upper()
    if upper in {"D", "1D"}:
        return 86400
    if upper in {"W", "1W"}:
        return 7 * 86400
    if value == "1M" or upper == "M":
        return 31 * 86400
    try:
        minutes = int(value)
    except ValueError as exc:
        raise ValueError(f"unsupported resolution: {resolution}") from exc
    if minutes <= 0:
        raise ValueError(f"unsupported resolution: {resolution}")
    return minutes * 60


@app.get("/api/history/earliest")
async def api_history_earliest(
    symbol: str = Query(..., description="交易品种"),
    resolution: str = Query("1D", description="TradingView resolution"),
    countback: int = Query(2200, ge=100, le=5000),
):
    """Return a replay chunk beginning at the exchange's earliest known listing time.

    This route is intentionally separate from the normal TradingView history
    contract.  The Replay UI uses it only for "最早可用日期" so it does not
    have to crawl backwards through thousands of normal history requests.
    """
    apply_selected_data_source()
    try:
        resolved = PROVIDER_MANAGER.resolve(symbol)
        if resolved is None:
            raise ProviderError(f"无法解析品种: {symbol}", retryable=False, code="bad_symbol")
        provider, ref = resolved
        hint = await asyncio.to_thread(provider.earliest_available_time, ref.symbol)
        if hint is None:
            raise ProviderError("交易所没有提供该品种的最早上市时间", retryable=False, code="earliest_unknown")
        step = _resolution_seconds(resolution)
        # Start slightly before the listing timestamp so candle alignment cannot
        # skip the first bar.  Request a bounded forward chunk for Replay.
        start = max(0, int(hint) - step * 2)
        now = int(time.time()) + 1
        end = min(now, start + step * max(countback + 32, 300))
        bars = await asyncio.to_thread(provider.history, ref.symbol, resolution, start, end, 0)
        # Some exchanges start publishing candles shortly after the listing
        # timestamp. Walk forward in contiguous bounded windows if necessary.
        probe_start = end
        probes = 0
        while not bars and probe_start < now and probes < 12:
            probe_end = min(now, probe_start + step * max(countback + 32, 300))
            bars = await asyncio.to_thread(provider.history, ref.symbol, resolution, probe_start, probe_end, 0)
            probe_start = probe_end
            probes += 1
        if not bars:
            return JSONResponse({"s": "no_data"})
        bars = sorted(bars, key=lambda row: int(row["time"]))[:countback]
        payload = _bars_response(bars)
        payload["first_time"] = int(bars[0]["time"])
        payload["listing_time"] = int(hint) * 1000
        payload["provider"] = provider.code
        return JSONResponse(payload)
    except ValueError as exc:
        return JSONResponse({"s": "error", "errmsg": str(exc)}, status_code=400)
    except ProviderError as exc:
        LOG.warning("earliest history failed %s/%s: %s", symbol, resolution, exc)
        return JSONResponse(
            {"s": "error", "errmsg": str(exc), "retryable": exc.retryable},
            status_code=502 if exc.retryable else 400,
        )


@app.get("/api/history")
async def api_history(
    symbol: str = Query(..., description="交易品种"),
    resolution: str = Query("1D", description="TradingView resolution"),
    start_date: Optional[str] = Query(None),
    end_date: Optional[str] = Query(None),
    from_: Optional[int] = Query(None, alias="from"),
    to: Optional[int] = Query(None),
    countback: int = Query(0, ge=0),
    extended_time: int = Query(0),  # compatibility; crypto providers ignore it
):
    del extended_time
    apply_selected_data_source()
    try:
        resolved = PROVIDER_MANAGER.resolve(symbol)
        if resolved is None:
            raise ProviderError(f"无法解析品种: {symbol}", retryable=False, code="bad_symbol")
        provider, ref = resolved
        p_from, p_to = _history_bounds(start_date, end_date, from_, to)
        bars = await asyncio.to_thread(provider.history, ref.symbol, resolution, p_from, p_to, countback)
    except ValueError as exc:
        return JSONResponse({"s": "error", "errmsg": str(exc)}, status_code=400)
    except ProviderError as exc:
        LOG.warning("history failed %s/%s: %s", symbol, resolution, exc)
        return JSONResponse(
            {"s": "error", "errmsg": str(exc), "retryable": exc.retryable},
            status_code=502 if exc.retryable else 400,
        )
    if not bars:
        earlier = getattr(provider, "previous_bar_time", None)
        hint = await asyncio.to_thread(earlier, ref.symbol, resolution, p_to) if earlier else None
        # 图表库把 nextTime 当作秒，再乘 1000。指到区间之前的最后一根，避免把历史终点判死。
        if hint:
            return JSONResponse({"s": "no_data", "nextTime": int(hint) // 1000})
        return JSONResponse({"s": "no_data"})
    return JSONResponse(_bars_response(bars))


@app.websocket("/ws/live")
async def ws_live(
    websocket: WebSocket,
    symbol: str = Query("US.QQQ"),
    resolution: str = Query("1"),
    extended_time: int = Query(0),  # compatibility
):
    del extended_time
    apply_selected_data_source()
    await websocket.accept()
    stream = None
    try:
        resolved = PROVIDER_MANAGER.resolve(symbol)
        if resolved is None:
            raise ProviderError(f"无法解析品种: {symbol}", retryable=False, code="bad_symbol")
        provider, ref = resolved
        stream = await asyncio.to_thread(provider.open_kline_stream, ref.symbol, resolution)
        await websocket.send_json({
            "type": "subscribed",
            "symbol": ref.canonical,
            "resolution": resolution,
            "ok": True,
            "gateway": {"connected": True, "source": provider.code, "name": provider.display_name},
        })
        while True:
            bar = await asyncio.to_thread(stream.recv)
            if bar is None:
                # 休市/非交易时段无新 bar：避免忙循环烧 CPU
                await asyncio.sleep(1.0)
                continue
            PAPER_ENGINE.update_quote(ref.canonical, float(bar["close"]), ts_ms=int(time.time() * 1000))
            await websocket.send_json({
                "type": "kline",
                "symbol": ref.canonical,
                "resolution": resolution,
                **bar,
            })
    except WebSocketDisconnect:
        pass
    except ProviderError as exc:
        try:
            await websocket.send_json({
                "type": "subscribed",
                "symbol": symbol,
                "resolution": resolution,
                "ok": False,
                "retryable": exc.retryable,
                "errmsg": str(exc),
                "gateway": {"connected": False},
            })
        except Exception:
            pass
    except Exception as exc:  # noqa: BLE001
        LOG.debug("WebSocket bridge stopped: %s", exc)
    finally:
        if stream is not None:
            try:
                await asyncio.to_thread(stream.close)
            except Exception:
                pass
        try:
            await websocket.close()
        except Exception:
            pass


if __name__ == "__main__":
    import uvicorn

    print(f"TradingView market-data gateway -> http://127.0.0.1:{SERVER_PORT}/static/market_chart.html")
    print(f"Server data source -> {apply_selected_data_source()}")
    uvicorn.run(app, host=SERVER_HOST, port=SERVER_PORT, log_level="info")
