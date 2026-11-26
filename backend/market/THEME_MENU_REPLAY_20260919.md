# 主题 / 菜单 / 回放布局优化（2026-09-19）

## 1. 原生主题切换

- 主菜单新增“深色模式”开关。
- 使用 TradingView 官方 `widget.changeTheme("dark" | "light")` 实时切换，不重建 Widget、不刷新页面。
- 主题保存到服务器 `runtime/market_settings.json`，刷新或换设备后继续使用服务器主题。
- 自定义回放 Dock 跟随 TradingView 深/浅主题切换。

## 2. 主菜单视觉整理

- 桌面端继续使用 TradingView 官方 `createDropdown()`，保持原生弹出菜单行为。
- 菜单项增加简洁状态符号并重新整理顺序。
- 手机抽屉按“行情 / 图表 / 外观 / 工具”分组，增加图标块、层级和间距；仍保持 68% 宽度、无 X 按钮。

## 3. 回放控件不再遮挡图表

- Advanced Charts v31.1.0 的公开 API/类型定义没有 Bar Replay 控制 API。
- 本地 v31.1.0 库内部 `switchToReplay` 仍是 `Not implemented` / 空实现，因此不能可靠启用 TradingView 网站上的原生 Bar Replay 控件。
- 保留现有自定义回放数据逻辑，但把控制条从“图表上的绝对定位悬浮层”改成“页面底部独立 Dock”。
- Dock 进入文档布局后会自动缩小图表高度，所以不会盖住 K 线、价格轴或时间轴。
- 起点选择提示也移到 Dock，不再覆盖主图。
- 手机端控件可自动换行，桌面端保持单行居中。

## 4. 服务端主题配置

新增：

- `GET /api/preferences` 返回 `theme`。
- `POST /api/preferences/theme?theme=dark|light` 保存主题。
- `.env.example` 新增 `TV_DEFAULT_THEME=dark`。

