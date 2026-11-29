"""LLM providers. Stdlib-only HTTP via urllib, with a pluggable interface.

Both providers expose:
    complete(messages, tools) -> AssistantResponse
where messages is harness-format conversation history and tools is a list
of OpenAI-style tool schemas. AssistantResponse carries text plus a list of
tool calls (name, args, id).
"""

import json
import urllib.error
import urllib.request


class LLMError(Exception):
    pass


class ToolCall:
    def __init__(self, id, name, arguments):
        self.id = id
        self.name = name
        self.arguments = arguments


class AssistantResponse:
    def __init__(self, text, tool_calls):
        self.text = text
        self.tool_calls = tool_calls


class BaseProvider:
    def __init__(self, config):
        self.config = config

    def _post(self, url, headers, payload, timeout=120):
        req = urllib.request.Request(
            url, data=json.dumps(payload).encode(), headers=headers, method="POST"
        )
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return json.loads(resp.read().decode())
        except urllib.error.HTTPError as e:
            body = e.read().decode(errors="replace")[:500]
            raise LLMError(f"HTTP {e.code} from {url}: {body}") from e
        except urllib.error.URLError as e:
            raise LLMError(f"network error talking to {url}: {e.reason}") from e


class AnthropicProvider(BaseProvider):
    def complete(self, messages, tools):
        headers = {
            "x-api-key": self.config.api_key,
            "anthropic-version": "2023-06-01",
            "content-type": "application/json",
        }
        payload = {
            "model": self.config.model,
            "max_tokens": 8192,
            "system": _system_prompt(),
            "messages": [_to_anthropic_msg(m) for m in messages],
            "tools": [
                {
                    "name": t["name"],
                    "description": t["description"],
                    "input_schema": t["parameters"],
                }
                for t in tools
            ],
        }
        data = self._post(f"{self.config.base_url}/messages", headers, payload)
        text = "".join(b.get("text", "") for b in data.get("content", [])
                       if b.get("type") == "text")
        calls = [ToolCall(b["id"], b["name"], b.get("input", {}))
                 for b in data.get("content", []) if b.get("type") == "tool_use"]
        return AssistantResponse(text, calls)


class OpenAIProvider(BaseProvider):
    def complete(self, messages, tools):
        headers = {
            "Authorization": f"Bearer {self.config.api_key}",
            "content-type": "application/json",
        }
        payload = {
            "model": self.config.model,
            "messages": [{"role": "system", "content": _system_prompt()}]
            + [_to_openai_msg(m) for m in messages],
            "tools": [{"type": "function", "function": t} for t in tools],
        }
        data = self._post(f"{self.config.base_url}/chat/completions", headers, payload)
        choice = data["choices"][0]["message"]
        calls = []
        for c in choice.get("tool_calls") or []:
            fn = c.get("function", {})
            try:
                args = json.loads(fn.get("arguments") or "{}")
            except json.JSONDecodeError:
                args = {}
            calls.append(ToolCall(c.get("id", ""), fn.get("name", ""), args))
        return AssistantResponse(choice.get("content") or "", calls)


class MockProvider(BaseProvider):
    """Scripted provider for tests and offline demos: greps, then answers."""

    def __init__(self, config):
        super().__init__(config)
        self.turn = 0

    def complete(self, messages, tools):
        self.turn += 1
        if self.turn == 1:
            return AssistantResponse("", [
                ToolCall("t1", "bash", {"command": "echo mock-ok"}),
            ])
        return AssistantResponse(
            f"Done. Model: {self.config.model}, tools: {len(tools)}, "
            f"messages: {len(messages)}.", []
        )


PROVIDERS = {
    "anthropic": AnthropicProvider,
    "openai": OpenAIProvider,
    "mock": MockProvider,
}


def get_provider(config):
    cls = PROVIDERS.get(config.provider)
    if not cls:
        raise LLMError(f"unknown provider: {config.provider}")
    return cls(config)


def _system_prompt():
    return (
        "You are Harness, a terminal coding agent. You help the user with software "
        "tasks in their repository. Use the provided tools to inspect files, run "
        "commands, and make focused edits. Prefer the smallest correct change. "
        "Follow the project's conventions. Do not run destructive commands or "
        "expose secrets. When the task is done, reply with a concise summary."
    )


def _to_anthropic_msg(msg):
    if msg["role"] == "assistant":
        content = []
        if msg.get("text"):
            content.append({"type": "text", "text": msg["text"]})
        for call in msg.get("tool_calls", []):
            content.append({
                "type": "tool_use",
                "id": call["id"],
                "name": call["name"],
                "input": call["arguments"],
            })
        return {"role": "assistant", "content": content}
    if msg["role"] == "tool":
        return {
            "role": "user",
            "content": [{
                "type": "tool_result",
                "tool_use_id": msg["tool_call_id"],
                "content": msg["content"] if isinstance(msg["content"], str)
                else json.dumps(msg["content"]),
            }],
        }
    return {"role": "user", "content": msg["content"]}


def _to_openai_msg(msg):
    if msg["role"] == "assistant":
        out = {"role": "assistant", "content": msg.get("text") or ""}
        if msg.get("tool_calls"):
            out["tool_calls"] = [
                {"id": c["id"], "type": "function",
                 "function": {"name": c["name"],
                              "arguments": json.dumps(c["arguments"])}}
                for c in msg["tool_calls"]
            ]
        return out
    if msg["role"] == "tool":
        return {"role": "tool", "tool_call_id": msg["tool_call_id"],
                "content": str(msg["content"])}
    return {"role": "user", "content": msg["content"]}
