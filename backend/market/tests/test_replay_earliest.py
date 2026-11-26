from pathlib import Path
import sys
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
STATIC = Path(__file__).resolve().parents[3] / "frontend" / "chart"
sys.path.insert(0, str(ROOT))

from providers import LocalUSProvider

REPLAY = (STATIC / "replay.js").read_text(encoding="utf-8")
SERVER = (ROOT / "market_data_server.py").read_text(encoding="utf-8")
HTML = (STATIC / "market_chart.html").read_text(encoding="utf-8")


class EarliestMetadataTests(unittest.TestCase):
    def test_local_uses_fixed_earliest(self):
        provider = LocalUSProvider()
        self.assertIsNotNone(provider.earliest_available_time("US.QQQ"))


class ReplayEarliestIntegrationTests(unittest.TestCase):
    def test_replay_first_uses_dedicated_earliest_endpoint(self):
        self.assertIn('function fetchEarliestBars(symbol, res)', REPLAY)
        self.assertIn('/api/history/earliest?', REPLAY)
        self.assertIn('method === "first"\n        ? fetchEarliestBars', REPLAY)
        self.assertIn('已定位最早可用日期', REPLAY)

    def test_server_exposes_earliest_history_route(self):
        self.assertIn('@app.get("/api/history/earliest")', SERVER)
        self.assertIn('provider.earliest_available_time', SERVER)
        self.assertIn('payload["first_time"]', SERVER)

    def test_replay_asset_version_bumped(self):
        self.assertIn('replay.js?v=22', HTML)


if __name__ == "__main__":
    unittest.main()
