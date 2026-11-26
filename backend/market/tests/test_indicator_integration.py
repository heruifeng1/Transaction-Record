from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
STATIC = Path(__file__).resolve().parents[3] / "frontend" / "chart"
HTML = (STATIC / "market_chart.html").read_text(encoding="utf-8")
PINE_EDITOR = (STATIC / "pine_editor.js").read_text(encoding="utf-8")
PINE_RUNTIME = (STATIC / "pine_runtime.js").read_text(encoding="utf-8")


def test_pine_uses_official_custom_indicator_registration_and_create_study():
    assert 'isCustomIndicator: true' in PINE_RUNTIME
    assert 'custom_indicators_getter' in HTML
    assert 'chart2.createStudy(pending.compiled.title, false, false)' in HTML
    assert 'insertStudyWithoutCheck' not in HTML


def test_pine_add_rebuilds_widget_without_page_reload():
    assert 'global.__chartApp.rebuild(pending)' in PINE_EDITOR
    assert 'location.search =' not in PINE_EDITOR
    assert 'location.reload()' not in PINE_EDITOR


def test_new_study_panes_are_repaired_if_collapsed_or_too_small():
    assert 'function repairStudyPane(chart, studyId)' in HTML
    assert 'pane.isCollapsed()' in HTML
    assert 'pane.restore()' in HTML
    assert 'pane.setHeight(140)' in HTML
    assert 'installStudyVisibilityWatcher(c, function (study)' in HTML


def test_builtin_study_persistence_uses_official_study_api_inputs():
    assert 'chart.getStudyById(st.id)' in HTML
    assert 'api.getInputValues()' in HTML
    assert 'chart.createStudy(it.name, false, false, it.inputs || {})' in HTML


def test_indicator_history_is_not_restricted_to_visible_range_on_reset():
    assert 'request_only_visible_range_on_reset' not in HTML


def test_pine_metainfo_and_lifecycle_match_official_custom_study_shape():
    assert 'linkedToSeries: !!this._overlay' in PINE_RUNTIME
    assert 'this.init = function (ctx, inputs)' in PINE_RUNTIME


def test_pine_ta_requests_additional_history_depth():
    assert 'function needDepth(value, extra)' in PINE_RUNTIME
    assert 'ctx.setMinimumAdditionalDepth(n)' in PINE_RUNTIME
    assert 'needDepth(a[1]); return ctx.ta.sma' in PINE_RUNTIME
