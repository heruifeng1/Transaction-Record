from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
STATIC = Path(__file__).resolve().parents[3] / "frontend" / "chart"
HTML = (STATIC / "market_chart.html").read_text(encoding="utf-8")


def test_native_toolbar_api_is_used():
    assert "widget.headerReady()" in HTML
    assert 'widget.createButton({ align: "left", useTradingViewStyle: false })' in HTML
    assert "widget.createDropdown({" in HTML
    assert 'align: "right"' in HTML


def test_mobile_button_targets_native_symbol_search_position():
    assert 'getElementById("header-toolbar-symbol-search")' in HTML
    assert 'group.style.order = "-1000"' in HTML
    assert 'id = "tv-native-main-menu-button"' in HTML


def test_mobile_drawer_lives_inside_chart_iframe_document():
    assert 'drawerDoc = doc' in HTML
    assert 'doc.body.appendChild(drawer)' in HTML
    assert 'drawer.id = "tv-native-main-menu-drawer"' in HTML


def test_menu_actions_use_public_chart_api():
    for action in ("symbolSearch", "insertIndicator", "chartProperties"):
        assert f'executeActionById("{action}")' in HTML
    assert 'widget.resetCache()' in HTML
    assert 'chart.resetData()' in HTML


def test_mobile_drawer_width_and_close_control():
    assert 'width:68vw;' in HTML
    assert 'tvnm-close' not in HTML
    assert 'aria-label="关闭菜单"' not in HTML
    assert 'mobileButton.addEventListener("click", toggleDrawer);' in HTML
    assert 'drawer.querySelector(".tvnm-backdrop").addEventListener("click", closeDrawer);' in HTML


def test_native_right_toolbar_feature_stays_available_and_visibility_is_runtime_controlled():
    assert '"right_toolbar",' in HTML
    assert '"keep_object_tree_widget_in_right_toolbar"' in HTML
    assert 'enabledFeatures.push("hide_right_toolbar")' in HTML
    assert 'datawindow: true' in HTML
    assert 'wb.changeWidgetBarVisibility(desktop && serverRightToolbarVisible)' in HTML
    assert 'wb.hidePage("object_tree")' not in HTML


def test_data_source_switch_is_live_without_page_reload():
    assert "location.reload()" not in HTML
    assert 'window.tvWidget.resetCache()' in HTML
    assert 'chart.setSymbol(targetSymbol)' in HTML
    assert 'window.__marketDatafeed.setServerDataSource' in HTML
    assert 'window.__tvRefreshNativeMenu' in HTML


def test_desktop_menu_uses_native_widgetbar_api_for_right_toolbar_and_object_tree():
    assert 'wb.changeWidgetBarVisibility(!!visible)' in HTML
    assert 'wb.showPage("object_tree")' in HTML
    assert 'key: "object_tree", icon: "☷", title: "对象树"' in HTML
    assert 'key: "right_toolbar"' in HTML
    assert 'title: "右侧工具栏" + (rightToolbarVisible ? "  ✓" : "")' in HTML


def test_widgetbar_menu_items_are_desktop_only():
    assert 'if (window.innerWidth > MOBILE_MAX_WIDTH)' in HTML
    assert '手机端仍由 right_toolbar featureset 保持隐藏' in HTML


def test_native_theme_toggle_is_in_menu_and_uses_public_widget_api():
    assert 'key: "theme"' in HTML
    assert 'title: "深色模式" + (serverTheme === "dark" ? "  ✓" : "")' in HTML
    assert 'widget.changeTheme(nextTheme)' in HTML
    assert 'widget.subscribe("chart_theme_changed"' in HTML
    assert 'theme: serverTheme' in HTML


def test_mobile_menu_has_visual_sections_and_item_icons():
    assert 'className = "tvnm-section"' in HTML
    assert 'class="tvnm-icon"' in HTML
    assert 'section: "行情"' in HTML
    assert 'section: "图表"' in HTML
    assert 'section: "外观"' in HTML
    assert 'section: "工具"' in HTML
