#!/usr/bin/env python3
from pathlib import Path
import io
import sys
import time
import unittest
import urllib.error
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from providers import LocalUSProvider, ProviderManager
from providers.base import ProviderError
from providers.utils import finalize_history, json_get, normalize_resolution, price_scale_from_tick


class ProviderUtilityTests(unittest.TestCase):
    def test_resolution_keeps_minute_month_distinct(self):
        self.assertEqual(normalize_resolution("1m"), "1")
        self.assertEqual(normalize_resolution("1M"), "1M")
        self.assertEqual(normalize_resolution("4h"), "240")

    def test_tick_size_to_tradingview_scale(self):
        self.assertEqual(price_scale_from_tick("0.01"), (100, 1))
        self.assertEqual(price_scale_from_tick("0.5"), (10, 5))
        self.assertEqual(price_scale_from_tick("0.00010"), (10000, 1))

    def test_finalize_history_countback_has_priority(self):
        bars = [{"time": i * 1000, "open": i, "high": i, "low": i, "close": i, "volume": 1} for i in range(1, 11)]
        result = finalize_history(bars, from_ts=8, to_ts=11, count_back=5)
        self.assertEqual([b["time"] for b in result], [6000, 7000, 8000, 9000, 10000])


class ProviderManagerTests(unittest.TestCase):
    def setUp(self):
        self.local = LocalUSProvider()
        self.manager = ProviderManager([self.local])

    def test_prefixed_symbols_route_to_provider(self):
        provider, ref = self.manager.resolve("LOCAL:US.QQQ")
        self.assertEqual(provider.code, "LOCAL")
        self.assertEqual(ref.canonical, "LOCAL:US.QQQ")
        self.assertEqual(provider.code, "BINANCE")
        self.assertEqual(ref.canonical, "BINANCE:BTCUSDT")

    def test_okx_friendly_btcusdt_defaults_to_swap(self):
        self.assertEqual(self.okx.normalize_symbol("BTCUSDT"), "BTC-USDT-SWAP")

    def test_current_exchange_ws_routes(self):
        self.assertEqual(self.okx.ws_base, "wss://ws.okx.com:8443/ws/v5/business")
        self.assertEqual(self.binance.ws_base, "wss://fstream.binance.com/market/ws")


class _FakeResponse:
    def __init__(self, payload: bytes):
        self._payload = payload

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        return False

    def read(self):
        return self._payload


class SearchProtectionTests(unittest.TestCase):
    def test_http_429_short_retry_after_recovers_automatically(self):
        rate_limited = urllib.error.HTTPError(
            "https://unit.test/api",
            429,
            "Too Many Requests",
            {"Retry-After": "0"},
            io.BytesIO(b'{"code":-1003,"msg":"too many requests"}'),
        )
        ok = _FakeResponse(b'{"ok":true}')
        with patch("providers.utils.urllib.request.urlopen", side_effect=[rate_limited, ok]) as urlopen, \
             patch("providers.utils.time.sleep") as sleep:
            result = json_get("https://unit.test", "/api", max_retries=2)
        self.assertEqual(result, {"ok": True})
        self.assertEqual(urlopen.call_count, 2)
        sleep.assert_called_once()

    def test_long_retry_after_is_surfaced_without_blocking_worker(self):
        rate_limited = urllib.error.HTTPError(
            "https://unit.test/api",
            429,
            "Too Many Requests",
            {"Retry-After": "120"},
            io.BytesIO(b'{"code":-1003,"msg":"too many requests"}'),
        )
        with patch("providers.utils.urllib.request.urlopen", side_effect=rate_limited), \
             patch("providers.utils.time.sleep") as sleep:
            with self.assertRaises(ProviderError) as ctx:
                json_get("https://unit.test", "/api", max_retries=3)
        self.assertEqual(ctx.exception.code, "rate_limited")
        self.assertEqual(ctx.exception.retry_after, 120.0)
        sleep.assert_not_called()


if __name__ == "__main__":
    unittest.main()
