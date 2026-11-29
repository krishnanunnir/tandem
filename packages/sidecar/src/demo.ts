/**
 * Offline demo model: a scripted, streaming fake provider (pi-ai's faux
 * provider) so the whole app can be tried and tested without an API key.
 */

import { fauxAssistantMessage, fauxProvider, fauxText, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";

function lastUserIndex(messages: any[]) {
  for (let i = messages.length - 1; i >= 0; i--) if (messages[i]?.role === "user") return i;
  return -1;
}

function userText(m: any): string {
  if (!m) return "";
  return typeof m.content === "string" ? m.content : (m.content ?? []).map((b: any) => b.text ?? "").join(" ");
}

export function installDemo(rt: ModelRuntime, opts: { tokensPerSecond?: number } = {}) {
  const faux = fauxProvider({
    provider: "demo",
    api: "demo",
    models: [{ id: "demo-sonnet", name: "Demo (offline)", reasoning: true, contextWindow: 200_000, maxTokens: 16_000 }],
    tokensPerSecond: opts.tokensPerSecond ?? 220,
  });
  const respond = (context: any) => {
    const messages = context.messages ?? [];
    const u = lastUserIndex(messages);
    const ask = userText(messages[u]).toLowerCase();
    const step = messages.slice(u + 1).filter((m: any) => m.role === "toolResult").length;
    const denied = messages.slice(u + 1).some((m: any) => m.role === "toolResult" && m.isError && /declined|denied|plan mode/i.test(JSON.stringify(m.content)));

    if (denied) {
      return fauxAssistantMessage("Understood — I stopped there and didn't make that change. Tell me how you'd like to proceed.");
    }
    if (/^(hi|hello|hey)\b/.test(ask)) {
      return fauxAssistantMessage([fauxText("Hi! I'm running on the **offline demo model**. Ask me to explore or change something and I'll show you how tools, diffs and approvals work.")]);
    }
    if (step === 0) {
      return fauxAssistantMessage([
        fauxThinking("The user wants me to work in this project. I should look around first: list the top level, then search for TODO markers so I know where to focus."),
        fauxText("I'll start by getting the lay of the land."),
        fauxToolCall("ls", { path: "." }),
        fauxToolCall("grep", { pattern: "TODO", path: "." }),
      ], { stopReason: "toolUse" });
    }
    if (step === 2) {
      return fauxAssistantMessage([
        fauxText("Now I'll record what I found in a notes file."),
        fauxToolCall("write", {
          path: "HARNESS_NOTES.md",
          content: "# Project notes\n\n- Explored the top-level layout\n- Searched for TODO markers\n- Next: pick one TODO and fix it with a test\n",
        }),
      ], { stopReason: "toolUse" });
    }
    if (step === 3) {
      return fauxAssistantMessage([
        fauxText("Let me double-check the result."),
        fauxToolCall("bash", { command: "wc -l HARNESS_NOTES.md && git status --short 2>/dev/null | head -5" }),
      ], { stopReason: "toolUse" });
    }
    return fauxAssistantMessage([
      fauxText(
        "Done. Here's a summary of what I did:\n\n" +
        "### Steps\n1. Listed the project root\n2. Searched for `TODO` markers\n3. Wrote **`HARNESS_NOTES.md`** with findings\n4. Verified it with a quick shell command\n\n" +
        "```bash\nwc -l HARNESS_NOTES.md\n```\n\n" +
        "| Tool | Purpose |\n|---|---|\n| `ls` | layout |\n| `grep` | find TODOs |\n| `write` | save notes |\n| `bash` | verify |\n\n" +
        "Want me to pick one of the TODOs and fix it?",
      ),
    ]);
  };
  // Enough scripted steps for a long demo session; each call recomputes from context.
  faux.setResponses(Array.from({ length: 500 }, () => respond));
  rt.registerNativeProvider(faux.provider);
  return { provider: "demo", id: "demo-sonnet" };
}
