from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
STATIC = Path(__file__).resolve().parents[3] / "frontend" / "chart"
ALERTS = (STATIC / "price_alerts.js").read_text(encoding="utf-8")
DATAFEED = (STATIC / "market_datafeed.js").read_text(encoding="utf-8")
HTML = (STATIC / "market_chart.html").read_text(encoding="utf-8")


def test_alert_sync_is_background_aware_and_silent_on_transient_fetch_errors():
    assert 'document.visibilityState === "hidden"' in ALERTS
    assert 'navigator.onLine === false' in ALERTS
    assert 'isTransientFetchError' in ALERTS
    assert 'jsonGetWithRetry' in ALERTS
    assert 'syncAlerts({ showError: false, attempts: 3 })' in ALERTS
    assert 'visibilitychange' in ALERTS
    assert 'pageshow' in ALERTS


def test_datafeed_reconnects_websockets_after_foreground_resume():
    assert 'resumeRealtimeConnections' in DATAFEED
    assert 'state.needsCacheReset = true' in DATAFEED
    assert 'manualReconnect' in DATAFEED
    assert 'visibilitychange' in DATAFEED
    assert 'pageshow' in DATAFEED
    assert 'datafeed.destroy = function' in DATAFEED


def test_widget_rebuild_destroys_old_datafeed_lifecycle_handlers():
    assert 'window.__marketDatafeed.destroy()' in HTML
    assert 'market_datafeed.js?v=24' in HTML
    assert 'price_alerts.js?v=2' in HTML
