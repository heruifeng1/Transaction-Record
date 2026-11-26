from pathlib import Path

from price_alerts import PriceAlertEngine


def bar(price: float, ts: int) -> dict:
    return {"time": ts, "open": price, "high": price, "low": price, "close": price, "volume": 1}


def test_cross_once_alert_triggers_and_disables(tmp_path: Path):
    engine = PriceAlertEngine(tmp_path / "alerts.json")
    row = engine.create_alert(
        symbol="OKX:BTC-USDT-SWAP",
        price=100,
        condition="cross",
        frequency="once",
        current_price=95,
    )
    assert row["enabled"] is True
    assert engine.active_symbols() == {"OKX:BTC-USDT-SWAP"}

    assert engine.update_market_bar(row["symbol"], bar(99, 1000)) == []
    events = engine.update_market_bar(row["symbol"], bar(101, 2000))
    assert len(events) == 1
    assert events[0]["alertId"] == row["id"]
    assert events[0]["marketPrice"] == 101
    assert engine.get_alert(row["id"]) is None
    assert engine.active_symbols() == set()


def test_repeat_alert_rearms_after_price_recrosses(tmp_path: Path):
    engine = PriceAlertEngine(tmp_path / "alerts.json")
    row = engine.create_alert(
        symbol="BINANCE:BTCUSDT",
        price=100,
        condition="cross",
        frequency="repeat",
        current_price=95,
    )
    assert len(engine.update_market_bar(row["symbol"], bar(101, 1000))) == 1
    assert len(engine.update_market_bar(row["symbol"], bar(102, 1100))) == 0
    assert len(engine.update_market_bar(row["symbol"], bar(99, 1200))) == 1
    saved = engine.get_alert(row["id"])
    assert saved["enabled"] is True
    assert saved["triggerCount"] == 2


def test_above_and_below_conditions_trigger_on_entry(tmp_path: Path):
    engine = PriceAlertEngine(tmp_path / "alerts.json")
    above = engine.create_alert(symbol="OKX:BTC-USDT-SWAP", price=100, condition="above", current_price=98)
    below = engine.create_alert(symbol="OKX:ETH-USDT-SWAP", price=50, condition="below", current_price=52)

    assert len(engine.update_market_bar(above["symbol"], bar(100, 1000))) == 1
    assert len(engine.update_market_bar(below["symbol"], bar(50, 1000))) == 1


def test_price_edit_resets_baseline_and_persists(tmp_path: Path):
    path = tmp_path / "alerts.json"
    engine = PriceAlertEngine(path)
    row = engine.create_alert(symbol="BINANCE:ETHUSDT", price=3000, current_price=2900)
    updated = engine.update_alert(row["id"], {"price": 3100, "frequency": "repeat"}, current_price=2950)
    assert updated["price"] == 3100
    assert updated["lastPrice"] == 2950

    reloaded = PriceAlertEngine(path)
    saved = reloaded.get_alert(row["id"])
    assert saved["price"] == 3100
    assert saved["frequency"] == "repeat"


def test_trigger_events_can_be_acknowledged(tmp_path: Path):
    engine = PriceAlertEngine(tmp_path / "alerts.json")
    row = engine.create_alert(symbol="BINANCE:SOLUSDT", price=200, current_price=190)
    engine.update_market_bar(row["symbol"], bar(201, 1234))
    unread = engine.list_events(unread_only=True)
    assert len(unread) == 1
    assert engine.acknowledge_events([unread[0]["id"]]) == 1
    assert engine.list_events(unread_only=True) == []


def test_background_listener_triggers_alert_without_browser(tmp_path: Path):
    import time
    from market_watch import BackgroundMarketListener
    from providers.base import ProviderRef

    engine = PriceAlertEngine(tmp_path / "alerts.json")
    row = engine.create_alert(symbol="FAKE:BTCUSDT", price=100, current_price=95)

    class Stream:
        def __init__(self):
            self.sent = False
        def recv(self):
            if not self.sent:
                self.sent = True
                return bar(101, int(time.time() * 1000))
            time.sleep(0.01)
            return None
        def close(self):
            pass

    class Provider:
        code = "FAKE"
        def open_kline_stream(self, symbol, resolution):
            assert symbol == "BTCUSDT"
            assert resolution == "1"
            return Stream()

    class Manager:
        provider = Provider()
        def resolve(self, canonical):
            if canonical == "FAKE:BTCUSDT":
                return self.provider, ProviderRef("FAKE", "BTCUSDT")
            return None

    listener = BackgroundMarketListener(
        Manager(),
        engine.active_symbols,
        engine.update_market_bar,
        enabled=lambda: bool(engine.active_symbols()),
        reconcile_interval=0.02,
        reconnect_max_seconds=0.05,
    )
    listener.start()
    try:
        deadline = time.time() + 1.0
        while time.time() < deadline and not engine.list_events(unread_only=True):
            time.sleep(0.02)
        events = engine.list_events(unread_only=True)
        assert len(events) == 1
        assert events[0]["alertId"] == row["id"]
    finally:
        listener.stop(timeout=1)
