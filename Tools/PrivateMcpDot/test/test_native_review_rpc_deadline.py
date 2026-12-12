"""Independent native review phases need a new bounded RPC budget, not an old viewer deadline."""

import unittest

from unittest.mock import patch

from native_human_glue import NativeHumanReviews


class CachedBrowser:
    def __init__(self):
        self.deadline = 99.0
        self.now = 100.0
        self.calls = []
        self.row = {
            "id": 6,
            "container_id": "qa",
            "url": "https://fixture.invalid/",
            "mcp_access_mode": "full",
            "agent_permission_mode": "full",
        }

    def call(self, name):
        self.calls.append((name, self.deadline))
        if self.deadline <= self.now:
            raise TimeoutError("Old request budget expired before native HTTP")
        return {"tabs": [self.row]}


class PhaseDeadline(unittest.TestCase):
    def test_each_independent_review_phase_replaces_a_stale_rpc_budget(self):
        browser = CachedBrowser()
        for phase in ("open", "claim-after-human-login", "take-after-event-delivery"):
            with self.subTest(phase=phase), patch("native_human_glue.time.monotonic", return_value=browser.now):
                self.assertEqual(NativeHumanReviews._tab(browser, "qa", 6, lambda: True), browser.row)
                self.assertGreater(browser.deadline, browser.now)
                self.assertLessEqual(browser.deadline, browser.now + 8)
            browser.now += 100

    def test_new_rpc_budget_does_not_authorize_another_profile_or_blocked_tab(self):
        for changes in (
            {"container_id": "personal"},
            {"agent_permission_mode": "blocked"},
            {"mcp_access_mode": "blocked"},
        ):
            browser = CachedBrowser()
            browser.row.update(changes)
            with self.subTest(changes=changes), patch("native_human_glue.time.monotonic", return_value=browser.now):
                with self.assertRaises(ValueError):
                    NativeHumanReviews._tab(browser, "qa", 6, lambda: True)

    def test_changed_browser_is_rejected_before_any_rpc(self):
        browser = CachedBrowser()
        with self.assertRaisesRegex(ValueError, "Browser generation changed"):
            NativeHumanReviews._tab(browser, "qa", 6, lambda: False)
        self.assertEqual(browser.calls, [])
        self.assertEqual(browser.deadline, 99.0)


if __name__ == "__main__":
    unittest.main()
