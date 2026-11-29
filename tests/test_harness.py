import json
import os
import tempfile
import threading
import unittest
import urllib.request
from pathlib import Path

import sys
sys.path.insert(0, str(Path(__file__).parent.parent))

from harness.agent import Agent
from harness.config import Config
from harness.server import HarnessUI
from harness.tools import ToolContext, build_tools, execute


def make_config(**over):
    data = {"provider": "mock", "model": "mock-1", "max_iterations": 5,
            "auto_approve": False, "max_output_bytes": 1000}
    data.update(over)
    cfg = Config.__new__(Config)
    cfg.__dict__.update(data)
    cfg.api_key = "test"
    cfg.base_url = "http://localhost"
    return cfg


class ToolTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        Path(self.tmp, "hello.txt").write_text("alpha\nbeta\nalpha\n")

    def ctx(self):
        return ToolContext(self.tmp, 1000, lambda n, d: True)

    def test_read(self):
        tool = {t.name: t for t in build_tools()}["read_file"]
        out, ok = execute(tool, {"path": "hello.txt"}, self.ctx())
        self.assertTrue(ok)
        self.assertIn("alpha", out)

    def test_edit_requires_unique(self):
        tool = {t.name: t for t in build_tools()}["edit_file"]
        out, ok = execute(tool, {"path": "hello.txt", "old_str": "alpha",
                                 "new_str": "gamma"}, self.ctx())
        self.assertFalse(ok)
        self.assertIn("not unique", out)

    def test_edit_replace_all(self):
        tool = {t.name: t for t in build_tools()}["edit_file"]
        out, ok = execute(tool, {"path": "hello.txt", "old_str": "alpha",
                                 "new_str": "gamma", "replace_all": True}, self.ctx())
        self.assertTrue(ok)
        self.assertEqual(Path(self.tmp, "hello.txt").read_text(),
                         "gamma\nbeta\ngamma\n")

    def test_path_escape_blocked(self):
        tool = {t.name: t for t in build_tools()}["read_file"]
        out, ok = execute(tool, {"path": "../../etc/passwd"}, self.ctx())
        self.assertFalse(ok)
        self.assertIn("escapes", out)

    def test_grep(self):
        tool = {t.name: t for t in build_tools()}["grep"]
        out, ok = execute(tool, {"pattern": "beta"}, self.ctx())
        self.assertTrue(ok)
        self.assertIn("hello.txt:2", out)

    def test_bash(self):
        tool = {t.name: t for t in build_tools()}["bash"]
        out, ok = execute(tool, {"command": "echo hi"}, self.ctx())
        self.assertTrue(ok)
        self.assertIn("exit=0", out)


class AgentTests(unittest.TestCase):
    def test_mock_loop(self):
        events = []
        agent = Agent(make_config(), tempfile.mkdtemp(), events.append,
                      lambda n, d: True)
        agent.run("hello")
        kinds = [e["type"] for e in events]
        self.assertIn("assistant", kinds)
        self.assertEqual(kinds.count("tool_end"), 1)
        self.assertEqual(len([m for m in agent.messages if m["role"] == "tool"]), 1)


class UITests(unittest.TestCase):
    def test_events_and_approval(self):
        ui = HarnessUI(tempfile.mkdtemp())
        ui.config = make_config(auto_approve=True)
        ui.send("hi")
        for _ in range(200):
            events, total = ui.snapshot(0)
            if any(e["type"] == "idle" for e in events):
                break
            threading.Event().wait(0.02)
        types = [e["type"] for e in ui.snapshot(0)[0]]
        self.assertIn("user", types)
        self.assertIn("assistant", types)
        self.assertIn("idle", types)

    def test_approval_flow(self):
        ui = HarnessUI(tempfile.mkdtemp())
        cfg = make_config()
        cfg.auto_approve = False
        ui.config = cfg

        result = {}

        def work():
            ui.start_agent()
            ui.agent.run("hi")

        threading.Thread(target=work, daemon=True).start()
        uid = None
        for _ in range(200):
            events, _ = ui.snapshot(0)
            reqs = [e for e in events if e["type"] == "approval_request"]
            if reqs:
                uid = reqs[0]["id"]
                break
            threading.Event().wait(0.02)
        self.assertIsNotNone(uid)
        ui.resolve(uid, False)
        for _ in range(200):
            events, _ = ui.snapshot(0)
            if any(e["type"] == "idle" for e in events):
                break
            threading.Event().wait(0.02)
        types = [e["type"] for e in ui.snapshot(0)[0]]
        self.assertIn("tool_denied", types)


if __name__ == "__main__":
    unittest.main()
