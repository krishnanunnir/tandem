/**
 * Delegation: subagents and the session orchestrator.
 *
 * - The `subagent` tool lets the model hand focused tasks to child agents, each
 *   in its own pi session (own context window), optionally several in parallel.
 * - `orchestrate.start` runs user-defined worker sessions in parallel under the
 *   current session.
 *
 * Children use the parent's model and go through the same permission guard,
 * so approvals still surface in the UI. Child sessions are persisted with the
 * parent session as their parent, so they appear nested in the sidebar.
 */

import { randomUUID } from "node:crypto";
import { createAgentSession, DefaultResourceLoader, SessionManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { ApiError, registerMethod } from "../api.ts";
import type { Params } from "../api.ts";
import type { App } from "../app.ts";
import { DEFAULT_TOOLS } from "../host.ts";
import type { Host } from "../host.ts";

const MAX_PARALLEL = 4;
const MAX_TASKS = 8;

export interface ChildOptions {
  title: string;
  task: string;
  signal?: AbortSignal;
  /** Called with progress for streaming to the UI. */
  onProgress?: (p: { status: string; text: string; tools: number; sessionFile?: string }) => void;
  ephemeral?: boolean;
}

/** Run one task to completion in a child pi session. Returns the child's final answer. */
export async function runChild(host: Host, o: ChildOptions): Promise<{ text: string; sessionFile?: string; error?: string }> {
  const parent = host.session;
  const sessionManager = o.ephemeral || !parent.sessionFile
    ? SessionManager.inMemory(host.cwd)
    : SessionManager.create(host.cwd, undefined, { parentSession: parent.sessionFile });
  const guard = host.guard;
  const resourceLoader = new DefaultResourceLoader({
    cwd: host.cwd,
    agentDir: host.agentDir,
    extensionFactories: [{
      name: "harness-child-guard",
      hidden: true,
      factory: (pi: any) => {
        pi.on("tool_call", async (ev: any, ctx: any) => guard.check(ev.toolCallId, ev.toolName, ev.input ?? {}, ctx?.signal ?? o.signal));
      },
    }],
  } as any);
  await resourceLoader.reload({ resolveProjectTrust: async () => host.state().trust.trusted } as any);
  const { session } = await createAgentSession({
    cwd: host.cwd,
    agentDir: host.agentDir,
    modelRuntime: host.modelRuntime,
    model: parent.model,
    thinkingLevel: parent.thinkingLevel,
    sessionManager,
    resourceLoader,
    // Children use the same sandboxed tools (Rust core) as the parent when available.
    ...(host.sandboxedTools() ? { noTools: "builtin", customTools: host.sandboxedTools() } : { tools: DEFAULT_TOOLS }),
  } as any);
  try {
    await session.bindExtensions({});
    session.setSessionName(`↳ ${o.title}`.slice(0, 120));
    let text = "";
    let tools = 0;
    const report = (status: string) => o.onProgress?.({ status, text: text.slice(-600), tools, sessionFile: session.sessionFile });
    const unsub = session.subscribe((ev: any) => {
      if (ev.type === "message_update" && ev.assistantMessageEvent?.type === "text_delta") text += ev.assistantMessageEvent.delta;
      else if (ev.type === "message_start" && ev.message?.role === "assistant") text = "";
      else if (ev.type === "tool_execution_start") (tools++, report("running"));
    });
    const onAbort = () => session.abort().catch(() => {});
    o.signal?.addEventListener("abort", onAbort, { once: true });
    report("running");
    await session.prompt(
      `You are a focused sub-agent working for a lead agent.\n\nTask: ${o.task}\n\n` +
      "Work only on this task. Use tools to investigate and act. When done, reply with a concise report of what you found or changed (files, key facts, open issues). The lead agent only sees your final reply.",
    );
    o.signal?.removeEventListener("abort", onAbort);
    unsub();
    const final = session.getLastAssistantText() ?? text;
    const aborted = o.signal?.aborted;
    report(aborted ? "stopped" : "done");
    return { text: final || "(no reply)", sessionFile: session.sessionFile, error: aborted ? "stopped" : undefined };
  } catch (err: any) {
    o.onProgress?.({ status: "error", text: String(err?.message ?? err), tools: 0, sessionFile: session.sessionFile });
    return { text: "", sessionFile: session.sessionFile, error: String(err?.message ?? err) };
  } finally {
    session.dispose();
  }
}

async function pool<T, R>(items: T[], limit: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  }));
  return out;
}

export function subagentTool(host: Host) {
  return {
    name: "subagent",
    label: "Subagent",
    description:
      "Delegate focused work to sub-agents, each with its own fresh context window. Use for independent research or changes " +
      "that would bloat your context (e.g. 'find every caller of X', 'update the docs for Y'). Pass `task` for one sub-agent, " +
      `or \`tasks\` (up to ${MAX_TASKS}) to run several in parallel. You receive each sub-agent's final report.`,
    promptSnippet: "subagent: delegate independent tasks to parallel sub-agents with their own context",
    parameters: Type.Object({
      task: Type.Optional(Type.String({ description: "Task for a single sub-agent" })),
      title: Type.Optional(Type.String({ description: "Short title for the single task" })),
      tasks: Type.Optional(Type.Array(Type.Object({ title: Type.String(), task: Type.String() }), { description: "Several tasks to run in parallel" })),
    }),
    async execute(toolCallId: string, params: any, signal: AbortSignal | undefined, onUpdate: any) {
      const list: { title: string; task: string }[] = Array.isArray(params.tasks) && params.tasks.length
        ? params.tasks.slice(0, MAX_TASKS)
        : params.task ? [{ title: params.title || params.task.slice(0, 60), task: params.task }] : [];
      if (!list.length) return { content: [{ type: "text", text: "error: provide `task` or `tasks`" }], details: {}, isError: true };
      const progress = list.map((t) => ({ title: t.title, status: "queued", tools: 0 }));
      const results = await pool(list, MAX_PARALLEL, async (t, i) => {
        const id = `${toolCallId}:${i}`;
        return runChild(host, {
          title: t.title,
          task: t.task,
          signal,
          onProgress: (p) => {
            progress[i] = { title: t.title, status: p.status, tools: p.tools };
            host.emit({ t: "subagent", id, parentToolCallId: toolCallId, title: t.title, status: p.status, text: p.text, tools: p.tools, sessionFile: p.sessionFile });
            onUpdate?.({ content: [{ type: "text", text: progress.map((x) => `${x.status === "done" ? "✓" : x.status === "error" ? "✗" : "…"} ${x.title} (${x.tools} tools)`).join("\n") }], details: {} });
          },
        });
      });
      const text = results.map((r, i) => `## ${list[i].title}\n${r.error ? `(${r.error}) ` : ""}${r.text}`.slice(0, 20_000)).join("\n\n");
      host.emit({ t: "sessions_changed" });
      return { content: [{ type: "text", text }], details: { sessions: results.map((r) => r.sessionFile).filter(Boolean).join("\n") } };
    },
  };
}

// --------------------------------------------------------------- orchestrator

const runs = new Map<string, AbortController>();
const host = (p: Params, app: App) => app.host(typeof p.projectId === "string" ? p.projectId : undefined);

export function registerSubagents() {
  registerMethod("orchestrate.start", async (p, app) => {
    const h = await host(p, app);
    const objective = typeof p.objective === "string" ? p.objective.trim() : "";
    const workers = Array.isArray(p.workers)
      ? p.workers.map((w: any) => ({ title: String(w?.title ?? "").trim().slice(0, 80), task: String(w?.task ?? "").trim() })).filter((w: any) => w.task).slice(0, MAX_TASKS)
      : [];
    if (!workers.length) throw new ApiError("bad_request", "at least one worker task required");
    const runId = randomUUID().slice(0, 8);
    const ac = new AbortController();
    runs.set(runId, ac);
    workers.forEach((w: any, i: number) => (w.title ||= `Worker ${i + 1}`));
    workers.forEach((w: any, i: number) => h.emit({ t: "worker", runId, id: `${runId}:${i}`, title: w.title, status: "queued" }));
    pool(workers, MAX_PARALLEL, (w: any, i) =>
      runChild(h, {
        title: w.title,
        task: objective ? `Overall objective: ${objective}\n\nYour part: ${w.task}` : w.task,
        signal: ac.signal,
        // Terminal statuses are emitted below, together with the summary.
        onProgress: (pr) => pr.status === "running" && h.emit({ t: "worker", runId, id: `${runId}:${i}`, title: w.title, status: pr.status, tools: pr.tools, text: pr.text, sessionFile: pr.sessionFile }),
      }).then((r) => {
        h.emit({ t: "worker", runId, id: `${runId}:${i}`, title: w.title, status: r.error ? (r.error === "stopped" ? "stopped" : "error") : "done", summary: r.text.slice(0, 4000), sessionFile: r.sessionFile });
        return r;
      }),
    ).finally(() => {
      runs.delete(runId);
      h.emit({ t: "sessions_changed" });
    });
    return { runId };
  });
  registerMethod("orchestrate.stop", (p) => {
    const ac = runs.get(String(p.runId ?? ""));
    ac?.abort();
    return { ok: !!ac };
  });
}
