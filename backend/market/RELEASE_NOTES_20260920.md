# Release Notes — 2026-09-20

## Paper Trading

- Added server-side Paper Trading engine with persistent balance, positions, orders, executions and P/L.
- Added native-menu `模拟交易` switch and `模拟账户` entry.
- Added TradingView Broker API adapter (`static/paper_broker.js`) using native order ticket, Buy/Sell controls and Account Manager.
- Added market, limit and stop simulated orders; modify/cancel; full/partial position close; net-position reversal; simplified fees and margin checks.
- Added Datafeed quote API (`getQuotes`, `subscribeQuotes`, `unsubscribeQuotes`) so Trading Platform receives quotes.
- Current-chart quotes are pushed from the existing public K-line WebSocket; low-frequency HTTP quote polling is only a fallback.
- Paper trading never calls OKX/Binance private trading APIs and requires no exchange API keys.
- Account state lives in `runtime/paper_trading.json`, which is excluded from release ZIPs.
- TradingView v31.1.0 fixed library remains external and unchanged.

## Automated regression

- Python: 70 passed
- Datafeed provider JS: passed
- Pine Runtime JS: passed
- Deployment-path JS: passed
- Project JavaScript syntax checks: passed

## Independent background market listener

- Added `market_watch.py` for server-side OKX/Binance WebSocket monitoring independent from browser sessions.
- Working paper orders and open positions automatically keep a 1-minute provider stream alive while Paper Trading is enabled.
- Limit/stop matching and account market prices continue while all web pages are closed.
- Streams reconnect with bounded exponential backoff.
- `/api/health` reports background listener state.
- Added research/architecture notes for server-backed custom price alerts in `BACKGROUND_MARKET_ALERTS_20260920.md`.

## Regression

- Python: 72 passed

## Server-backed price alerts

- Implemented custom price alerts using TradingView-supported chart extension points instead of private `Alert.*` actions.
- Added native price-scale `+` context-menu creation through `context_menu.items_processor` + `onPlusClick`.
- Added server-persisted horizontal alert lines with drag-to-edit (`drawing_event` / `points_changed`).
- Alert create/delete confirmation uses TradingView native `showConfirmDialog`; line appearance uses native `showPropertiesDialog`.
- Alert triggers are evaluated by the independent OKX/Binance background listener even when every browser is closed and even when Paper Trading is disabled.
- Supported conditions: cross / above / below; frequency: once / repeat.
- Trigger events remain unread on the server until a page consumes them, and open pages display them via Trading Platform `showNotification` when available.
- Added `/api/alerts*` endpoints and `runtime/price_alerts.json` persistence.
- Added alert entries to the native hamburger menu.

## Regression

- Python: 84 passed
- Datafeed Provider JS: passed
- Pine Runtime JS: passed
- Deployment-path JS: passed
- Project JavaScript syntax checks: passed

## Replay / Paper Trading / Indicator Fix (build 20260920.2)

- Replay now suspends live Paper Trading UI/actions without stopping the server-side paper account or background matcher.
- Fixed replay `getBars()` window clipping so indicator reloads retain sufficient historical depth and include the replay cursor bar under the `[from,to)` contract.
- Replay data resets now wait for main-series readiness and repair study visibility/pane sizing after Study data reload.
- Added frontend/backend build handshake. A stale 8001 process now produces an explicit native restart notice instead of an ambiguous endpoint error.
- Bumped project JS cache versions for datafeed, paper broker and replay scripts.

## Replay New Indicator Fix (build 20260920.4)

- 回放中新增内置指标时，检测新 Study 并触发一次 replay-anchored resetData，使指标重新请求以当前回放游标为终点的历史数据。
- 修复回放 getBars 的 from=0/countBack=0 首次指标请求，避免形成 1970->now 的超大查询窗口；改为按当前周期配置的合理 lookback 回看。
- Pine 指标不再为了注册 custom indicator 强制退出回放。重建 Widget 前捕获回放内存快照，指标创建完成后恢复原 symbol/resolution/游标位置。
- 回放恢复默认保持暂停，避免添加指标时回放自动继续。
- 前后端 build 提升到 20260920.4；market_datafeed/replay/pine_editor 缓存版本同步提升。


## Replay Pine No-Refresh Fix (build 20260920.4)

- Pine 编辑器在 Widget 初始化时预注册所有已保存且可编译的指标脚本；回放中添加同一版脚本直接调用官方 `createStudy()`，不再销毁/重建 TradingView Widget。
- 使用脚本源码签名判断当前 Widget 是否注册了同一版本，避免修改代码后误用旧构造器。
- 新建脚本或结构已变化时才回退重建；旧 Replay 通过 `suspendForRebuild()` 静默销毁，不发送“退出回放”状态。
- 修复旧 Replay Dock/弹窗在 Widget 重建后残留造成的重复 DOM/id 与事件绑定问题。
- 回退重建期间使用 `takeClientScreenshot()` 冻结当前图表画面，Pine 编辑器保持可见；回放快照恢复后再揭开新 Widget，避免顶部/侧栏/窗格闪烁。
- `replay.js` 缓存版本提升至 v21，`pine_editor.js` 提升至 v13。
- 自动回归：95 passed。

## Server-backed Pine storage/compiler — build 20260920.5

- Pine scripts moved from browser-local persistence to `runtime/pine_scripts.json` on the server.
- Added `/api/pine/scripts`, `/api/pine/state`, `/api/pine/compile`, `/api/pine/library`, and `/api/pine/bootstrap`.
- Added `pine_service.py` and `pine_compiler_cli.js`.
- Browser editor no longer calls `PineRuntime.compile()`; compilation runs in a bounded Node subprocess on the server.
- Browser `PineRuntime` no longer exposes public compile/parse/tokenize methods; it retains only study/runtime functions needed by TradingView.
- Added one-time migration of legacy browser Pine scripts to the server before first widget mount.
- Pine asset cache versions bumped (`pine_runtime.js?v=12`, `pine_editor.js?v=14`).
- Frontend/backend build handshake bumped to `20260920.5`.
