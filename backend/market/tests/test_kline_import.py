#!/usr/bin/env python3
from __future__ import annotations

import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

MARKET_DIR = Path(__file__).resolve().parents[1]
if str(MARKET_DIR) not in sys.path:
    sys.path.insert(0, str(MARKET_DIR))

from providers import LocalUSProvider
from providers.local_us import (
    _FILE_CACHE,
    commit_bars_import,
    commit_mes_bars_import,
    preview_bars_import,
    preview_mes_bars_import,
)


def _sample_lines() -> str:
    return "\n".join([
        "20261123 152400;7289.75;7293;7284.25;7292.25;3505",
        "20261123 152500;7292.25;7297.5;7289.75;7296.5;3280",
        "20261123 152600;7296.5;7305;7296.5;7304;6256",
    ])


class KlineImportTests(unittest.TestCase):
    def test_kline_preview_groups_blocks_and_detects_conflicts(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            bars_file = Path(tmp) / "MES 12-26.Last.txt"
            bars_file.write_text(_sample_lines() + "\n", encoding="utf-8")
            with patch.dict(os.environ, {"TV_MES_BARS_FILE": str(bars_file)}):
                _FILE_CACHE.clear()
                incoming = "\n".join([
                    "20261123 152400;7289.75;7293;7284.25;7292.25;3505",  # duplicate
                    "20261123 152500;7292.25;7298.0;7289.75;7296.5;3300",  # conflict
                    "20261123 152700;7303.75;7305.75;7298;7304.25;3887",  # new
                    "20261123 193000;7310;7312;7309;7311;500",            # new block (>= 2h gap)
                ])
                preview = preview_mes_bars_import(incoming)
                self.assertEqual(preview["summary"]["blocks"], 2)
                self.assertEqual(preview["summary"]["newCount"], 2)
                self.assertEqual(preview["summary"]["duplicateCount"], 1)
                self.assertEqual(preview["summary"]["conflictCount"], 1)

                b1, b2 = preview["blocks"]
                self.assertEqual(b1["status"], "conflict")
                self.assertEqual(b1["counts"], {"total": 3, "newCount": 1, "duplicateCount": 1, "conflictCount": 1})
                self.assertEqual(b1["conflicts"][0]["stamp"], "20261123 152500")
                self.assertEqual(b1["conflicts"][0]["displayTime"], "2026-11-23 23:24")
                self.assertEqual(b2["status"], "new")
                self.assertEqual(b2["counts"], {"total": 1, "newCount": 1, "duplicateCount": 0, "conflictCount": 0})

    def test_kline_commit_respects_conflict_decisions_and_invalidates_cache(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            bars_file = Path(tmp) / "MES 12-26.Last.txt"
            bars_file.write_text(_sample_lines() + "\n", encoding="utf-8")
            with patch.dict(os.environ, {"TV_MES_BARS_FILE": str(bars_file)}):
                _FILE_CACHE.clear()
                provider = LocalUSProvider()
                bars_5m_before = provider.history("MES", "5", 1795446000, 1795450000)
                self.assertEqual(len(bars_5m_before), 2)

                incoming = "\n".join([
                    "20261123 152500;7292.25;7299.0;7289.75;7296.5;3300",  # conflict
                    "20261123 152700;7303.75;7305.75;7298;7304.25;3887",  # new
                ])
                res_skip = commit_mes_bars_import(incoming, {"kblk-1": {"importNew": True, "conflictAction": "skip"}})
                self.assertEqual(
                    res_skip,
                    {
                        "symbol": "MES",
                        "targetFile": "MES 12-26.Last.txt",
                        "inserted": 1,
                        "overwritten": 0,
                        "skipped": 1,
                        "totalBars": 4,
                    },
                )
                bars_1m = provider.history("MES", "1", 1795446000, 1795450000)
                self.assertEqual(len(bars_1m), 4)
                self.assertEqual(len([b for b in bars_1m if b["high"] == 7297.5]), 1)

                res_over = commit_mes_bars_import(incoming, {"kblk-1": {"importNew": True, "conflictAction": "overwrite"}})
                self.assertEqual(
                    res_over,
                    {
                        "symbol": "MES",
                        "targetFile": "MES 12-26.Last.txt",
                        "inserted": 0,
                        "overwritten": 1,
                        "skipped": 1,
                        "totalBars": 4,
                    },
                )
                bars_5m_after = provider.history("MES", "5", 1795446000, 1795450000)
                self.assertEqual(bars_5m_after[0]["high"], 7299.0)

    def test_multi_symbol_import_isolates_mnq_from_mes(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            mes_file = Path(tmp) / "MES 12-26.Last.txt"
            mes_file.write_text(_sample_lines() + "\n", encoding="utf-8")
            with patch.dict(os.environ, {"TV_BARS_DIR": tmp}):
                _FILE_CACHE.clear()
                mnq_incoming = "\n".join([
                    "20261123 152400;26800;26820;26795;26815;1200",
                    "20261123 152500;26815;26830;26810;26825;1500",
                ])
                preview = preview_bars_import(mnq_incoming, filename="MNQ 12-26.Last.txt")
                self.assertEqual(preview["symbol"], "MNQ")
                self.assertEqual(preview["targetFile"], "MNQ 12-26.Last.txt")
                self.assertEqual(preview["summary"]["newCount"], 2)
                self.assertEqual(preview["summary"]["conflictCount"], 0)

                res = commit_bars_import(mnq_incoming, symbol="MNQ")
                self.assertEqual(res["symbol"], "MNQ")
                self.assertEqual(res["inserted"], 2)
                self.assertTrue((Path(tmp) / "MNQ 12-26.Last.txt").is_file())

                provider = LocalUSProvider()
                self.assertEqual(provider.normalize_symbol("MNQ 12-26"), "MNQ")
                self.assertEqual(provider.normalize_symbol("MNQZ6"), "MNQ")
                self.assertEqual(provider.normalize_symbol("ES"), "USA500")

                mnq_bars = provider.history("LOCAL:MNQ", "1", 1795447320, 1795447560)
                self.assertEqual(len(mnq_bars), 2)
                self.assertEqual(mnq_bars[0]["open"], 26800.0)

                mes_bars = provider.history("LOCAL:MES", "1", 1795447320, 1795447560)
                self.assertEqual(len(mes_bars), 3)
                self.assertEqual(mes_bars[0]["open"], 7289.75)


if __name__ == "__main__":
    unittest.main()
