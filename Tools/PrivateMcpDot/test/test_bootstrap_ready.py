"""Startup runs after the service's native readiness event, never by scanning."""

import json
import os
import runpy
import unittest
import urllib.error

from pathlib import Path
from unittest.mock import Mock
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]


class Response:
    def __init__(self, result):
        self.result = result
        self.headers = {"Mcp-Session-Id": "fixture-session", "Content-Type": "application/json"}

    def read(self):
        return json.dumps({"jsonrpc": "2.0", "id": 1, "result": self.result}).encode()

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        return False


class BootstrapReadyTests(unittest.TestCase):
    def run_script(self, transport):
        with (
            patch.dict(
                os.environ, {"LADYBIRD_BOOTSTRAP_TABS": '[{"container_id":"qa","url":"https://fixture.invalid/"}]'}
            ),
            patch("pathlib.Path") as token,
            patch("urllib.request.urlopen", side_effect=transport),
            patch("time.sleep", side_effect=AssertionError("Startup must not poll readiness")),
        ):
            token.return_value.read_text.return_value = "synthetic-native-token"
            runpy.run_path(str(ROOT / "bootstrap-browser-tabs.py"), run_name="__main__")

    def test_one_readiness_failure_is_propagated_without_sleep_or_repeated_reads(self):
        transport = Mock(side_effect=urllib.error.URLError("fixture source unavailable"))
        with self.assertRaises(urllib.error.URLError):
            self.run_script(transport)
        self.assertEqual(transport.call_count, 1)

    def test_ready_service_initializes_once_and_reuses_existing_profile_tab(self):
        calls = []

        def transport(request, timeout):
            self.assertEqual(timeout, 12)
            message = json.loads(request.data)
            calls.append(message)
            result = {
                "structuredContent": {"tabs": [{"id": 7, "container_id": "qa", "url": "https://fixture.invalid/"}]}
            }
            return Response(result)

        self.run_script(transport)
        self.assertEqual([item["method"] for item in calls], ["initialize", "notifications/initialized", "tools/call"])
        self.assertEqual(calls[-1]["params"]["name"], "list_tabs")


if __name__ == "__main__":
    unittest.main()
