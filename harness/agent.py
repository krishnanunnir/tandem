"""The agent loop: user message -> LLM -> tool calls -> LLM -> ... -> answer."""

import time

from .llm import get_provider
from .tools import ToolContext, build_tools, execute


class Agent:
    def __init__(self, config, cwd, emit, approve):
        self.config = config
        self.cwd = cwd
        self.emit = emit
        self.approve = approve
        self.provider = get_provider(config)
        self.tools = build_tools()
        self.tool_map = {t.name: t for t in self.tools}
        self.messages = []
        self.cancelled = False

    def cancel(self):
        self.cancelled = True

    def run(self, user_text):
        self.cancelled = False
        self.messages.append({"role": "user", "content": user_text})
        for _ in range(self.config.max_iterations):
            if self.cancelled:
                self.emit({"type": "interrupted"})
                return
            response = self.provider.complete(
                self.messages, [t.schema() for t in self.tools]
            )
            if self.cancelled:
                self.emit({"type": "interrupted"})
                return
            if response.text:
                self.emit({"type": "assistant", "text": response.text})
            if not response.tool_calls:
                return
            self.messages.append({
                "role": "assistant",
                "text": response.text,
                "tool_calls": [
                    {"id": c.id, "name": c.name, "arguments": c.arguments}
                    for c in response.tool_calls
                ],
            })
            for call in response.tool_calls:
                if self.cancelled:
                    self._tool_result(call, "error: interrupted by the user", False)
                    continue
                self._run_tool(call)
        self.emit({"type": "assistant",
                   "text": "Stopped: reached the maximum number of tool iterations."})

    def _run_tool(self, call):
        tool = self.tool_map.get(call.name)
        if tool is None:
            self._tool_result(call, f"error: unknown tool {call.name}", False)
            return
        self.emit({"type": "tool_start", "id": call.id, "name": call.name,
                    "arguments": call.arguments})
        started = time.time()
        if tool.requires_approval and not self.config.auto_approve:
            detail = call.arguments.get("command") or call.arguments.get("path") or call.name
            if not self.approve(call.name, detail):
                self.emit({"type": "tool_denied", "id": call.id, "name": call.name})
                self._tool_result(call, "error: the user denied this action", False)
                return
        result, ok = execute(tool, call.arguments, self._ctx())
        self.emit({
            "type": "tool_end", "id": call.id, "name": call.name,
            "ok": ok, "duration_ms": int((time.time() - started) * 1000),
            "output": result,
        })
        self._tool_result(call, result, ok)

    def _tool_result(self, call, result, _ok):
        self.messages.append({
            "role": "tool", "tool_call_id": call.id, "name": call.name,
            "content": result,
        })

    def _ctx(self):
        return ToolContext(self.cwd, self.config.max_output_bytes, self.approve)
