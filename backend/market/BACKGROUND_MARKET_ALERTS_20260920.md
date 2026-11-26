# Background Market Listener & Price Alerts — 2026-09-20

## Independent market listener

- `market_watch.py` runs independently from browser `/ws/live` sessions.
- Its desired-symbol set is the union of active Paper Trading symbols and active server price alerts.
- Alerts therefore continue to evaluate even when Paper Trading is disabled and all browser pages are closed.
- Provider streams reconnect with bounded exponential backoff and are removed when no longer needed.

## Price alerts implemented

The project deliberately does not use private/internal TradingView `Alert.*` actions.
It follows the supported custom-alert approach:

- `context_menu.items_processor`
- `onPlusClick`
- `createShape(... horizontal_line ...)`
- `drawing_event` for drag-to-edit
- native `showConfirmDialog` / `showPropertiesDialog`
- Trading Host `showNotification()` for trigger notifications while a page is open

Alert definitions and trigger events are persisted by `price_alerts.py` in `runtime/price_alerts.json`.
See `PRICE_ALERTS_20260920.md` for the complete behavior and API.
