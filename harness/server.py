"""Loopback web UI: a threaded stdlib HTTP server serving a light static
frontend plus a small JSON API for chat and tool approvals.

Bound to 127.0.0.1 only. The agent runs in a worker thread; the browser
polls GET /api/events?since=<n> for incremental updates (cheap for
low-power devices like a Raspberry Pi).
"""

import json
import os
import queue
import threading
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from .agent import Agent
from .config import load_config
from .session import Session

WEB_DIR = os.path.join(os.path.dirname(__file__), "web")


class HarnessUI:
    def __init__(self, cwd):
        self.config = load_config()
        self.cwd = os.path.abspath(cwd)
        self.session = Session(self.cwd)
        self.lock = threading.Lock()
        self.events = []
        self.pending = {}
        self.agent = None
        self._error = None

    def start_agent(self):
        self.agent = Agent(self.config, self.cwd, self._emit, self._approve)

    def _emit(self, event):
        with self.lock:
            self.events.append(event)
        self.session.log(event)

    def _approve(self, name, detail):
        uid = uuid.uuid4().hex
        ev = threading.Event()
        self.pending[uid] = ev
        self._emit({"type": "approval_request", "id": uid, "name": name, "detail": detail})
        ev.wait()
        return getattr(ev, "allowed", False)

    def resolve(self, uid, allowed):
        ev = self.pending.pop(uid, None)
        if ev is not None:
            ev.allowed = allowed
            ev.set()
            self._emit({"type": "approval_result", "id": uid, "allowed": allowed})

    def send(self, text):
        if self.agent is None:
            self.start_agent()
        self._emit({"type": "user", "text": text})

        def work():
            try:
                self.agent.run(text)
            except Exception as e:
                self._error = str(e)
                self._emit({"type": "error", "text": str(e)})
            finally:
                self._emit({"type": "idle"})

        threading.Thread(target=work, daemon=True).start()

    def snapshot(self, since):
        with self.lock:
            return self.events[since:], len(self.events)


class Handler(BaseHTTPRequestHandler):
    server_version = "HarnessUI/0.1"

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
        return json.loads(self.rfile.read(length) or b"{}")

    def do_GET(self):
        if self.path in ("/", "/index.html"):
            with open(os.path.join(WEB_DIR, "index.html"), "rb") as f:
                return self._send(200, f.read(), "text/html; charset=utf-8")
        if self.path.startswith("/api/events"):
            since = 0
            if "since=" in self.path:
                try:
                    since = int(self.path.split("since=")[1].split("&")[0])
                except ValueError:
                    pass
            events, total = self.ui.snapshot(since)
            return self._send(200, {"events": events, "total": total})
        if self.path == "/api/status":
            return self._send(200, {
                "provider": self.ui.config.provider,
                "model": self.ui.config.model,
                "cwd": self.ui.cwd,
            })
        return self._send(404, {"error": "not found"})

    def do_POST(self):
        if self.path == "/api/message":
            body = self._json_body()
            text = (body.get("text") or "").strip()
            if not text:
                return self._send(400, {"error": "text required"})
            self.ui.send(text)
            return self._send(200, {"ok": True})
        if self.path == "/api/approve":
            body = self._json_body()
            self.ui.resolve(body.get("id", ""), bool(body.get("allow")))
            return self._send(200, {"ok": True})
        if self.path == "/api/reset":
            with self.ui.lock:
                self.ui.events = []
            if self.ui.agent:
                self.ui.agent.messages = []
            return self._send(200, {"ok": True})
        return self._send(404, {"error": "not found"})


def serve(cwd=".", port=8765):
    ui = HarnessUI(cwd)
    server = ThreadingHTTPServer(("127.0.0.1", port), lambda *a, **kw: Handler(*a, ui=ui, **kw))
    print(f"Harness UI on http://127.0.0.1:{port} (cwd: {ui.cwd})")
    server.serve_forever()
