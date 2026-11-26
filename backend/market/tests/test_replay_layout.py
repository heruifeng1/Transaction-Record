from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
STATIC = Path(__file__).resolve().parents[3] / "frontend" / "chart"
HTML = (STATIC / "market_chart.html").read_text(encoding="utf-8")
REPLAY = (STATIC / "replay.js").read_text(encoding="utf-8")


def test_replay_controls_use_layout_dock_not_chart_overlay():
    assert 'body {\n    display: flex; flex-direction: column;' in HTML
    assert '#chart { width: 100%; flex: 1 1 auto; min-height: 0; position: relative; }' in HTML
    assert 'dock.id = "tv-replay-dock"' in REPLAY
    assert 'document.body.appendChild(dock)' in REPLAY
    assert 'dock.appendChild(bar)' in REPLAY
    assert '.tv-replay-dock{flex:0 0 auto;' in REPLAY
    assert '.tv-replay-bar{position:relative;' in REPLAY
    assert 'bottom:24px' not in REPLAY


def test_replay_hint_also_uses_dock_space():
    assert 'dock.appendChild(hint)' in REPLAY
    assert 'syncDockVisibility()' in REPLAY
    assert 'els.dock.hidden = !visible' in REPLAY


def test_replay_ui_follows_outer_theme_variables():
    assert 'var(--app-panel' in REPLAY
    assert 'var(--app-text' in REPLAY
    assert 'data-app-theme="dark"' in HTML
    assert 'data-app-theme="light"' in HTML


def test_replay_dock_appears_before_history_finishes_loading():
    assert 'showBar();\n      setReplayLoading(true);' in REPLAY
    assert '正在载入回放数据' in REPLAY
    assert 'countback: REPLAY_COUNTBACK[res] || 2200' in REPLAY


def test_mobile_replay_gap_compaction_is_scoped_to_mobile():
    assert 'function compactMobileHeaderGap()' in REPLAY
    assert 'window.innerWidth <= 767' in REPLAY
    assert 'tvReplayGapHidden' in REPLAY
