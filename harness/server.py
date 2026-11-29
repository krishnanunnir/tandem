"""Loopback web UI: a threaded stdlib HTTP server serving a light static
frontend plus a small JSON API for chat, sessions and tool approvals.

Bound to 127.0.0.1 only. The agent runs in a worker thread; the browser
polls GET /api/events?since=<n> for incremental updates (cheap for
low-power devices like a Raspberry Pi).
"""

import json
import os
import subprocess
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

from . import __version__
from .agent import Agent
from .config import load_config
from .session import Session, list_sessions, rebuild_messages

WEB_DIR = os.path.join(os.path.dirname(__file__), "web")


def _git_branch(cwd):
    try:
        out = subprocess.run(["git", "symbolic-ref", "--short", "-q", "HEAD"], cwd=cwd,
                             capture_output=True, text=True, timeout=2)
        if out.returncode == 0 and out.stdout.strip():
            return out.stdout.strip()
        out = subprocess.run(["git", "rev-parse", "--short", "HEAD"], cwd=cwd,
                             capture_output=True, text=True, timeout=2)
        return out.stdout.strip() if out.returncode == 0 else ""
    except (OSError, subprocess.SubprocessError):
        return ""


class HarnessUI:
    def __init__(self, cwd):
        self.config = load_config()
        self.cwd = os.path.abspath(cwd)
        self.session = Session(self.cwd)
        self.lock = threading.Lock()
        self.events = []
        self.epoch = uuid.uuid4().hex[:8]  # changes whenever the event list is replaced
        self.pending = {}
        self.always_allow = set()
        self.agent = None
        self.busy = False
        self._error = None

    # -- agent plumbing -------------------------------------------------

    def start_agent(self):
        self.agent = Agent(self.config, self.cwd, self._emit, self._approve)

    def _emit(self, event):
        event = dict(event)
        event.setdefault("ts", time.time())
        with self.lock:
            self.events.append(event)
        self.session.log(event)

    def _approve(self, name, detail):
        if name in self.always_allow:
            return True
        with self.lock:
            start = next((e for e in reversed(self.events) if e.get("type") == "tool_start"), None)
        uid = uuid.uuid4().hex
        ev = threading.Event()
        self.pending[uid] = ev
        self._emit({
            "type": "approval_request", "id": uid, "name": name, "detail": detail,
            "tool_id": start.get("id") if start else None,
            "arguments": start.get("arguments") if start else {},
        })
        ev.wait()
        return getattr(ev, "allowed", False)

    def resolve(self, uid, allowed, always=False):
        ev = self.pending.pop(uid, None)
        if ev is None:
            return
        if allowed and always:
            with self.lock:
                req = next((e for e in self.events
                            if e.get("type") == "approval_request" and e.get("id") == uid), None)
            if req:
                self.always_allow.add(req["name"])
        ev.allowed = allowed
        ev.set()
        self._emit({"type": "approval_result", "id": uid, "allowed": allowed,
                    "always": bool(always and allowed)})

    def send(self, text):
        if self.agent is None:
            self.start_agent()
        self._emit({"type": "user", "text": text})
        self.busy = True

        def work():
            try:
                self.agent.run(text)
            except Exception as e:  # surfaced to the UI
                self._error = str(e)
                self._emit({"type": "error", "text": str(e)})
            finally:
                self.busy = False
                self._emit({"type": "idle"})

        threading.Thread(target=work, daemon=True).start()

    def stop(self):
        if self.agent:
            self.agent.cancel()
        for uid in list(self.pending):
            self.resolve(uid, False)

    # -- sessions -------------------------------------------------------

    def _replace(self, session, events, messages):
        self.stop()
        with self.lock:
            self.session = session
            self.events = events
            self.epoch = uuid.uuid4().hex[:8]
        self.always_allow = set()
        self.start_agent()
        self.agent.messages = messages

    def new_session(self):
        self._replace(Session(self.cwd), [], [])

    def load_session(self, session_id):
        if not session_id.isalnum():
            raise ValueError("bad session id")
        session = Session(self.cwd, session_id)
        if not session.path.exists():
            raise ValueError("unknown session")
        events = [e for e in session.read()
                  if e.get("type") not in ("approval_request", "approval_result")]
        self._replace(session, events, rebuild_messages(events))

    def snapshot(self, since):
        with self.lock:
            return self.events[since:], len(self.events)

    def status(self):
        return {
            "provider": self.config.provider,
            "model": self.config.model,
            "cwd": self.cwd,
            "project": os.path.basename(self.cwd) or self.cwd,
            "branch": _git_branch(self.cwd),
            "session": self.session.id,
            "auto_approve": bool(self.config.auto_approve),
            "always_allow": sorted(self.always_allow),
            "busy": self.busy,
            "version": __version__,
        }


class Handler(BaseHTTPRequestHandler):
    server_version = "HarnessUI/0.2"

    def __init__(self, *a, ui=None, **kw):
        self.ui = ui
        super().__init__(*a, **kw)

    def log_message(self, *args):
        pass

    def _send(self, code, body, ctype="application/json"):
        data = body if isinstance(body, bytes) else json.dumps(body).encode()
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def _json_body(self):
        length = int(self.headers.get("Content-Length") or 0)
        try:
            return json.loads(self.rfile.read(length) or b"{}")
        except json.JSONDecodeError:
            return {}

    def do_GET(self):
        url = urlparse(self.path)
        if url.path in ("/", "/index.html"):
            with open(os.path.join(WEB_DIR, "index.html"), "rb") as f:
                return self._send(200, f.read(), "text/html; charset=utf-8")
        if url.path == "/api/events":
            q = parse_qs(url.query)
            try:
                since = int(q.get("since", ["0"])[0])
            except ValueError:
                since = 0
            if q.get("epoch", [self.ui.epoch])[0] != self.ui.epoch:
                since = 0
            events, total = self.ui.snapshot(since)
            return self._send(200, {"events": events, "total": total,
                                    "epoch": self.ui.epoch, "busy": self.ui.busy,
                                    "reset": since == 0})
        if url.path == "/api/status":
            return self._send(200, self.ui.status())
        if url.path == "/api/sessions":
            return self._send(200, {"sessions": list_sessions(self.ui.cwd),
                                    "current": self.ui.session.id})
        return self._send(404, {"error": "not found"})

    def do_POST(self):
        body = self._json_body()
        if self.path == "/api/message":
            text = (body.get("text") or "").strip()
            if not text:
                return self._send(400, {"error": "text required"})
            if self.ui.busy:
                return self._send(409, {"error": "agent is busy"})
            self.ui.send(text)
            return self._send(200, {"ok": True})
        if self.path == "/api/approve":
            self.ui.resolve(body.get("id", ""), bool(body.get("allow")),
                            bool(body.get("always")))
            return self._send(200, {"ok": True})
        if self.path == "/api/stop":
            self.ui.stop()
            return self._send(200, {"ok": True})
        if self.path in ("/api/reset", "/api/new"):
            self.ui.new_session()
            return self._send(200, {"ok": True, "session": self.ui.session.id})
        if self.path == "/api/sessions/load":
            try:
                self.ui.load_session(str(body.get("id", "")))
            except ValueError as e:
                return self._send(400, {"error": str(e)})
            return self._send(200, {"ok": True})
        if self.path == "/api/settings":
            if "auto_approve" in body:
                self.ui.config.auto_approve = bool(body["auto_approve"])
            return self._send(200, self.ui.status())
        return self._send(404, {"error": "not found"})


def serve(cwd=".", port=8765):
    ui = HarnessUI(cwd)
    server = ThreadingHTTPServer(("127.0.0.1", port), lambda *a, **kw: Handler(*a, ui=ui, **kw))
    print(f"Harness UI on http://127.0.0.1:{port} (cwd: {ui.cwd})")
    server.serve_forever()
