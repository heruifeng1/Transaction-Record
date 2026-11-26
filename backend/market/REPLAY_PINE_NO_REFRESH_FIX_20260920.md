# Replay Pine No-Refresh Fix — 2026-09-20

## Root cause

`custom_indicators_getter` is consumed when a TradingView Widget is constructed. The previous implementation rebuilt the whole Widget every time a Pine indicator was added so the new CustomIndicator metainfo could be registered. During replay that destroyed/recreated the native toolbar, panes, broker UI and replay instance, causing visible flicker and a transient replay exit.

## Fix

1. All saved Pine indicator scripts are compiled and registered in `custom_indicators_getter` when the Widget starts.
2. Adding a registered script uses the official `chart.createStudy()` path directly; no Widget rebuild and no replay interruption.
3. Source signatures ensure only the exact registered script version is reused.
4. New/changed scripts still require a constructor-time registration fallback; that rebuild is now replay-safe: the old Replay instance is silently suspended, stale Dock/dialog nodes are removed, replay state is never reported as exited, and the snapshot is restored after creation.
5. During the rare fallback rebuild, `takeClientScreenshot()` freezes the current chart area until the replacement Widget and replay state are ready, so native controls do not visibly flash.

## Official API boundary

TradingView initializes CustomIndicator metainfo through `custom_indicators_getter` in the Widget constructor, and metainfo is immutable after the chart is created. Therefore an arbitrary brand-new Pine indicator cannot be officially registered into an already-running Widget without preparing it beforehand or reconstructing the Widget. This implementation avoids reconstruction for saved scripts and makes the unavoidable fallback visually/state safe.
