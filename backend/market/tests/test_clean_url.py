from pathlib import Path

HTML = (Path(__file__).resolve().parents[3] / "frontend" / "chart" / "market_chart.html").read_text(encoding="utf-8")


def test_chart_state_is_not_written_to_url():
    assert 'q.set("symbol"' not in HTML
    assert 'q.set("interval"' not in HTML
    assert 'startupQuery.get("symbol")' not in HTML
    assert 'history.replaceState(null, "", cleanPublicPath)' in HTML
    assert 'var cleanPublicPath = (appBasePath ? appBasePath : "") + "/";' in HTML


def test_clean_url_is_reapplied_after_internal_operations():
    assert 'window.addEventListener("hashchange", enforceCleanPublicUrl)' in HTML
    assert 'window.addEventListener("popstate"' in HTML
    assert 'enforceCleanPublicUrl();' in HTML
