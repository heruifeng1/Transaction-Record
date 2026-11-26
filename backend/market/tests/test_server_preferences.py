from __future__ import annotations

import asyncio
import json
from pathlib import Path

import market_data_server as server


HTML = (Path(__file__).resolve().parents[3] / "frontend" / "chart" / "market_chart.html").read_text(encoding="utf-8")
PINE = (Path(__file__).resolve().parents[3] / "frontend" / "chart" / "pine_editor.js").read_text(encoding="utf-8")


def test_custom_outer_toolbar_removed():
    assert 'class="topbar"' not in HTML
    assert 'id="provider-select"' not in HTML
    assert 'id="symbol-input"' not in HTML
    assert 'id="load-symbol"' not in HTML
    assert 'id="interval-group"' not in HTML


def test_data_source_selection_is_in_native_menu_and_server_backed():
    assert 'key: "source:" + value' in HTML
    assert '"/api/preferences?data_source="' in HTML
    assert '"/api/preferences/data-source?source="' in HTML
    assert 'saveServerDataSource(source)' in HTML
    assert 'localStorage.setItem("tv_provider' not in HTML


def test_pine_floating_toggle_is_disabled_by_chart_app():
    assert 'showToggle: false' in HTML
    assert 'state.showToggle = opts.showToggle !== false' in PINE


def test_server_preference_persists_to_file(tmp_path):
    old_path = server.RUNTIME_SETTINGS_FILE
    old_default = server.PROVIDER_MANAGER.default_provider
    try:
        server.RUNTIME_SETTINGS_FILE = tmp_path / "market_settings.json"
        assert server.set_selected_data_source("BINANCE") == "BINANCE"
        payload = json.loads(server.RUNTIME_SETTINGS_FILE.read_text(encoding="utf-8"))
        assert payload["data_source"] == "BINANCE"
        assert server.get_selected_data_source() == "BINANCE"
        assert server.PROVIDER_MANAGER.default_provider == "BINANCE"
    finally:
        server.RUNTIME_SETTINGS_FILE = old_path
        server.PROVIDER_MANAGER.default_provider = old_default


def test_api_config_exposes_only_server_selected_exchange(tmp_path):
    old_path = server.RUNTIME_SETTINGS_FILE
    old_default = server.PROVIDER_MANAGER.default_provider
    try:
        server.RUNTIME_SETTINGS_FILE = tmp_path / "market_settings.json"
        server.set_selected_data_source("OKX")
        response = asyncio.run(server.api_config())
        payload = json.loads(response.body)
        assert payload["selected_data_source"] == "OKX"
        assert [row["value"] for row in payload["exchanges"]] == ["OKX"]
        assert {row["value"] for row in payload["data_source_choices"]} == {"OKX", "BINANCE"}
    finally:
        server.RUNTIME_SETTINGS_FILE = old_path
        server.PROVIDER_MANAGER.default_provider = old_default


def test_source_switch_uses_server_post_aliases_and_no_browser_alert():
    assert '"/api/preferences?data_source="' in HTML
    assert '"/api/preferences?data_source="' in HTML
    assert '"/api/preferences/data-source?source="' in HTML
    assert '"/api/config?data_source="' in HTML
    assert 'showNoticeDialog' in HTML
    assert 'window.alert(' not in HTML


def test_server_exposes_source_switch_compatibility_routes():
    routes = {(tuple(sorted(route.methods or [])), route.path) for route in server.app.routes if hasattr(route, "methods")}
    assert (("POST",), "/api/preferences") in routes
    assert (("POST",), "/api/preferences/data-source") in routes
    assert (("POST",), "/api/config") in routes


def test_primary_source_switch_handler_updates_server_file(tmp_path):
    old_path = server.RUNTIME_SETTINGS_FILE
    old_default = server.PROVIDER_MANAGER.default_provider
    try:
        server.RUNTIME_SETTINGS_FILE = tmp_path / "market_settings.json"
        response = asyncio.run(server.api_preferences_set("BINANCE"))
        payload = json.loads(response.body)
        assert payload == {"s": "ok", "data_source": "BINANCE"}
        assert server.get_selected_data_source() == "BINANCE"
    finally:
        server.RUNTIME_SETTINGS_FILE = old_path
        server.PROVIDER_MANAGER.default_provider = old_default


def test_chart_state_is_server_backed_and_url_free(tmp_path):
    old_path = server.RUNTIME_SETTINGS_FILE
    old_default = server.PROVIDER_MANAGER.default_provider
    try:
        server.RUNTIME_SETTINGS_FILE = tmp_path / "market_settings.json"
        server.set_selected_data_source("OKX")
        state = server.set_chart_preferences("OKX:ETH-USDT-SWAP", "240", False)
        assert state == {"symbol": "OKX:ETH-USDT-SWAP", "interval": "240", "extended": False}
        response = asyncio.run(server.api_preferences())
        payload = json.loads(response.body)
        assert payload["symbol"] == "OKX:ETH-USDT-SWAP"
        assert payload["interval"] == "240"
        assert payload["extended"] is False
        assert '"/api/preferences/chart?"' in HTML
        assert "location.reload()" not in HTML
        assert "history.pushState" not in HTML
        assert "location.search" in HTML  # only inspected by clean-URL guard
        assert 'history.replaceState(null, "", cleanPublicPath)' in HTML
    finally:
        server.RUNTIME_SETTINGS_FILE = old_path
        server.PROVIDER_MANAGER.default_provider = old_default


def test_chart_preference_route_exists():
    routes = {(tuple(sorted(route.methods or [])), route.path) for route in server.app.routes if hasattr(route, "methods")}
    assert (("POST",), "/api/preferences/chart") in routes


def test_theme_preference_persists_to_server_file(tmp_path):
    old_path = server.RUNTIME_SETTINGS_FILE
    try:
        server.RUNTIME_SETTINGS_FILE = tmp_path / "market_settings.json"
        assert server.set_selected_theme("light") == "light"
        payload = json.loads(server.RUNTIME_SETTINGS_FILE.read_text(encoding="utf-8"))
        assert payload["theme"] == "light"
        assert server.get_selected_theme() == "light"
        response = asyncio.run(server.api_preferences())
        body = json.loads(response.body)
        assert body["theme"] == "light"
    finally:
        server.RUNTIME_SETTINGS_FILE = old_path


def test_theme_preference_route_exists():
    routes = {(tuple(sorted(route.methods or [])), route.path) for route in server.app.routes if hasattr(route, "methods")}
    assert (("POST",), "/api/preferences/theme") in routes


def test_theme_change_is_server_backed_in_frontend():
    assert '"/api/preferences/theme?theme="' in HTML
    assert 'saveServerTheme(nextTheme)' in HTML
    assert 'localStorage.setItem("tv_theme' not in HTML


def test_right_toolbar_preference_persists_and_is_exposed(tmp_path):
    old_path = server.RUNTIME_SETTINGS_FILE
    try:
        server.RUNTIME_SETTINGS_FILE = tmp_path / "market_settings.json"
        assert server.set_right_toolbar_visible(False) is False
        payload = json.loads(server.RUNTIME_SETTINGS_FILE.read_text(encoding="utf-8"))
        assert payload["right_toolbar_visible"] is False
        response = asyncio.run(server.api_preferences())
        body = json.loads(response.body)
        assert body["right_toolbar_visible"] is False
        assert '"/api/preferences/right-toolbar?visible="' in HTML
    finally:
        server.RUNTIME_SETTINGS_FILE = old_path


def test_right_toolbar_preference_route_exists():
    routes = {(tuple(sorted(route.methods or [])), route.path) for route in server.app.routes if hasattr(route, "methods")}
    assert (("POST",), "/api/preferences/right-toolbar") in routes


def test_cache_policy_is_defined_for_library_and_project_assets():
    source = Path(server.__file__).read_text(encoding="utf-8")
    assert 'max-age=31536000, immutable' in source
    assert 'max-age=604800, immutable' in source
    assert 'no-cache, max-age=0, must-revalidate' in source
