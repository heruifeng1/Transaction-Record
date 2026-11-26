# Price Alerts — 2026-09-20

## Implementation model

This release implements server-backed price alerts using the public/supported TradingView extension points rather than private `Alert.*` actions.

Chart interaction:

- Widget Constructor `context_menu.items_processor`
- `onPlusClick` to capture the price selected from the price-scale plus button
- `createShape(..., { shape: "horizontal_line" })` for the alert line
- `drawing_event` / `points_changed` for drag-to-edit price
- `showPropertiesDialog(shapeId)` for the native TradingView drawing-properties dialog
- `showConfirmDialog(...)` for native TradingView confirmation popups
- Broker Host `showNotification(...)` for Trading Platform-style trigger notifications

Server execution:

- Alert definitions persist in `runtime/price_alerts.json`.
- Alert symbols join the independent `BackgroundMarketListener` even when Paper Trading is off.
- OKX / Binance provider WebSockets keep checking alerts while every browser is closed.
- One-shot alerts are removed after firing; repeat alerts re-arm after price crosses back and later crosses again.
- Trigger events persist until a browser acknowledges them, so alerts that fire while the page is closed are shown after the next page open.

## Supported alert conditions

- Cross (`cross`): crosses the target price in either direction
- Above (`above`): enters the target-price-or-higher region
- Below (`below`): enters the target-price-or-lower region

Frequency:

- Once (`once`)
- Repeat (`repeat`)

## Native UX

From the TradingView price-scale `+` menu:

- Add price alert at the clicked price
- Choose Cross / Above / Below and Once / Repeat from the native context menu
- Creation is confirmed with the TradingView native confirmation dialog

For an existing alert line:

- Drag the line to update its server-side alert price
- Right-click the line to change condition / trigger frequency
- Open the TradingView native line-properties dialog
- Delete the alert with a native confirmation dialog

The main hamburger menu also contains:

- Add price alert at the current live price
- Alert summary for the current symbol

## Native-dialog limitation

TradingView v31.1.0 exposes native Notice/Confirm dialogs and the native drawing-properties dialog, but it does not expose a supported arbitrary custom form dialog API for user-defined fields. Therefore condition/frequency choices are provided by the native context menu and all create/delete confirmations use TradingView native dialogs. No browser `alert()`, `confirm()`, or `prompt()` is used.

## API

- `GET /api/alerts`
- `POST /api/alerts`
- `PATCH /api/alerts/{alert_id}`
- `DELETE /api/alerts/{alert_id}`
- `GET /api/alerts/events`
- `POST /api/alerts/events/ack`

`GET /api/health` also reports alert totals and unread trigger events.

## Runtime files

`runtime/price_alerts.json` is deliberately excluded from release ZIPs so project updates do not erase alert state.
