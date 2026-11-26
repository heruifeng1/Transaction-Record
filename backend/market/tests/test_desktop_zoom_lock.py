from pathlib import Path

HTML = (Path(__file__).resolve().parents[3] / "frontend" / "chart" / "market_chart.html").read_text(encoding="utf-8")


def test_desktop_page_zoom_shortcuts_are_blocked():
    assert 'var DESKTOP_LAYOUT_MIN_WIDTH = 768;' in HTML
    assert 'document.addEventListener("keydown", blockDesktopPageZoomKey, true);' in HTML
    assert 'document.addEventListener("wheel", blockOuterDesktopZoomWheel, { capture: true, passive: false });' in HTML
    for key in ('key === "+"', 'key === "="', 'key === "-"', 'key === "_"', 'key === "0"'):
        assert key in HTML


def test_chart_wheel_zoom_is_not_blocked():
    # iframe 内仅安装键盘缩放锁，不绑定 wheel；图表原生滚轮/轴缩放继续工作。
    assert 'installKeyboardZoomLockInDocument(frame.contentDocument)' in HTML
    assert 'frame.contentDocument.addEventListener("wheel"' not in HTML
    assert 'doc.addEventListener("wheel", blockOuterDesktopZoomWheel' not in HTML


def test_mobile_layout_is_not_locked():
    assert 'return window.innerWidth >= DESKTOP_LAYOUT_MIN_WIDTH;' in HTML
    assert 'if (!isDesktopLayout()' in HTML
