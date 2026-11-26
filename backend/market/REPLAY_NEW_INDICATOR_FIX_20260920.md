# 回放状态新增指标修复 — 2026-09-20

## 问题

实时图表进入回放后，进入回放前已有的指标已经可以正常保留和重算，但在回放状态中新增指标无法正常显示/计算；Pine 指标还会因为 Widget 重建而退出回放。

## 修复

### 内置指标

- `installStudyVisibilityWatcher` 在检测到新 Study 后，如果当前处于回放状态，会触发一次去抖的 `resetCache + resetData`。
- 数据重载仍由 `MarketDatafeed` 的 replay mode 截止到当前回放游标，并在数据返回后修复 Study pane 可见性与高度。
- 检测周期从 700ms 调整到 350ms，减少新增指标等待感。

### 回放历史请求

- 对回放中新增指标可能产生的 `from=0 / countBack=0` 请求进行规范化。
- 不再把 1970 到当前时间当成请求跨度，而是使用当前 resolution 的配置 lookback。
- `to` 继续严格使用右开区间，并用 `cursor + 1s` 包含当前游标 K 线。
- `countBack > 0` 时继续让 `countBack` 优先。

### Pine 指标

- 删除 PineEditor 在添加指标前强制 `replay.exit(true)` 的逻辑。
- Replay 模块新增临时内存 `snapshot()` / `restoreSnapshot()`。
- Widget 重建前保存当前 bars、position、start position、周期和速度；自定义指标注册并 `createStudy()` 完成后恢复回放位置。
- 恢复后默认暂停，不会因添加指标自动继续播放。

## 缓存版本

- `market_datafeed.js?v=23`
- `replay.js?v=20`
- `pine_editor.js?v=12`

## Build

- Frontend: `20260920.4`
- Backend: `20260920.4`
