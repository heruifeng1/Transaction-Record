from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
STATIC = Path(__file__).resolve().parents[3] / "frontend" / "chart"
HTML = (STATIC / "market_chart.html").read_text(encoding="utf-8")
REPLAY = (STATIC / "replay.js").read_text(encoding="utf-8")
BROKER = (STATIC / "paper_broker.js").read_text(encoding="utf-8")
DATAFEED = (STATIC / "market_datafeed.js").read_text(encoding="utf-8")
SERVER = (ROOT / "market_data_server.py").read_text(encoding="utf-8")


def test_replay_disables_live_paper_trading_without_changing_server_preference():
    assert "setReplayActive(active)" in BROKER
    assert "this._effectiveEnabled()" in BROKER
    assert "K线回放期间已暂停实时模拟交易" in BROKER
    assert "window.__paperBroker.setReplayActive(!!active)" in HTML
    assert "历史回放期间已暂停实时模拟交易" in HTML
    assert "onStateChange" in REPLAY


def test_replay_history_window_keeps_indicator_lookback_and_includes_cursor_bar():
    assert "var replayExclusiveTo = replayEndSec + 1" in DATAFEED
    assert "var originalFrom = Number(from || 0)" in DATAFEED
    assert "var maxReplaySpan = Math.max(floor" in DATAFEED
    assert "from = Math.max(0, to - requestedSpan)" in DATAFEED
    assert "if (from >= to)" in DATAFEED


def test_replay_data_reload_repairs_study_panes_after_main_series_ready():
    assert "function refreshStudiesAfterDataReload(chart)" in HTML
    assert "onDataReloaded" in REPLAY
    assert "refreshStudiesAfterDataReload(widget.chart())" in HTML
    assert 'notifyDataReloaded("enter")' in REPLAY
    assert 'notifyDataReloaded("seek")' in REPLAY
    assert 'notifyDataReloaded("exit")' in REPLAY


def test_frontend_backend_build_handshake_exists():
    assert 'var CLIENT_BUILD = "20260920.7"' in HTML
    assert 'var EXPECTED_BACKEND_BUILD = "20260920.7"' in HTML
    assert 'window.__backendBuildMismatch' in HTML
    assert '后端版本未同步' in HTML
    assert 'APP_BUILD = "20260920.7"' in SERVER
    assert '"app_build": APP_BUILD' in SERVER


def test_new_builtin_study_in_replay_forces_replay_anchored_reload():
    assert "function reloadReplayDataForNewStudy(chart, studyId)" in HTML
    assert "window.__replayActive && study && study.id" in HTML
    assert "window.tvWidget.resetCache()" in HTML
    assert "chart.resetData()" in HTML


def test_pine_study_rebuild_preserves_replay_snapshot():
    replay = (STATIC / "replay.js").read_text(encoding="utf-8")
    pine = (STATIC / "pine_editor.js").read_text(encoding="utf-8")
    assert "snapshot: captureSnapshot" in replay
    assert "restoreSnapshot" in replay
    assert "window.__replayRebuildSnapshot = window.tvReplay.snapshot()" in HTML
    assert "restoreReplayAfterRebuild" in HTML
    assert 'state.replay.exit(true)' not in pine
