from __future__ import annotations

import asyncio
import json
from pathlib import Path

import market_data_server as server
from pine_service import PineCompilerService, PineScriptStore

ROOT = Path(__file__).resolve().parents[1]
STATIC = Path(__file__).resolve().parents[3] / "frontend" / "chart"
PINE_JS = (STATIC / "pine_editor.js").read_text(encoding="utf-8")
HTML = (STATIC / "market_chart.html").read_text(encoding="utf-8")


def test_pine_store_seeds_and_persists_server_state(tmp_path):
    path = tmp_path / "pine_scripts.json"
    store = PineScriptStore(path)
    state = store.snapshot()
    assert len(state["scripts"]) >= 4
    assert state["current_id"] == "seed1"
    scripts = state["scripts"]
    scripts.append({"id": "custom1", "name": "Server MA", "code": '//@version=5\nindicator("Server MA")\nplot(close)', "createdAt": 1, "updatedAt": 2})
    state = store.replace_scripts(scripts, "custom1")
    store.set_last_study("custom1", "Server MA")
    reloaded = PineScriptStore(path).snapshot()
    assert reloaded["current_id"] == "custom1"
    assert reloaded["last_study_id"] == "custom1"
    assert any(x["id"] == "custom1" for x in reloaded["scripts"])


def test_server_compiler_returns_serializable_ast_without_source():
    compiler = PineCompilerService(ROOT / "pine_compiler_cli.js")
    assert compiler.available()
    result = compiler.compile_one('//@version=5\nindicator("Server", overlay=true)\nplot(close)')
    assert result["ok"] is True
    assert result["title"] == "Server"
    assert result["ast"]["type"] == "Program"
    assert result["signature"]
    assert "src" not in result
    json.dumps(result, ensure_ascii=False)


def test_server_compiler_reports_pine_errors():
    compiler = PineCompilerService(ROOT / "pine_compiler_cli.js")
    result = compiler.compile_one('//@version=5\nindicator("broken"\nplot(close)')
    assert result["ok"] is False
    assert result["error"]["line"] >= 1


def test_pine_server_routes_exist():
    routes = {(tuple(sorted(route.methods or [])), route.path) for route in server.app.routes if hasattr(route, "methods")}
    assert (("GET",), "/api/pine/scripts") in routes
    assert (("PUT",), "/api/pine/scripts") in routes
    assert (("POST",), "/api/pine/state") in routes
    assert (("POST",), "/api/pine/compile") in routes
    assert (("GET",), "/api/pine/library") in routes
    assert (("GET",), "/api/pine/bootstrap") in routes


def test_compile_endpoint_uses_server_compiler():
    response = asyncio.run(server.api_pine_compile({"code": '//@version=5\nindicator("API")\nplot(close)'}))
    body = json.loads(response.body)
    assert body["s"] == "ok"
    assert body["compiled"]["ok"] is True
    assert body["compiled"]["title"] == "API"


def test_browser_editor_uses_server_storage_and_compile_only():
    assert 'pineFetch("/api/pine/scripts")' in PINE_JS
    assert 'pineFetch("/api/pine/compile"' in PINE_JS
    assert 'pineFetch("/api/pine/library")' in PINE_JS
    assert "PineRuntime.compile(" not in PINE_JS
    assert "localStorage.setItem" not in PINE_JS
    assert "migrateLegacyBrowserScripts" in PINE_JS
    assert "服务器编译" in PINE_JS


def test_chart_bootstraps_last_pine_study_from_server():
    assert 'fetch(apiBase + "/api/pine/bootstrap"' in HTML
    assert 'window.__pineLastStudyTitle' in HTML
    assert 'tv_pine_last_study_v1' not in HTML
    assert 'pine_editor.js?v=14' in HTML


def test_browser_runtime_does_not_expose_compile_api():
    import subprocess
    code = (
        'global.window={};'
        'require("../../frontend/chart/pine_runtime.js");'
        'process.stdout.write(JSON.stringify({'
        'compile:typeof window.PineRuntime.compile,'
        'build:typeof window.PineRuntime.buildStudyObject'
        '}));'
    )
    proc = subprocess.run(["node", "-e", code], cwd=ROOT, capture_output=True, text=True, check=True)
    payload = json.loads(proc.stdout)
    assert payload["compile"] == "undefined"
    assert payload["build"] == "function"
