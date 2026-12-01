/**
 * Hooks scoped to one agent, from its `hooks` frontmatter, run like Claude Code's command hooks:
 * the event as JSON on stdin; exit code 2 (or a JSON "block"/"deny" decision on stdout) blocks,
 * with stderr (or the reason) as feedback. PreToolUse can refuse a call, PostToolUse feeds back
 * after it, and Stop (run as SubagentStop) can make the agent keep going.
 */

import { spawn } from "node:child_process";
import { scrubbedEnv } from "../hostcore.ts";

export type HookSpec = Record<string, { matcher?: string; hooks?: { type?: string; command?: string; timeout?: number }[] }[]>;

// Claude Code's tool names for pi's, so matchers written for Claude Code work.
const CLAUDE_NAME: Record<string, string> = { bash: "Bash", read: "Read", edit: "Edit", write: "Write", grep: "Grep", find: "Glob", ls: "LS" };

function matches(matcher: string | undefined, tool: string) {
  if (!matcher || matcher === "*") return true;
  const names = [tool, CLAUDE_NAME[tool] ?? tool];
  try {
    const rx = new RegExp(`^(?:${matcher})$`);
    return names.some((n) => rx.test(n));
  } catch {
    return names.includes(matcher);
  }
}

function run(command: string, input: unknown, cwd: string, timeoutS = 60) {
  return new Promise<{ code: number; out: string; err: string }>((resolve) => {
    const p = spawn("sh", ["-c", command], { cwd, stdio: ["pipe", "pipe", "pipe"], env: { ...scrubbedEnv(), CLAUDE_PROJECT_DIR: cwd } });
    let out = "";
    let err = "";
    const timer = setTimeout(() => p.kill("SIGKILL"), timeoutS * 1000);
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("error", (e) => (clearTimeout(timer), resolve({ code: 1, out, err: String(e) })));
    p.on("close", (code) => (clearTimeout(timer), resolve({ code: code ?? 1, out, err })));
    p.stdin.end(JSON.stringify(input));
  });
}

/** Run the hooks for one event; returns the blocking feedback, if any hook blocked. */
export async function runHooks(spec: HookSpec | undefined, event: string, tool: string | undefined, payload: Record<string, unknown>, cwd: string) {
  const feedback: string[] = [];
  for (const group of spec?.[event] ?? []) {
    if (tool !== undefined && !matches(group.matcher, tool)) continue;
    for (const h of group.hooks ?? []) {
      if (h.type && h.type !== "command") continue;
      if (!h.command) continue;
      const r = await run(h.command, { hook_event_name: event === "Stop" ? "SubagentStop" : event, cwd, ...payload }, cwd, h.timeout);
      let json: any;
      try { json = r.out.trim() ? JSON.parse(r.out) : undefined; } catch {}
      const decision = json?.hookSpecificOutput?.permissionDecision ?? json?.decision;
      if (r.code === 2) feedback.push(r.err.trim() || `${event} hook blocked`);
      else if (decision === "block" || decision === "deny") feedback.push(String(json?.hookSpecificOutput?.permissionDecisionReason ?? json?.reason ?? `${event} hook blocked`));
    }
  }
  return feedback.length ? feedback.join("\n") : undefined;
}
