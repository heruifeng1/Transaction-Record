from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
STATIC = Path(__file__).resolve().parents[3] / "frontend" / "chart"
HTML = (STATIC / "market_chart.html").read_text(encoding="utf-8")
PINE = (STATIC / "pine_editor.js").read_text(encoding="utf-8")
REPLAY = (STATIC / "replay.js").read_text(encoding="utf-8")


def test_saved_pine_indicators_are_pre_registered_at_widget_startup():
    assert "function libraryStudies(PineJS)" in PINE
    assert 'pineFetch("/api/pine/library")' in PINE
    assert "PineRuntime.compile(" not in PINE
    assert "global.__pineRegisteredSignatures = signatures" in PINE
    assert "PineEditor.libraryStudies || PineEditor.pendingStudies" in HTML


def test_registered_pine_adds_without_widget_rebuild():
    assert "function addPineStudyWithoutRefresh(pending)" in HTML
    assert "PineEditor.isRegistered(pending.compiled)" in HTML
    assert "chart.createStudy(pending.compiled.title, false, false)" in HTML
    assert "addPineStudy: addPineStudyWithoutRefresh" in HTML
    assert "global.__chartApp.addPineStudy(pending)" in PINE


def test_replay_rebuild_fallback_is_silent_and_cleans_old_dock():
    assert "function suspendForRebuild()" in REPLAY
    assert "destroyed = true" in REPLAY
    assert "[els.dock, els.resumeMask, els.toast]" in REPLAY
    assert "suspendForRebuild: suspendForRebuild" in REPLAY
    assert "window.tvReplay.suspendForRebuild()" in HTML
    assert "notifyState(false)" not in REPLAY[REPLAY.index("function suspendForRebuild()"):REPLAY.index("// ---------------- 对外接口 ----------------", REPLAY.index("function suspendForRebuild()"))]


def test_pine_replay_assets_have_new_cache_versions():
    assert 'replay.js?v=22' in HTML
    assert 'pine_editor.js?v=14' in HTML
    assert 'var CLIENT_BUILD = "20260920.7"' in HTML


def test_fallback_rebuild_is_visually_frozen_until_replay_restored():
    assert "function beginPineRebuildCover()" in HTML
    assert "widget.takeClientScreenshot()" in HTML
    assert 'cover.id = "pine-rebuild-cover"' in HTML
    assert "setTimeout(finishPineRebuildCover, 420)" in HTML
