"""Session persistence: append-only JSONL transcripts under .harness/sessions."""

import json
import time
from pathlib import Path


class Session:
    def __init__(self, cwd, session_id=None):
        self.dir = Path(cwd) / ".harness" / "sessions"
        self.dir.mkdir(parents=True, exist_ok=True)
        self.id = session_id or f"{int(time.time() * 1000)}"
        self.path = self.dir / f"{self.id}.jsonl"

    def log(self, event):
        event = dict(event)
        event.setdefault("ts", time.time())
        with open(self.path, "a", encoding="utf-8") as f:
            f.write(json.dumps(event, ensure_ascii=False) + "\n")

    def read(self):
        return read_events(self.path)


def read_events(path):
    events = []
    try:
        with open(path, "r", encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    events.append(json.loads(line))
                except json.JSONDecodeError:
                    continue
    except OSError:
        pass
    return events


def list_sessions(cwd, limit=100):
    """Return recent sessions (newest first) with a title and timestamps."""
    root = Path(cwd) / ".harness" / "sessions"
    if not root.is_dir():
        return []
    out = []
    files = sorted(root.glob("*.jsonl"), key=lambda p: p.stat().st_mtime, reverse=True)
    for path in files[:limit]:
        title, count, first_ts = None, 0, None
        for ev in read_events(path):
            if first_ts is None:
                first_ts = ev.get("ts")
            if ev.get("type") == "user":
                count += 1
                if title is None:
                    title = ev.get("text", "")
        if title is None:
            continue
        out.append({
            "id": path.stem,
            "title": " ".join(title.split())[:80],
            "messages": count,
            "created": first_ts,
            "updated": path.stat().st_mtime,
        })
    return out


def rebuild_messages(events):
    """Reconstruct provider-neutral agent messages from logged UI events."""
    messages = []
    pending_text = ""
    current = None
    for ev in events:
        kind = ev.get("type")
        if kind == "user":
            pending_text, current = "", None
            messages.append({"role": "user", "content": ev.get("text", "")})
        elif kind == "assistant":
            if pending_text:
                messages.append({"role": "assistant", "text": pending_text, "tool_calls": []})
            pending_text = ev.get("text", "")
            current = None
        elif kind == "tool_start":
            if current is None:
                current = {"role": "assistant", "text": pending_text, "tool_calls": []}
                pending_text = ""
                messages.append(current)
            current["tool_calls"].append({
                "id": ev.get("id"), "name": ev.get("name"),
                "arguments": ev.get("arguments") or {},
            })
        elif kind in ("tool_end", "tool_denied"):
            content = ev.get("output") if kind == "tool_end" else "error: the user denied this action"
            messages.append({"role": "tool", "tool_call_id": ev.get("id"),
                             "name": ev.get("name"), "content": content or ""})
        elif kind == "idle":
            if pending_text:
                messages.append({"role": "assistant", "text": pending_text, "tool_calls": []})
            pending_text, current = "", None
    if pending_text:
        messages.append({"role": "assistant", "text": pending_text, "tool_calls": []})
    # Drop a trailing assistant-with-tool-calls whose results never arrived.
    ids_with_results = {m["tool_call_id"] for m in messages if m["role"] == "tool"}
    cleaned = []
    for m in messages:
        if m["role"] == "assistant" and m["tool_calls"]:
            m = dict(m, tool_calls=[c for c in m["tool_calls"] if c["id"] in ids_with_results])
            if not m["tool_calls"] and not m["text"]:
                continue
        cleaned.append(m)
    return cleaned
