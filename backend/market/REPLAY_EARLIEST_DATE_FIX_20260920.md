# 回放「最早可用日期」修复（2026-09-20）

## 根因
旧版 `static/replay.js` 的“最早可用日期”只是执行 `idx = 0`，因此跳到的是当前 `fetchAllBars()` 已加载缓存中的第一根 K 线，并不是真正的交易所最早可用历史。某些状态下视觉上几乎没有变化，表现为点击无效果。

## 修复
- 新增 `GET /api/history/earliest`。
- OKX 使用交易所 instruments 元数据中的 `listTime` 作为最早历史候选时间。
- Binance 使用 exchangeInfo 中的 `onboardDate` 作为最早历史候选时间。
- 服务器从候选时间开始验证实际 K 线，并返回一段从最早可用 K 线开始的回放数据。
- Replay 的 `first` 模式改为调用专用 earliest API，不再复用普通最新历史缓存。
- 成功定位后显示 `已定位最早可用日期：...`。
- Replay 静态资源版本升级到 `replay.js?v=22`，前后端 Build 升级到 `20260920.6`。

## 验证
- Python tests: 108 passed
- Replay datafeed regression: OK
- Datafeed provider frontend: OK
- Pine Runtime regression: OK
- JS syntax: OK
- FastAPI 路由 `/api/history/earliest`: 已注册

## 部署
覆盖项目文件后重启监听 8001 的 FastAPI 服务。TradingView 固定 `static/charting_library/` 不需要更新。
