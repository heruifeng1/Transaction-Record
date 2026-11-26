# 2026-09-19 final UI/data-state integration

- Restored TradingView native desktop right toolbar. Data Window is enabled; Object Tree is kept in the native right toolbar.
- Kept the right toolbar hidden on mobile.
- Changed OKX/Binance switching from full-page reload to live chart switching with `setSymbol()`, TradingView cache reset, automatic old WebSocket unsubscribe and new Provider subscription.
- Refreshes the native menu checkmark after switching providers.
- Removed URL state for symbol/interval/provider. The address bar is continuously normalized to the clean public root (`/tv/`, `/chart/`, etc.).
- Added server persistence for current symbol and interval in `runtime/market_settings.json`.
- TradingView v31.1.0 library files remain external and unchanged.

## Desktop page zoom lock

- Desktop layout now blocks browser/page zoom shortcuts (`Ctrl/Cmd + +/-/0`).
- Outer-page `Ctrl/Cmd + wheel` is blocked on desktop.
- TradingView iframe wheel handling is deliberately left untouched so chart zoom, time-axis zoom and price-axis zoom remain native.
- Mobile layout is unchanged.
- No TradingView library file was modified.

## Native desktop Widget Bar menu control

- Added desktop-only `对象树` to the native hamburger menu. It calls TradingView v31.1.0 Widget Bar `showPage("object_tree")`.
- Added desktop-only `右侧工具栏 ✓` menu switch. It calls `changeWidgetBarVisibility(true/false)` to show/hide the entire Data Window / Object Tree column.
- Opening `对象树` automatically restores the right Widget Bar if it was hidden.
- Mobile menu does not expose these items and keeps the right toolbar hidden.
- No TradingView library file and no CSS visibility hack was used.

## Search rate-limit protection

- Added ~280 ms frontend debounce to TradingView `searchSymbols()`.
- Superseded/in-flight obsolete searches are cancelled before they can create unnecessary exchange load.
- Added 15-second exact-query browser cache.
- Increased provider symbol-list cache to 10 minutes by default.
- Added stale-cache fallback for up to 24 hours after a successful fetch.
- Added failure cooldown so repeated keystrokes do not repeatedly refresh a failed exchange-info request.
- Added bounded exponential retry for HTTP 429/408/425/5xx and transient network errors.
- Binance `Retry-After` is respected. Short delays retry automatically; long delays are surfaced to the provider cache rather than sleeping a server worker for minutes.
- HTTP 418 is not aggressively retried.
- Added OKX `50011` rate-limit backoff for JSON-level rate-limit responses.
- Search policy is configurable through `.env` without changing application code.

## Theme / menu / replay dock

- Added server-backed native TradingView dark/light theme toggle via `changeTheme()`.
- Refined main menu presentation; mobile drawer is grouped and more compact.
- Replaced overlay replay toolbar with a layout-reserving bottom replay dock so chart/time-axis data is never covered by persistent replay controls.
- Replay start hint now lives inside the dock as well.

## Six-item stability pass: toolbar state / replay / responsive / cache / indicators

- Persisted the desktop Widget Bar visibility state to `runtime/market_settings.json`; a hidden right toolbar now remains hidden after reloading the page.
- Tightened the mobile TradingView header around Indicators / Replay by hiding the mobile screenshot slot and compacting only the immediately-adjacent empty replay spacer.
- Replay Dock is shown immediately on click. Historical bars load in the background with bounded initial `countback`, while the controls display a loading state instead of appearing only after a long fetch.
- Responsive width changes now switch mobile/desktop UI chrome without reloading the application. Browser-owned “Request desktop site/mobile site” navigation cannot be intercepted by page JavaScript and may still reload.
- Added explicit HTTP cache policy: fixed TradingView library = 1-year immutable; versioned project JS/CSS = 7-day immutable; HTML = revalidate; API = no-store.
- Reworked indicator integration around public TradingView APIs: `custom_indicators_getter`, `createStudy`, `IStudyApi`, `dataReady`, pane repair, and additional-history requests. Removed the visible-range-only reset feature so indicators can request historical bars beyond the current viewport.
- Pine custom metainfo now includes `isCustomIndicator` and `linkedToSeries` (for overlays); the custom-study constructor includes `init` + `main`, and TA functions request additional depth via `setMinimumAdditionalDepth`.
- Pine add-to-chart no longer depends on sessionStorage/full-page refresh. The TradingView widget alone is rebuilt when a newly compiled custom indicator needs registration.
