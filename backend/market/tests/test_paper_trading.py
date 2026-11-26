from __future__ import annotations

import asyncio
import json
from pathlib import Path

import market_data_server as server
from paper_trading import PaperTradingEngine


ROOT = Path(__file__).resolve().parents[1]
STATIC = Path(__file__).resolve().parents[3] / "frontend" / "chart"
HTML = (STATIC / "market_chart.html").read_text(encoding="utf-8")
BROKER = (STATIC / "paper_broker.js").read_text(encoding="utf-8")
DATAFEED = (STATIC / "market_datafeed.js").read_text(encoding="utf-8")


def test_market_order_position_and_equity(tmp_path):
    engine = PaperTradingEngine(tmp_path / "paper.json", starting_balance=100_000, fee_rate=0, leverage=10)
    engine.update_quote("OKX:BTC-USDT-SWAP", 100)
    order = engine.place_order({"symbol": "OKX:BTC-USDT-SWAP", "side": "buy", "type": "market", "qty": 2})
    assert order["state"] == "filled"
    state = engine.snapshot()
    assert state["positions"][0]["qty"] == 2
    assert state["positions"][0]["avgPrice"] == 100
    engine.update_quote("OKX:BTC-USDT-SWAP", 110)
    state = engine.snapshot()
    assert state["account"]["pl"] == 20
    assert state["account"]["equity"] == 100_020


def test_limit_order_fills_only_after_crossing(tmp_path):
    engine = PaperTradingEngine(tmp_path / "paper.json", starting_balance=100_000, fee_rate=0, leverage=10)
    engine.update_quote("BINANCE:BTCUSDT", 100)
    order = engine.place_order({"symbol": "BINANCE:BTCUSDT", "side": "buy", "type": "limit", "qty": 1, "price": 95})
    assert order["state"] == "working"
    assert len(engine.snapshot()["positions"]) == 0
    engine.update_quote("BINANCE:BTCUSDT", 94)
    state = engine.snapshot()
    assert state["orders"] == []
    assert state["orderHistory"][-1]["state"] == "filled"
    assert state["positions"][0]["avgPrice"] == 95


def test_close_position_realizes_profit_and_persists(tmp_path):
    path = tmp_path / "paper.json"
    engine = PaperTradingEngine(path, starting_balance=10_000, fee_rate=0, leverage=10)
    engine.update_quote("OKX:ETH-USDT-SWAP", 100)
    engine.place_order({"symbol": "OKX:ETH-USDT-SWAP", "side": "buy", "type": "market", "qty": 3})
    engine.update_quote("OKX:ETH-USDT-SWAP", 120)
    engine.close_position("OKX:ETH-USDT-SWAP", market_price=120)
    state = engine.snapshot()
    assert state["positions"] == []
    assert state["account"]["balance"] == 10_060
    reloaded = PaperTradingEngine(path, starting_balance=10_000, fee_rate=0, leverage=10)
    assert reloaded.snapshot()["account"]["balance"] == 10_060


def test_paper_trading_server_preference_persists(tmp_path):
    old_path = server.RUNTIME_SETTINGS_FILE
    try:
        server.RUNTIME_SETTINGS_FILE = tmp_path / "market_settings.json"
        assert server.set_paper_trading_enabled(True) is True
        payload = json.loads(server.RUNTIME_SETTINGS_FILE.read_text(encoding="utf-8"))
        assert payload["paper_trading_enabled"] is True
        response = asyncio.run(server.api_preferences())
        body = json.loads(response.body)
        assert body["paper_trading_enabled"] is True
    finally:
        server.RUNTIME_SETTINGS_FILE = old_path


def test_paper_trading_routes_and_menu_exist():
    routes = {(tuple(sorted(route.methods or [])), route.path) for route in server.app.routes if hasattr(route, "methods")}
    assert (("POST",), "/api/preferences/paper-trading") in routes
    assert (("GET",), "/api/paper/state") in routes
    assert (("GET",), "/api/paper/quote") in routes
    assert (("POST",), "/api/paper/orders") in routes
    assert (("PATCH",), "/api/paper/orders/{order_id}") in routes
    assert (("DELETE",), "/api/paper/orders/{order_id}") in routes
    assert (("DELETE",), "/api/paper/positions/{position_id}") in routes
    assert 'key: "paper_trading"' in HTML
    assert 'key: "paper_account"' in HTML
    assert '"trading_account_manager"' in HTML
    assert 'broker_factory' in HTML
    assert '/api/preferences/paper-trading?enabled=' in HTML


def test_broker_uses_same_origin_server_api_and_no_real_exchange_order_api():
    assert '"/api/paper/orders"' in BROKER
    assert '127.0.0.1:5002' not in BROKER
    assert 'api.binance.com' not in BROKER
    assert 'okx.com' not in BROKER
    assert 'defaultContextMenuActions' in BROKER


def test_trading_datafeed_exposes_quote_api():
    assert "datafeed.getQuotes = function" in DATAFEED
    assert "datafeed.subscribeQuotes = function" in DATAFEED
    assert "datafeed.unsubscribeQuotes = function" in DATAFEED
    assert 'apiGet("/api/paper/quote"' in DATAFEED
    assert "publishQuote(state.symbol, msg.close)" in DATAFEED


def test_short_position_and_reversal(tmp_path):
    engine = PaperTradingEngine(tmp_path / "paper.json", starting_balance=100_000, fee_rate=0, leverage=10)
    engine.update_quote("BINANCE:ETHUSDT", 100)
    engine.place_order({"symbol": "BINANCE:ETHUSDT", "side": "sell", "type": "market", "qty": 2})
    engine.update_quote("BINANCE:ETHUSDT", 90)
    state = engine.snapshot()
    assert state["positions"][0]["side"] == "sell"
    assert state["account"]["pl"] == 20
    engine.place_order({"symbol": "BINANCE:ETHUSDT", "side": "buy", "type": "market", "qty": 3})
    state = engine.snapshot()
    assert state["positions"][0]["side"] == "buy"
    assert state["positions"][0]["qty"] == 1
    assert state["positions"][0]["avgPrice"] == 90
    assert state["account"]["realizedPl"] == 20


def test_simulated_fee_is_charged_on_fill(tmp_path):
    engine = PaperTradingEngine(tmp_path / "paper.json", starting_balance=10_000, fee_rate=0.001, leverage=10)
    engine.update_quote("OKX:BTC-USDT-SWAP", 100)
    engine.place_order({"symbol": "OKX:BTC-USDT-SWAP", "side": "buy", "type": "market", "qty": 2})
    state = engine.snapshot()
    assert state["account"]["fees"] == 0.2
    assert state["account"]["balance"] == 9999.8


def test_margin_rejects_oversized_market_order(tmp_path):
    engine = PaperTradingEngine(tmp_path / "paper.json", starting_balance=100, fee_rate=0, leverage=2)
    engine.update_quote("OKX:BTC-USDT-SWAP", 100)
    order = engine.place_order({"symbol": "OKX:BTC-USDT-SWAP", "side": "buy", "type": "market", "qty": 3})
    assert order["state"] == "rejected"
    assert engine.snapshot()["positions"] == []
