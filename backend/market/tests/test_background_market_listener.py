from __future__ import annotations

import time
from pathlib import Path

from market_watch import BackgroundMarketListener
from paper_trading import PaperTradingEngine
from providers.base import ProviderRef


class FakeStream:
    def __init__(self, bars):
        self.bars = list(bars)
        self.closed = False

    def recv(self):
        if self.bars:
            return self.bars.pop(0)
        time.sleep(0.01)
        return None

    def close(self):
        self.closed = True


class FakeProvider:
    code = "FAKE"

    def __init__(self, stream):
        self.stream = stream
        self.opened = 0

    def open_kline_stream(self, symbol, resolution):
        assert symbol == "BTCUSDT"
        assert resolution == "1"
        self.opened += 1
        return self.stream


class FakeManager:
    def __init__(self, provider):
        self.provider = provider

    def resolve(self, canonical):
        if canonical != "FAKE:BTCUSDT":
            return None
        return self.provider, ProviderRef("FAKE", "BTCUSDT")


def test_active_symbols_include_positions_and_working_orders(tmp_path: Path):
    engine = PaperTradingEngine(tmp_path / "paper.json")
    engine.update_quote("FAKE:BTCUSDT", 100)
    filled = engine.place_order({"symbol": "FAKE:BTCUSDT", "side": "buy", "type": "market", "qty": 1})
    assert filled["state"] == "filled"
    working = engine.place_order({"symbol": "FAKE:ETHUSDT", "side": "buy", "type": "limit", "qty": 1, "price": 10})
    assert working["state"] == "working"
    assert engine.active_symbols() == {"FAKE:BTCUSDT", "FAKE:ETHUSDT"}


def test_background_listener_matches_order_without_browser(tmp_path: Path):
    engine = PaperTradingEngine(tmp_path / "paper.json")
    order = engine.place_order({"symbol": "FAKE:BTCUSDT", "side": "buy", "type": "limit", "qty": 1, "price": 99})
    assert order["state"] == "working"

    stream = FakeStream([
        {"time": int(time.time() * 1000), "open": 101, "high": 102, "low": 98, "close": 100, "volume": 1}
    ])
    provider = FakeProvider(stream)
    manager = FakeManager(provider)
    listener = BackgroundMarketListener(
        manager,
        engine.active_symbols,
        engine.update_market_bar,
        reconcile_interval=0.02,
        reconnect_max_seconds=0.05,
    )
    listener.start()
    try:
        deadline = time.time() + 1.5
        while time.time() < deadline:
            snap = engine.snapshot()
            if any(row["id"] == order["id"] and row["state"] == "filled" for row in snap["orderHistory"]):
                break
            time.sleep(0.02)
        snap = engine.snapshot()
        assert any(row["id"] == order["id"] and row["state"] == "filled" for row in snap["orderHistory"])
        assert provider.opened >= 1
        assert snap["positions"][0]["symbol"] == "FAKE:BTCUSDT"
    finally:
        listener.stop(timeout=1)
