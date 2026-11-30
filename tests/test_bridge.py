import datetime
import os
import signal
import unittest
from unittest.mock import Mock

from native.bridge import Process, suspend


class SuspensionTest(unittest.TestCase):
    def setUp(self):
        self.url = "https://example.com/watch"
        self.tab = {"url": self.url, "title": "Video [WP 413]", "selected": False}
        self.process = Process(
            os.getuid(), 250 * 1024, datetime.datetime(2026, 11, 30, 13, 0),
            "/System/Library/Frameworks/WebKit.framework/Versions/A/XPCServices/"
            "com.apple.WebKit.WebContent.xpc/Contents/MacOS/com.apple.WebKit.WebContent",
        )
        self.tabs = Mock(return_value=[self.tab])
        self.processes = Mock(return_value=self.process)
        self.exclusive = Mock(return_value=True)
        self.kill = Mock()

    def run_request(self, minimum=100):
        return suspend(
            {"url": self.url, "title": "Video", "minimumMiB": minimum},
            self.tabs, self.processes, self.exclusive, self.kill,
        )

    def test_signals_only_confirmed_webcontent(self):
        self.assertTrue(self.run_request()["suspended"])
        self.kill.assert_called_once_with(413, signal.SIGKILL)

    def test_shared_process_is_left_alone(self):
        self.exclusive.return_value = False
        self.assertFalse(self.run_request()["suspended"])
        self.kill.assert_not_called()

    def test_tab_selected_during_check_is_left_alone(self):
        self.tabs.side_effect = [[self.tab], [{**self.tab, "selected": True}]]
        self.assertFalse(self.run_request()["suspended"])
        self.kill.assert_not_called()

    def test_same_url_in_two_tabs_is_ambiguous(self):
        self.tabs.return_value = [self.tab, {**self.tab, "title": "Video [WP 414]"}]
        self.assertFalse(self.run_request()["suspended"])
        self.kill.assert_not_called()

    def test_memory_threshold_uses_process_rss(self):
        self.assertFalse(self.run_request(minimum=300)["suspended"])
        self.kill.assert_not_called()

    def test_pid_reused_during_verification_is_left_alone(self):
        self.processes.side_effect = [self.process, Process(
            self.process.uid, self.process.rss_kib,
            self.process.started + datetime.timedelta(seconds=1), self.process.executable,
        )]
        self.assertFalse(self.run_request()["suspended"])
        self.kill.assert_not_called()


if __name__ == "__main__":
    unittest.main()
