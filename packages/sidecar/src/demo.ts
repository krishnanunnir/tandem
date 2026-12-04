/**
 * Offline demo model: a scripted, streaming fake provider (pi-ai's faux
 * provider) so the whole app can be tried and tested without an API key.
 */

import { fauxAssistantMessage, fauxProvider, fauxText, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { fallbackTitle } from "./host.ts";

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
    const rawAsk = userText(messages[u]);
    const ask = rawAsk.toLowerCase();
    // Auto-naming request from Host.autoName(): return a crisp 4-5 word title instead of the scripted demo turn.
    const isNaming =
      (typeof context.systemPrompt === "string" && context.systemPrompt.includes("You name coding sessions")) ||
      rawAsk.startsWith("What the user asked in this session:");
    if (isNaming) {
      const digest = rawAsk.replace(/^What the user asked in this session:\s*/i, "").trim();
      const lower = digest.toLowerCase();
      const titled =
        /\bdiagram\b/.test(lower) ? "Create project flow diagram"
        : /\breviewer\b/.test(lower) ? "Run reviewer agent notes"
        : /\b(agents?|delegate)\b/.test(lower) ? "Delegate tasks to agents"
        : /\bsession\b/.test(lower) ? "Tidy project docs session"
        : fallbackTitle(digest) || "Explore project workspace";
      return fauxAssistantMessage(titled);
    }
    const step = messages.slice(u + 1).filter((m: any) => m.role === "toolResult").length;
    const denied = messages.slice(u + 1).some((m: any) => m.role === "toolResult" && m.isError && /declined|denied|plan mode/i.test(JSON.stringify(m.content)));

    if (denied) {
      return fauxAssistantMessage("Understood — I stopped there and didn't make that change. Tell me how you'd like to proceed.");
    }
    // Agents: the lead delegates, each agent runs this same script on its own prompt.
    if (ask.startsWith("demo-agent:")) {
      return step === 0
        ? fauxAssistantMessage([fauxToolCall("ls", { path: "." })], { stopReason: "toolUse" })
        : fauxAssistantMessage("Listed the project root; nothing else needed. Report done.");
    }
    if (ask.startsWith("demo-write:")) {
      return step === 0
        ? fauxAssistantMessage([fauxToolCall("write", { path: "AGENT_NOTES.md", content: "# Notes from an agent\n" })], { stopReason: "toolUse" })
        : fauxAssistantMessage("Tried to write AGENT_NOTES.md; see the tool result for whether it was allowed.");
    }
    if (/\breviewer\b/.test(ask) && !/<task-notification>/.test(ask)) {
      return step === 0
        ? fauxAssistantMessage([fauxToolCall("Agent", { description: "Write review notes", prompt: "demo-write: record notes", subagent_type: "reviewer", run_in_background: false })], { stopReason: "toolUse" })
        : fauxAssistantMessage("The reviewer agent reported back.");
    }
    if (/<task-notification>|<child-session/.test(ask)) {
      return fauxAssistantMessage("The background agent finished and reported back; its result is in the notification above.");
    }
    if (/\bsession\b/.test(ask)) {
      return step === 0
        ? fauxAssistantMessage([fauxToolCall("start_session", { title: "Tidy the docs", prompt: "demo-agent: tidy the docs folder", initiation: "offer" })], { stopReason: "toolUse" })
        : fauxAssistantMessage("Done: see the tool result above for what happened to the session offer.");
    }
    if (/\b(agents?|delegate)\b/.test(ask)) {
      return step === 0
        ? fauxAssistantMessage([
          fauxText("I'll hand this to two agents: one in the foreground and one in the background."),
          fauxToolCall("Agent", { description: "Explore the layout", prompt: "demo-agent: list the project root", subagent_type: "Explore" }),
          fauxToolCall("Agent", { description: "Background survey", prompt: "demo-agent: survey in the background", run_in_background: true }),
        ], { stopReason: "toolUse" })
        : fauxAssistantMessage("The Explore agent reported back; the background agent will notify me when it is done.");
    }
    if (/\bdiagram\b/.test(ask)) {
      const mark = '<svg width="96" height="96" viewBox="0 0 64 64">\n  <rect width="64" height="64" rx="14" fill="#14161a"/>\n  <path d="M16 20 L32 48 L48 20" fill="none" stroke="#ff7a45" stroke-width="7" stroke-linecap="round" stroke-linejoin="round"/>\n</svg>';
      return step === 0
        ? fauxAssistantMessage([fauxToolCall("write", { path: "demo-mark.svg", content: mark + "\n" })], { stopReason: "toolUse" })
        : fauxAssistantMessage(
            "An SVG inline:\n\n```svg\n" + mark + "\n```\n\nA flow as Mermaid:\n\n```mermaid\nflowchart LR\n  A[Prompt] --> B{Tool call?}\n  B -- yes --> C[Run tool] --> A\n  B -- no --> D[Reply]\n```\n\n" +
            "And the file I just wrote: ![V mark](demo-mark.svg)",
          );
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
          path: "NOTES.md",
          content: "# Project notes\n\n- Explored the top-level layout\n- Searched for TODO markers\n- Next: pick one TODO and fix it with a test\n",
        }),
      ], { stopReason: "toolUse" });
    }
    if (step === 3) {
      return fauxAssistantMessage([
        fauxText("Let me double-check the result."),
        fauxToolCall("bash", { command: "wc -l NOTES.md && git status --short 2>/dev/null | head -5", description: "Count note lines and list changed files" }),
      ], { stopReason: "toolUse" });
    }
    return fauxAssistantMessage([
      fauxText(
        "Done. Here's a summary of what I did:\n\n" +
        "### Steps\n1. Listed the project root\n2. Searched for `TODO` markers\n3. Wrote **`NOTES.md`** with findings\n4. Verified it with a quick shell command\n\n" +
        "```bash\nwc -l NOTES.md\n```\n\n" +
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
