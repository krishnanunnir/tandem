"""Terminal UI for Harness: a chat REPL over the agent loop."""

import os
import sys

from .agent import Agent
from .config import load_config
from .session import Session

PROMPT = "harness> "


def _cli_approve(name, detail):
    try:
        answer = input(f"  allow {name}: {detail[:120]}? [y/N] ")
    except (EOFError, KeyboardInterrupt):
        return False
    return answer.strip().lower() in ("y", "yes")


def _emit(event):
    if event["type"] == "assistant":
        print(f"\n{event['text']}\n")
    elif event["type"] == "tool_start":
        print(f"  [{event['name']}] {event['arguments']}")
    elif event["type"] == "tool_end":
        status = "ok" if event["ok"] else "failed"
        print(f"  [{event['name']}] {status} ({event['duration_ms']}ms)")
    elif event["type"] == "tool_denied":
        print(f"  [{event['name']}] denied")


def main(argv=None):
    config = load_config()
    argv = list(sys.argv[1:] if argv is None else argv)
    if argv[:1] == ["ui"] or (not argv and os.environ.get("HARNESS_UI")):
        if config.provider != "mock" and not config.api_key:
            print("error: set ANTHROPIC_API_KEY (or OPENAI_API_KEY with "
                  "HARNESS_PROVIDER=openai) first.", file=sys.stderr)
            return 1
        from .server import serve
        serve(".", int(os.environ.get("HARNESS_UI_PORT", "8765")))
        return 0
    if argv:
        cwd = argv[0]
        query = " ".join(argv[1:]) or None
    else:
        cwd = "."
        query = None

    session = Session(cwd)
    agent = Agent(config, cwd, _emit, _cli_approve)

    if query:
        agent.run(query)
        return 0

    print("Harness - terminal coding agent. Commands: /exit /clear /model /ui")
    while True:
        try:
            line = input(PROMPT).strip()
        except (EOFError, KeyboardInterrupt):
            print()
            return 0
        if not line:
            continue
        if line in ("/exit", "/quit"):
            return 0
        if line == "/clear":
            agent.messages = []
            print("(context cleared)")
            continue
        if line == "/model":
            print(f"provider={config.provider} model={config.model}")
            continue
        if line == "/ui":
            from .server import serve
            import threading
            import socket
            s = socket.socket()
            s.bind(("127.0.0.1", 0))
            port = s.getsockname()[1]
            s.close()
            threading.Thread(target=serve, args=(cwd, port), daemon=True).start()
            print(f"UI: http://127.0.0.1:{port}")
            continue
        session.log({"type": "user", "text": line})
        try:
            agent.emit = session.log
            agent.run(line)
        finally:
            agent.emit = _emit


if __name__ == "__main__":
    sys.exit(main())
