# Search Protection — 2026-09-19

This release hardens TradingView symbol search against rapid typing, exchange rate limits and temporary upstream outages.

## Browser-side
- 280 ms search debounce by default.
- Superseded searches are cancelled before they reach `/api/search`.
- In-flight obsolete search requests use `AbortController` when supported.
- Exact search results are cached in the browser for 15 seconds to avoid duplicate requests caused by UI redraws.

## Server-side
- OKX instruments and Binance exchangeInfo are cached for 10 minutes by default.
- The last successful symbol list remains usable as stale cache for up to 24 hours.
- After a refresh failure, a cooldown prevents each keystroke from immediately retrying the exchange.
- HTTP 429/408/425/5xx and transient network failures use bounded exponential backoff.
- Binance `Retry-After` is respected. Short waits auto-retry; long waits are remembered by the cache layer and stale data is served instead of blocking the worker.
- HTTP 418 is never aggressively retried.
- OKX business error `50011` receives 1s/2s/4s backoff protection even if returned as a normal JSON payload.

## Default policy
- Fresh cache: 600 seconds
- Stale cache: 86400 seconds
- Failure cooldown: 15 seconds
- HTTP retry attempts: 3
- Retry base: 1 second
- Maximum synchronous wait per Retry-After: 8 seconds

All settings can be overridden in `.env`.
