#!/usr/bin/env python3
from pathlib import Path
import sys
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from providers.utils import finalize_history, normalize_resolution
from strategy_backtest import run_moving_average_strategy


class DataContractTests(unittest.TestCase):
    def test_resolution_case_is_not_ambiguous(self):
        self.assertEqual(normalize_resolution("1m"), "1")
        self.assertEqual(normalize_resolution("1M"), "1M")
        self.assertEqual(normalize_resolution("4h"), "240")

    def test_history_range_is_half_open(self):
        bars = [
            {"time": 1000, "open": 1, "high": 1, "low": 1, "close": 1, "volume": 1},
            {"time": 2000, "open": 2, "high": 2, "low": 2, "close": 2, "volume": 1},
            {"time": 3000, "open": 3, "high": 3, "low": 3, "close": 3, "volume": 1},
        ]
        result = finalize_history(bars, from_ts=1, to_ts=3, count_back=0)
        self.assertEqual([b["time"] for b in result], [1000, 2000])

    def test_countback_prepends_older_bars(self):
        bars = [
            {"time": i * 1000, "open": i, "high": i, "low": i, "close": i, "volume": 1}
            for i in range(1, 11)
        ]
        result = finalize_history(bars, from_ts=8, to_ts=11, count_back=5)
        self.assertEqual([b["time"] for b in result], [6000, 7000, 8000, 9000, 10000])


class BacktestRegressionTests(unittest.TestCase):
    def test_forced_close_updates_final_equity_after_commission(self):
        prices = [10, 9, 8, 9, 10, 11, 12, 13]
        bars = [
            {"time": i * 60000, "open": p, "high": p + 1, "low": p - 1,
             "close": p, "volume": 1}
            for i, p in enumerate(prices)
        ]
        equity, trades, stats, _ = run_moving_average_strategy(
            bars, fast=2, slow=3, initial_cash=1000, commission=0.01
        )
        self.assertTrue(trades and trades[-1]["forced"])
        self.assertEqual(equity[-1]["shares"], 0.0)
        self.assertEqual(float(equity[-1]["equity"]), float(stats["final_equity"]))


if __name__ == "__main__":
    unittest.main()
