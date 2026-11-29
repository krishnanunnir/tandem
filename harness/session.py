"""Session persistence: append-only JSONL transcripts under .harness/sessions."""

import json
import time
from pathlib import Path


class Session:
    def __init__(self, cwd):
        self.dir = Path(cwd) / ".harness" / "sessions"
        self.dir.mkdir(parents=True, exist_ok=True)
        self.path = self.dir / f"{int(time.time())}.jsonl"

    def log(self, event):
        event = dict(event)
        event["ts"] = time.time()
        with open(self.path, "a", encoding="utf-8") as f:
            f.write(json.dumps(event, ensure_ascii=False) + "\n")
