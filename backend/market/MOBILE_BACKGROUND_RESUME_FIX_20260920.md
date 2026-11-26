# Mobile background resume fix — 2026-09-20

## Problem

Android/iOS browsers may freeze JavaScript timers, abort `fetch()`, and drop WebSocket connections while a tab is in the background. On resume the old alert poll could run before the network stack was ready, causing the visible `警报同步失败 / Failed to fetch` notice.

## Fix

- Alert polling is skipped while the page is hidden/offline.
- `visibilitychange`, `online`, and `pageshow` schedule a delayed foreground recovery.
- Alert GET sync uses short retry backoff and transient `Failed to fetch` errors remain silent.
- Unread server alert events are fetched after recovery.
- Market-data WebSockets are actively rebuilt after foreground recovery instead of trusting stale browser socket state.
- A successful re-subscription requests TradingView cache reset so bars missed during suspension are reloaded.
- Quote subscribers immediately refresh after resume.
- Datafeed lifecycle listeners are destroyed when the widget is rebuilt, preventing duplicate resume handlers.

## Versions

- Application build: `20260920.7`
- `market_datafeed.js?v=24`
- `price_alerts.js?v=2`
