from __future__ import annotations

import json
import math
import os
import socket
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from decimal import Decimal, InvalidOperation
from email.utils import parsedate_to_datetime
from typing import Any, Iterable

from .base import Bar, ProviderError


TV_RESOLUTIONS: tuple[str, ...] = ("1", "3", "5", "15", "30", "60", "120", "240", "360", "720", "1D", "1W", "1M")


def normalize_resolution(value: str) -> str:
    raw = str(value or "").strip()
    if raw == "1M" or raw == "M":
        return "1M"
    lower = raw.lower()
    if lower in {"d", "1d", "day"}:
        return "1D"
    if lower in {"w", "1w", "week"}:
        return "1W"
    if lower in {"1mo", "1mon", "month"}:
        return "1M"
    if lower.endswith("m") and lower[:-1].isdigit():
        return str(int(lower[:-1]))
    if lower.endswith("h") and lower[:-1].isdigit():
        return str(int(lower[:-1]) * 60)
    if raw.isdigit():
        return str(int(raw))
    return raw


def price_scale_from_tick(tick_size: str | float | int | None) -> tuple[int, int]:
    """Convert exchange tick size into TradingView pricescale/minmov."""
    try:
        tick = Decimal(str(tick_size or "0.01"))
        if tick <= 0:
            raise InvalidOperation
    except (InvalidOperation, ValueError):
        tick = Decimal("0.01")
    exponent = max(0, -tick.normalize().as_tuple().exponent)
    scale = 10 ** exponent
    minmov = int(tick * scale)
    if minmov <= 0:
        minmov = 1
    return scale, minmov


def _env_int(name: str, default: int, minimum: int = 0, maximum: int | None = None) -> int:
    try:
        value = int(os.getenv(name, str(default)).strip())
    except (TypeError, ValueError):
        value = default
    value = max(minimum, value)
    if maximum is not None:
        value = min(maximum, value)
    return value


def search_cache_settings() -> tuple[int, int, int]:
    """Return (fresh_ttl, stale_ttl, failure_cooldown) for exchange symbol-list caches."""
    fresh = _env_int("TV_SEARCH_CACHE_TTL_SECONDS", 600, minimum=60, maximum=86400)
    stale = _env_int("TV_SEARCH_STALE_TTL_SECONDS", 86400, minimum=fresh, maximum=7 * 86400)
    cooldown = _env_int("TV_SEARCH_FAILURE_COOLDOWN_SECONDS", 15, minimum=1, maximum=300)
    return fresh, stale, cooldown


def _env_float(name: str, default: float, minimum: float = 0.0, maximum: float | None = None) -> float:
    try:
        value = float(os.getenv(name, str(default)).strip())
    except (TypeError, ValueError):
        value = default
    value = max(minimum, value)
    if maximum is not None:
        value = min(maximum, value)
    return value


def _retry_after_seconds(headers: Any, now: float | None = None) -> float | None:
    """Parse an HTTP Retry-After header (seconds or HTTP-date)."""
    if not headers:
        return None
    try:
        raw = headers.get("Retry-After")
    except Exception:
        raw = None
    if raw is None:
        return None
    text = str(raw).strip()
    if not text:
        return None
    try:
        return max(0.0, float(text))
    except ValueError:
        pass
    try:
        dt = parsedate_to_datetime(text)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        current = datetime.fromtimestamp(now if now is not None else time.time(), tz=timezone.utc)
        return max(0.0, (dt - current).total_seconds())
    except (TypeError, ValueError, OverflowError):
        return None


def json_get(
    base: str,
    path: str,
    params: dict[str, Any] | None = None,
    *,
    timeout: float = 10.0,
    max_retries: int | None = None,
) -> Any:
    """GET JSON with bounded retry/backoff for transient and rate-limit errors.

    Search/list endpoints call this helper as well, so short exchange rate-limit windows
    recover automatically. Long Retry-After values are *not* slept through; callers can
    fall back to stale caches instead of tying up a worker for minutes.
    """
    base = base.rstrip("/")
    qs = urllib.parse.urlencode({k: v for k, v in (params or {}).items() if v is not None})
    url = base + path + ("?" + qs if qs else "")
    req = urllib.request.Request(
        url,
        headers={
            "Accept": "application/json",
            "User-Agent": "TV-MarketData-Provider/1.0",
        },
    )

    retries = _env_int("TV_HTTP_MAX_RETRIES", 3, minimum=0, maximum=5) if max_retries is None else max(0, int(max_retries))
    base_delay = _env_float("TV_HTTP_RETRY_BASE_SECONDS", 1.0, minimum=0.05, maximum=10.0)
    max_wait = _env_float("TV_HTTP_RETRY_MAX_WAIT_SECONDS", 8.0, minimum=0.1, maximum=30.0)
    retryable_http = {408, 425, 429, 500, 502, 503, 504}

    for attempt in range(retries + 1):
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                payload = resp.read()
            try:
                return json.loads(payload.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError) as exc:
                if attempt < retries:
                    time.sleep(min(max_wait, base_delay * (2 ** attempt)))
                    continue
                raise ProviderError(f"invalid JSON from {url}", retryable=True, code="invalid_json") from exc
        except urllib.error.HTTPError as exc:
            detail = ""
            try:
                detail = exc.read().decode("utf-8", "replace")[:500]
            except Exception:
                pass

            status = int(exc.code)
            retryable = status in retryable_http
            if status == 429:
                code = "rate_limited"
            elif status == 418:
                code = "ip_banned"
                retryable = True
            elif status >= 500:
                code = "upstream_error"
            else:
                code = "http_error"

            # Providers document Retry-After for 429/418. Respect it when the wait is short;
            # if it is long, surface the retryable error so stale search cache can be served.
            retry_after = _retry_after_seconds(getattr(exc, "headers", None))
            delay = retry_after if retry_after is not None else base_delay * (2 ** attempt)
            can_retry_now = retryable and attempt < retries and status != 418 and delay <= max_wait
            if can_retry_now:
                time.sleep(max(0.05, delay))
                continue

            message = f"HTTP {status} from {url}: {detail or exc.reason}"
            if retry_after is not None:
                message += f" (retry after {retry_after:.1f}s)"
            raise ProviderError(
                message,
                retryable=retryable,
                code=code,
                retry_after=retry_after,
            ) from exc
        except (urllib.error.URLError, TimeoutError, socket.timeout) as exc:
            if attempt < retries:
                time.sleep(min(max_wait, base_delay * (2 ** attempt)))
                continue
            raise ProviderError(f"network error for {url}: {exc}", retryable=True, code="network_error") from exc

    raise ProviderError(f"request failed for {url}", retryable=True, code="request_failed")


def finalize_history(bars: Iterable[Bar], from_ts: int, to_ts: int, count_back: int) -> list[Bar]:
    """Apply TradingView history contract to normalized millisecond bars.

    - `to` is exclusive.
    - `countBack` has priority over `from`.
    - results are ascending and deduplicated by bar start time.
    """
    to_ms = int(to_ts) * 1000
    from_ms = int(from_ts) * 1000
    dedup: dict[int, Bar] = {}
    for bar in bars:
        try:
            ts = int(bar["time"])
        except (KeyError, TypeError, ValueError):
            continue
        if ts < to_ms:
            dedup[ts] = bar
    ordered = [dedup[k] for k in sorted(dedup)]
    if count_back > 0:
        return ordered[-int(count_back):]
    return [bar for bar in ordered if int(bar["time"]) >= from_ms]
