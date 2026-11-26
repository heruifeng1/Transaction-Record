from pathlib import Path

import market_data_server as server

ROOT = Path(__file__).resolve().parents[1]
STATIC = Path(__file__).resolve().parents[3] / "frontend" / "chart"
HTML = (STATIC / "market_chart.html").read_text(encoding="utf-8")
ALERT_JS = (STATIC / "price_alerts.js").read_text(encoding="utf-8")
PAPER_JS = (STATIC / "paper_broker.js").read_text(encoding="utf-8")


def test_alert_routes_are_exposed():
    routes = {(tuple(sorted(route.methods or [])), route.path) for route in server.app.routes if hasattr(route, "methods")}
    assert (("GET",), "/api/alerts") in routes
    assert (("POST",), "/api/alerts") in routes
    assert (("PATCH",), "/api/alerts/{alert_id}") in routes
    assert (("DELETE",), "/api/alerts/{alert_id}") in routes
    assert (("GET",), "/api/alerts/events") in routes
    assert (("POST",), "/api/alerts/events/ack") in routes


def test_background_market_combines_paper_and_alert_symbols(tmp_path):
    old_alert_engine = server.ALERT_ENGINE
    old_paper_file = server.PAPER_ENGINE.state_file
    try:
        from price_alerts import PriceAlertEngine
        server.ALERT_ENGINE = PriceAlertEngine(tmp_path / "alerts.json")
        server.ALERT_ENGINE.create_alert(symbol="OKX:BTC-USDT-SWAP", price=100, current_price=90)
        assert "OKX:BTC-USDT-SWAP" in server._background_market_symbols()
    finally:
        server.ALERT_ENGINE = old_alert_engine
        server.PAPER_ENGINE.state_file = old_paper_file


def test_frontend_uses_official_context_menu_plus_click_and_native_dialogs():
    assert 'context_menu: priceAlertController ? priceAlertController.contextMenu : undefined' in HTML
    assert '"chart_crosshair_menu"' in HTML
    assert 'widget.subscribe("onPlusClick"' in ALERT_JS
    assert 'params.menuName !== "CrosshairMenuView"' in ALERT_JS
    assert 'shape: "horizontal_line"' in ALERT_JS
    assert 'showConfirmDialog' in ALERT_JS
    assert 'showPropertiesDialog' in ALERT_JS
    assert 'window.alert(' not in ALERT_JS
    assert 'window.confirm(' not in ALERT_JS
    assert 'window.prompt(' not in ALERT_JS


def test_alert_line_drag_and_server_persistence_are_wired():
    assert 'type === "points_changed"' in ALERT_JS
    assert 'method: "PATCH"' in ALERT_JS
    assert '"/api/alerts/"' in ALERT_JS
    assert 'disableSave: true' in ALERT_JS


def test_native_trigger_notifications_use_broker_host_when_available():
    assert 'showNotification' in PAPER_JS
    assert 'global.__paperBroker.notify' in ALERT_JS


def test_alert_menu_entries_exist():
    assert 'key: "alert_add"' in HTML
    assert 'key: "alert_manage"' in HTML
