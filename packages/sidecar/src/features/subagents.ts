/**
 * Delegation: subagents and the session orchestrator.
 *
 * - The `Agent` tool works like Claude Code's: one agent per call (several calls in
 *   one message run in parallel), a `subagent_type` picked from built-ins
 *   (general-purpose, Explore, Plan) and custom agents in `.claude/agents/*.md`
 *   (whose body is the agent's system prompt), an optional model,
 *   `run_in_background` and `isolation: "worktree"`. Each agent gets an id:
 *   SendMessage continues it with its context, TaskStop stops it.
 * - `orchestrate.start` runs user-defined worker sessions in parallel under the
 *   current session.
 *
 * Children go through the same permission guard as the parent, so approvals still
 * surface in the UI. Their sessions are persisted with the parent session as their
 * parent, so they appear nested in the sidebar.
 */

import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createAgentSession, createMcpExtension, createToolSearchExtension, DefaultResourceLoader, parseFrontmatter, SessionManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { ApiError, registerMethod } from "../api.ts";
import type { Params } from "../api.ts";
import type { App } from "../app.ts";
import { DEFAULT_TOOLS, trustedSkills } from "../host.ts";
import { claudeSkillDirs } from "./skills.ts";
import { PLAN_PROMPT } from "../guard.ts";
import type { Mode } from "../guard.ts";
import type { Host } from "../host.ts";
import { runHooks } from "./agent-hooks.ts";
import type { HookSpec } from "./agent-hooks.ts";
import { notify, settled } from "./children.ts";

const MAX_PARALLEL = 4;
const MAX_TASKS = 8;
const RESULT_CHARS = 20_000;
const READ_ONLY = ["read", "bash", "grep", "find", "ls"];

const GENERAL_PROMPT =
  "You are an agent that a lead agent started to carry out one task. Use the tools available to complete it fully: do what " +
  "was asked, nothing more and nothing less. When you are done, reply with a detailed write-up of what you found or changed.";
// Appended to every agent's own system prompt, like Claude Code's notes for agent threads.
const AGENT_NOTES =
  "Notes:\n- The lead agent sees only your final message, and the user does not see it at all, so put everything that matters in it.\n" +
  "- Give absolute file paths in your final message, and quote code only when the exact text matters.";
// Claude Code's limits and their environment overrides: agents nest up to 3 levels, and at most 20 run at once.
const envInt = (k: string, d: number) => (Number.parseInt(process.env[k] ?? "", 10) >= 1 ? Number.parseInt(process.env[k]!, 10) : d);
const maxDepth = () => envInt("CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH", 3);
const maxRunning = () => envInt("CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS", 20);

export interface AgentDef {
  name: string;
  description: string;
  /** Tool names; undefined means every tool. */
  tools?: string[];
  /** Removed first, before `tools` applies. */
  disallowedTools?: string[];
  model?: string;
  prompt?: string;
  /** Always run in the background. */
  background?: boolean;
  isolation?: "worktree";
  /** Stop after this many model turns, returning what it has. */
  maxTurns?: number;
  /** Leave out project instructions (CLAUDE.md / AGENTS.md). */
  omitClaudeMd?: boolean;
  effort?: "low" | "medium" | "high" | "xhigh" | "max";
  permissionMode?: "default" | "acceptEdits" | "auto" | "dontAsk" | "bypassPermissions" | "plan";
  /** Skills whose full text is put in the agent's context at start. */
  skills?: string[];
  /** Persistent memory directory scope. */
  memory?: "user" | "project" | "local";
  /** MCP servers: names of configured servers, or `{name: config}` inline definitions. */
  mcpServers?: (string | Record<string, any>)[];
  hooks?: HookSpec;
  color?: string;
  builtin?: boolean;
}

const BUILTIN: AgentDef[] = [
  { name: "general-purpose", builtin: true, description: "General-purpose agent for researching complex questions, searching for code, and executing multi-step tasks." },
  {
    name: "Explore",
    builtin: true,
    omitClaudeMd: true,
    description: "Fast read-only agent for exploring a codebase: finding files, searching code, answering questions about how it works. Cannot edit files.",
    tools: READ_ONLY,
    prompt: "You are a read-only search agent. Never create, edit or delete files, and run only commands that do not change anything. Report file paths with line numbers.",
  },
  {
    name: "Plan",
    builtin: true,
    omitClaudeMd: true,
    description: "Read-only software architect agent for designing implementation plans: returns step-by-step plans, the critical files, and trade-offs. Cannot edit files.",
    tools: READ_ONLY,
    prompt: "You are a software architect. Explore the code read-only (never change files) and return a step-by-step implementation plan naming the files to change and the trade-offs.",
  },
];

// Claude Code tool names in agent files, mapped to pi's.
const TOOL_ALIAS: Record<string, string> = { glob: "find", multiedit: "edit" };

// The Agent tool's own name in a tools list; pi's tools are lowercase.
const toolName = (t: string) => (/^(agent|task)$/i.test(t) ? "Agent" : TOOL_ALIAS[t.toLowerCase()] ?? t.toLowerCase());

/** Parse a Claude Code agent file: YAML frontmatter, then the system prompt. Unknown fields are ignored, as in Claude Code. */
export function parseAgentFile(text: string): AgentDef | undefined {
  if (!/^---\r?\n/.test(text)) return undefined;
  let fm: Record<string, any>;
  let body: string;
  try {
    ({ frontmatter: fm, body } = parseFrontmatter(text));
  } catch {
    return undefined;
  }
  const list = (v: unknown) => {
    const xs = Array.isArray(v) ? v.map(String) : typeof v === "string" ? v.split(",") : [];
    const out = xs.map((t) => t.trim()).filter(Boolean).map(toolName);
    return out.length ? out : undefined;
  };
  const name = typeof fm.name === "string" ? fm.name.trim() : "";
  const description = typeof fm.description === "string" ? fm.description.trim() : "";
  // Claude Code's name rules: required, at most 256 characters, no ":" and no leading "-".
  if (!name || name.length > 256 || name.includes(":") || name.startsWith("-") || !description) return undefined;
  const pick = <T extends string>(v: unknown, ok: readonly T[]) => (ok.includes(v as T) ? (v as T) : undefined);
  const maxTurns = Number(fm.maxTurns);
  return {
    name,
    description,
    tools: list(fm.tools),
    disallowedTools: list(fm.disallowedTools),
    model: typeof fm.model === "string" && fm.model ? fm.model : undefined,
    prompt: body.trim() || undefined,
    background: fm.background === true || undefined,
    isolation: fm.isolation === "worktree" ? "worktree" : undefined,
    maxTurns: Number.isInteger(maxTurns) && maxTurns > 0 ? maxTurns : undefined,
    omitClaudeMd: fm.omitClaudeMd === true || undefined,
    effort: pick(fm.effort, ["low", "medium", "high", "xhigh", "max"] as const),
    permissionMode: pick(fm.permissionMode === "manual" ? "default" : fm.permissionMode, ["default", "acceptEdits", "auto", "dontAsk", "bypassPermissions", "plan"] as const),
    skills: Array.isArray(fm.skills) ? fm.skills.map(String).slice(0, 32) : typeof fm.skills === "string" ? fm.skills.split(",").map((x: string) => x.trim()).filter(Boolean).slice(0, 32) : undefined,
    memory: pick(fm.memory, ["user", "project", "local"] as const),
    mcpServers: Array.isArray(fm.mcpServers) ? fm.mcpServers : undefined,
    hooks: fm.hooks && typeof fm.hooks === "object" ? fm.hooks : undefined,
    color: pick(fm.color, ["red", "blue", "green", "yellow", "purple", "orange", "pink", "cyan"] as const),
  };
}

function mdFiles(dir: string): string[] {
  try {
    return readdirSync(dir, { recursive: true }).map(String).filter((f) => f.endsWith(".md")).sort().map((f) => path.join(dir, f));
  } catch {
    return [];
  }
}

/**
 * Built-in agents, then user (~/.claude/agents) and, in a trusted project, project (.claude/agents) agents, scanned
 * recursively; later ones win, as in Claude Code. A `deny` setting for `Agent(<type>)` removes that type.
 */
export function agentTypes(host: Host): AgentDef[] {
  const byName = new Map(BUILTIN.map((a) => [a.name, a]));
  const dirs = [path.join(os.homedir(), ".claude", "agents")];
  if (host.projectTrusted) dirs.push(path.join(host.cwd, ".claude", "agents"));
  for (const dir of dirs) {
    for (const f of mdFiles(dir)) {
      try {
        const def = parseAgentFile(readFileSync(f, "utf8"));
        if (def) byName.set(def.name, def);
      } catch {}
    }
  }
  const denied = host.guard.policy?.tools ?? {};
  return [...byName.values()].filter((d) => denied[`Agent(${d.name})`] !== "deny");
}

/** "provider/id", or an alias like "sonnet" matched against the parent provider's models; "inherit" or nothing means the parent's. */
export function resolveModel(host: Host, want?: string): any {
  const pm: any = host.session.model;
  if (!want || want === "inherit") return pm;
  const [provider, ...rest] = want.split("/");
  if (rest.length) return host.modelRuntime.getModel(provider, rest.join("/")) ?? pm;
  const exact = pm && host.modelRuntime.getModel(pm.provider, want);
  if (exact) return exact;
  // shortcut: picks the lexically last id containing the alias (newest for claude-* ids); add an explicit alias table if a provider's ids sort differently.
  const ids = pm ? host.modelRuntime.getModels(pm.provider).filter((m: any) => m.id.includes(want.toLowerCase())) : [];
  return ids.sort((a: any, b: any) => a.id.localeCompare(b.id)).pop() ?? pm;
}

export interface ChildOptions {
  title: string;
  task: string;
  signal?: AbortSignal;
  /** Called with progress for streaming to the UI. */
  onProgress?: (p: { status: string; text: string; tools: number; sessionFile?: string }) => void;
  ephemeral?: boolean;
  def?: AgentDef;
  model?: any;
  /** Continue an earlier agent: its live session manager, or its file after a restart. */
  sessionManager?: any;
  sessionFile?: string;
  /** The live session, so messages can reach a running agent. */
  onSession?: (s: any) => void;
  /** Working directory (a worktree); defaults to the project. */
  cwd?: string;
  /** Extra tools (Agent, SendMessage, TaskStop for agents that may nest). */
  extraTools?: any[];
}

export interface ChildResult { text: string; sessionFile?: string; error?: string; tools: number; tokens: number; ms: number; sessionManager?: any }

// shortcut: auto has no classifier here and runs as default (ask); dontAsk asks nobody and refuses instead.
const PERMISSION_MODE: Record<NonNullable<AgentDef["permissionMode"]>, Mode> = { default: "ask", auto: "ask", dontAsk: "ask", acceptEdits: "acceptEdits", bypassPermissions: "bypass", plan: "plan" };

/** Claude Code's agent memory folders: user ~/.claude/agent-memory/<name>, project .claude/agent-memory/<name>, local .claude/agent-memory-local/<name>. */
export function agentMemoryDir(host: Host, def: AgentDef) {
  const base = def.memory === "user" ? path.join(os.homedir(), ".claude", "agent-memory") : path.join(host.cwd, ".claude", def.memory === "local" ? "agent-memory-local" : "agent-memory");
  const dir = path.join(base, def.name.replace(/[^\w.-]/g, "_"));
  mkdirSync(dir, { recursive: true });
  return dir;
}

function memoryPrompt(dir: string) {
  let index = "";
  try { index = readFileSync(path.join(dir, "MEMORY.md"), "utf8").split("\n").slice(0, 200).join("\n"); } catch {}
  return `# Persistent memory\nYou have a persistent memory directory at ${dir}. Read it for what you learned in earlier runs, and record what will help later ones ` +
    `(keep MEMORY.md as a short index, at most 200 lines, pointing to topic files).\n\nMEMORY.md:\n${index || "(empty)"}`;
}

/** The full text of the skills the agent preloads, as Claude Code injects them at startup. */
function preloadSkills(loader: any, def?: AgentDef) {
  if (!def?.skills?.length) return "";
  const all: any[] = loader.getSkills?.().skills ?? [];
  return def.skills.map((n) => all.find((s) => s.name === n && !s.disableModelInvocation)).filter(Boolean).map((s) => {
    try { return `<skill name="${s.name}">\n${readFileSync(s.filePath, "utf8")}\n</skill>`; } catch { return ""; }
  }).filter(Boolean).join("\n\n");
}

/** mcpServers: configured servers by name, plus inline `{name: config}` ones that exist only for this agent. */
export async function agentMcpConfig(host: Host, cwd: string, def: AgentDef) {
  const url = new URL("./extensions/mcp/config.js", import.meta.resolve("@earendil-works/pi-coding-agent"));
  const { loadMcpConfig } = await import(url.href);
  const names = def.mcpServers!.filter((x): x is string => typeof x === "string");
  const inline = def.mcpServers!.filter((x) => x && typeof x === "object").flatMap((x: any) => Object.entries(x).map(([name, config]) => ({ name, config, source: `agent ${def.name}`, scope: "extension" })));
  return () => {
    const base = loadMcpConfig({ agentDir: host.agentDir, cwd, projectTrusted: host.projectTrusted });
    return { ...base, servers: [...base.servers.filter((s: any) => names.includes(s.name)), ...inline] };
  };
}

/** Run one task to completion in a child pi session. Returns the child's final answer. */
export async function runChild(host: Host, o: ChildOptions): Promise<ChildResult> {
  const t0 = Date.now();
  const parent = host.session;
  const cwd = o.cwd ?? host.cwd;
  const resumed = !!(o.sessionManager || o.sessionFile);
  const sessionManager = o.sessionManager ?? (o.sessionFile
    ? SessionManager.open(o.sessionFile)
    : o.ephemeral || !parent.sessionFile
      ? SessionManager.inMemory(cwd)
      : SessionManager.create(cwd, undefined, { parentSession: parent.sessionFile }));
  const guard = host.guard;
  const def = o.def;
  // Like Claude Code, the agent's own prompt replaces the main one; pi still adds tools, project instructions and skills after it.
  const systemPrompt = `${def?.prompt ?? GENERAL_PROMPT}\n\n${AGENT_NOTES}`;
  const memoryDir = def?.memory && agentMemoryDir(host, def);
  // permissionMode applies unless the session itself runs with bypass or accept-edits, as in Claude Code.
  const pm = def?.permissionMode;
  const as = guard.mode === "bypass" || guard.mode === "acceptEdits" || !pm
    ? { agent: o.title }
    : { agent: o.title, mode: PERMISSION_MODE[pm], dontAsk: pm === "dontAsk" };
  const extensionFactories: any[] = [
    // Agents reach the same MCP servers as the session, or only the ones their mcpServers field names.
    def?.mcpServers ? createMcpExtension({ loadConfig: await agentMcpConfig(host, cwd, def) }) : createMcpExtension(),
    createToolSearchExtension(),
    {
      name: "harness-child-guard",
      hidden: true,
      factory: (pi: any) => {
        pi.on("tool_call", async (ev: any, ctx: any) => {
          const hook = await runHooks(def?.hooks, "PreToolUse", ev.toolName, { tool_name: ev.toolName, tool_input: ev.input ?? {} }, cwd);
          if (hook) return { block: true, reason: `Blocked by a PreToolUse hook: ${hook}` };
          return guard.check(ev.toolCallId, ev.toolName, ev.input ?? {}, ctx?.signal ?? o.signal, as);
        });
        if (def?.hooks?.PostToolUse) {
          pi.on("tool_result", async (ev: any) => {
            const hook = await runHooks(def.hooks, "PostToolUse", ev.toolName, { tool_name: ev.toolName, tool_input: ev.input ?? {}, tool_response: ev.content }, cwd);
            return hook ? { content: [...(ev.content ?? []), { type: "text", text: `PostToolUse hook feedback: ${hook}` }] } : undefined;
          });
        }
        pi.on("before_agent_start", async (ev: any) => {
          const add = [preloadSkills(resourceLoader, def), memoryDir ? memoryPrompt(memoryDir) : "", guard.mode === "plan" || as.mode === "plan" ? PLAN_PROMPT : ""].filter(Boolean).join("\n\n");
          return add ? { systemPrompt: `${ev.systemPrompt}\n\n${add}` } : undefined;
        });
      },
    },
  ];
  const resourceLoader: any = new DefaultResourceLoader({
    cwd,
    agentDir: host.agentDir,
    systemPromptOverride: () => systemPrompt,
    additionalSkillPaths: claudeSkillDirs(cwd),
    skillsOverride: (r: any) => trustedSkills(cwd, host.projectTrusted, r),
    ...(def?.omitClaudeMd ? { agentsFilesOverride: () => ({ agentsFiles: [] }) } : {}),
    extensionFactories,
  } as any);
  await resourceLoader.reload({ resolveProjectTrust: async () => host.state().trust.trusted } as any);
  // disallowedTools first, then the tools allowlist, as in Claude Code; memory turns on read, write and edit.
  const memTools = memoryDir ? ["read", "write", "edit"] : [];
  const allow = (n: string) => !def?.disallowedTools?.includes(n) && (!def?.tools || def.tools.includes(n) || memTools.includes(n));
  // An agent whose tools leave out Agent cannot nest (Explore and Plan, for one).
  const extra = allow("Agent") ? o.extraTools ?? [] : [];
  const sandboxed = host.sandboxedTools(cwd)?.filter((t: any) => allow(t.name));
  const builtins = sandboxed ? sandboxed.map((t: any) => t.name) : DEFAULT_TOOLS.filter(allow);
  // MCP tools: all of them unless a tools list names which (pi filters MCP only when the list has mcp__ entries).
  const mcp = def?.tools ? def.tools.filter((t) => t.startsWith("mcp__")) : ["mcp__*", "codemode", "tool_search", "list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"];
  const { session } = await createAgentSession({
    cwd,
    agentDir: host.agentDir,
    modelRuntime: host.modelRuntime,
    model: o.model ?? parent.model,
    thinkingLevel: def?.effort ?? parent.thinkingLevel,
    sessionManager,
    resourceLoader,
    // "mcp__none" matches nothing; it makes pi apply the allowlist to MCP tools, so an agent listing none gets none.
    tools: [...builtins, ...extra.map((t) => t.name), ...(mcp.length ? mcp : ["mcp__none"])],
    ...(def?.disallowedTools ? { excludeTools: def.disallowedTools } : {}),
    // Children use the same sandboxed tools (Rust core) as the parent when available.
    ...(sandboxed ? { noTools: "builtin", customTools: [...sandboxed, ...extra] } : { customTools: extra }),
  } as any);
  let tools = 0;
  try {
    await session.bindExtensions({});
    if (!resumed) session.setSessionName(`↳ ${o.title}`.slice(0, 120));
    o.onSession?.(session);
    let text = "";
    let turns = 0;
    let cut = false;
    const report = (status: string) => o.onProgress?.({ status, text: text.slice(-600), tools, sessionFile: session.sessionFile });
    const unsub = session.subscribe((ev: any) => {
      if (ev.type === "message_update" && ev.assistantMessageEvent?.type === "text_delta") text += ev.assistantMessageEvent.delta;
      else if (ev.type === "message_start" && ev.message?.role === "assistant") text = "";
      else if (ev.type === "tool_execution_start") (tools++, report("running"));
      // maxTurns: stop after that many model turns and return what the agent has so far.
      else if (ev.type === "turn_end" && o.def?.maxTurns && ++turns >= o.def.maxTurns && !cut) (cut = true, session.abort().catch(() => {}));
    });
    const onAbort = () => session.abort().catch(() => {});
    o.signal?.addEventListener("abort", onAbort, { once: true });
    report("running");
    await session.prompt(o.task);
    // Stop hooks run as SubagentStop: exit 2 sends their feedback back to the agent to keep going.
    for (let i = 0; def?.hooks?.Stop && i < 10 && !o.signal?.aborted && !cut; i++) {
      const hook = await runHooks(def.hooks, "Stop", undefined, { stop_hook_active: i > 0, last_assistant_message: session.getLastAssistantText() ?? "" }, cwd);
      if (!hook) break;
      await session.prompt(`Stop hook feedback: ${hook}`);
    }
    o.signal?.removeEventListener("abort", onAbort);
    unsub();
    const last: any = [...session.messages].reverse().find((m: any) => m.role === "assistant");
    const final = session.getLastAssistantText() || text;
    const aborted = o.signal?.aborted;
    // An API error ends the turn: return the partial output, as Claude Code does.
    const apiError = !aborted && !cut && last?.stopReason === "error" ? String(last.errorMessage ?? "unknown error") : undefined;
    report(aborted ? "stopped" : apiError ? "error" : "done");
    const tokens = session.getSessionStats().tokens.total;
    const body = apiError && !final ? `Agent terminated early due to an API error: ${apiError}` : cut ? `${final}\n\n(stopped at maxTurns ${o.def?.maxTurns}; SendMessage continues it)` : final;
    return { text: body || "(no reply)", sessionFile: session.sessionFile, error: aborted ? "stopped" : apiError, tools, tokens, ms: Date.now() - t0, sessionManager };
  } catch (err: any) {
    o.onProgress?.({ status: "error", text: String(err?.message ?? err), tools, sessionFile: session.sessionFile });
    return { text: "", sessionFile: session.sessionFile, error: String(err?.message ?? err), tools, tokens: 0, ms: Date.now() - t0 };
  } finally {
    o.onSession?.(undefined);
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

// --------------------------------------------------------------- worktrees

export interface Worktree { path: string; branch: string; base: string }

function git(cwd: string, args: string[]) {
  return new Promise<string>((resolve, reject) => {
    execFile("git", args, { cwd, timeout: 30_000 }, (err, out, errOut) => (err ? reject(new Error(String(errOut || err.message).trim())) : resolve(out.trim())));
  });
}

/** A new worktree of the default branch under .claude/worktrees/<name>, on branch worktree-<name> (Claude Code's layout). */
export async function makeWorktree(cwd: string, name: string): Promise<Worktree> {
  const root = await git(cwd, ["rev-parse", "--show-toplevel"]).catch(() => {
    throw new Error('isolation "worktree" needs a git repository with at least one commit');
  });
  // Claude Code bases worktrees on the default branch (origin/HEAD), falling back to HEAD.
  const ref = await git(root, ["symbolic-ref", "-q", "--short", "refs/remotes/origin/HEAD"]).catch(() => "");
  const base = await git(root, ["rev-parse", ref || "HEAD"]);
  const dir = path.join(root, ".claude", "worktrees");
  mkdirSync(dir, { recursive: true });
  // Keep the worktrees out of the project's own git status.
  if (!existsSync(path.join(dir, ".gitignore"))) writeFileSync(path.join(dir, ".gitignore"), "*\n");
  const wt = { path: path.join(dir, name), branch: `worktree-${name}`, base };
  await git(root, ["worktree", "add", "-q", "-b", wt.branch, wt.path, base]);
  return wt;
}

/** Remove a worktree and its branch when nothing changed there; returns whether it was removed. */
export async function dropWorktreeIfClean(wt: Worktree): Promise<boolean> {
  if (!existsSync(wt.path)) return true;
  const dirty = await git(wt.path, ["status", "--porcelain"]).catch(() => "?");
  const head = await git(wt.path, ["rev-parse", "HEAD"]).catch(() => "");
  if (dirty || (wt.base && head !== wt.base) || !wt.base) return false;
  const root = path.dirname(path.dirname(path.dirname(wt.path)));
  await git(root, ["worktree", "remove", "--force", wt.path]).catch(() => {});
  await git(root, ["branch", "-D", wt.branch]).catch(() => {});
  return !existsSync(wt.path);
}

// ------------------------------------------------------------------ agents

export const AGENT_TOOLS = ["Agent", "subagent"];

interface Agent {
  id: string;
  /** Who started it: the session's host id, or the agent id of a nesting agent. */
  parentId: string;
  /** 1 for agents the session starts, 2 for theirs, and so on. */
  depth: number;
  /** The session (host id) at the top of the chain; the concurrency limit is per session. */
  root: string;
  /** Stopped with TaskStop; it can no longer be messaged. */
  cancelled?: boolean;
  description: string;
  type: string;
  sessionFile?: string;
  sessionManager?: any;
  /** Its worktree, while it has changes there. */
  worktree?: Worktree;
  /** Set while it runs. */
  ac?: AbortController;
  session?: any;
}

const agents = new Map<string, Agent>();

/** Who agents report to: the session itself, or an agent that started agents of its own. */
interface Scope {
  owner: string;
  root: string;
  depth: number;
  deliver: (note: string, wake: boolean) => void;
}

const sessionScope = (host: Host): Scope => ({
  owner: host.id,
  root: host.id,
  depth: 0,
  deliver: (note, wake) => (notify(host, note, { wake }), settled(host)),
});

/** A nesting agent gets its agents' notes while it runs; after it finishes they go to the session. */
const agentScope = (host: Host, a: Agent): Scope => ({
  owner: a.id,
  root: a.root,
  depth: a.depth,
  deliver: (note, wake) => (a.ac && a.session ? a.session.followUp(note).catch(() => sessionScope(host).deliver(note, wake)) : sessionScope(host).deliver(note, wake)),
});

/** Agents this host started: live ones, and ones from its transcript (so they resume after a restart). */
function findAgent(host: Host, id: string, owner = host.id): Agent | undefined {
  const live = agents.get(id);
  if (live) return live.parentId === owner ? live : undefined;
  if (owner !== host.id) return undefined;
  for (const e of host.session.sessionManager.getEntries() as any[]) {
    const d = e.type === "message" && e.message?.role === "toolResult" && AGENT_TOOLS.includes(e.message.toolName) ? e.message.details ?? {} : {};
    if (d.agentId === id && d.sessionFile && existsSync(d.sessionFile)) {
      const a: Agent = { id, parentId: host.id, root: host.id, depth: 1, description: d.description ?? "Agent", type: d.subagentType ?? "general-purpose", sessionFile: d.sessionFile, worktree: d.worktreePath && existsSync(d.worktreePath) ? { path: d.worktreePath, branch: d.worktreeBranch, base: "" } : undefined };
      agents.set(id, a);
      return a;
    }
  }
  return undefined;
}

export const runningAgents = (parentId: string) => [...agents.values()].filter((a) => a.parentId === parentId && a.ac).length;

export function agentInfo(host: Host) {
  return [...agents.values()].filter((a) => a.parentId === host.id).map((a) => ({ id: a.id, kind: "agent", title: a.description, type: a.type, status: a.ac ? "running" : "completed", sessionFile: a.sessionFile }));
}

const usage = (r: ChildResult) => `<usage>subagent_tokens: ${r.tokens}\ntool_uses: ${r.tools}\nduration_ms: ${r.ms}</usage>`;
const worktreeLine = (a: Agent) => (a.worktree ? `\nworktreePath: ${a.worktree.path}\nworktreeBranch: ${a.worktree.branch}` : "");

/**
 * Run (or continue) an agent. Foreground runs return its result; background runs
 * return at once and post a <task-notification> to the parent when done.
 */
async function runAgent(host: Host, scope: Scope, a: Agent, prompt: string, o: { def: AgentDef; model?: any; signal?: AbortSignal; background: boolean; toolCallId: string; onUpdate?: any; isolate?: boolean }) {
  if (o.isolate && !a.worktree) {
    try {
      a.worktree = await makeWorktree(host.cwd, `agent-${a.id}`);
    } catch (e: any) {
      agents.delete(a.id);
      return { content: [{ type: "text", text: `error: ${e?.message ?? e}` }], details: {}, isError: true };
    }
  }
  const ac = new AbortController();
  a.ac = ac;
  // A foreground agent stops with the parent's tool call; a background one only with TaskStop.
  if (!o.background) o.signal?.addEventListener("abort", () => ac.abort(), { once: true });
  const run = runChild(host, {
    title: a.description,
    task: prompt,
    signal: ac.signal,
    def: o.def,
    model: o.model,
    sessionFile: a.sessionFile,
    sessionManager: a.sessionManager,
    cwd: a.worktree?.path,
    // Like Claude Code, agents may start agents of their own, up to MAX_DEPTH levels.
    extraTools: a.depth < maxDepth() ? [agentTool(host, agentScope(host, a)), ...agentMessageTools(host, agentScope(host, a))] : [],
    onSession: (s) => (a.session = s),
    onProgress: (p) => {
      if (p.sessionFile) a.sessionFile = p.sessionFile;
      host.emit({ t: "subagent", id: a.id, parentToolCallId: o.toolCallId, title: a.description, color: o.def.color, status: p.status, text: p.text, tools: p.tools, sessionFile: p.sessionFile });
      if (!o.background) o.onUpdate?.({ content: [{ type: "text", text: `${p.status} (${p.tools} tool uses)` }], details: {} });
    },
  }).then((r) => {
    a.ac = undefined;
    if (r.sessionFile) a.sessionFile = r.sessionFile;
    a.sessionManager = r.sessionManager ?? a.sessionManager;
    host.emit({ t: "sessions_changed" });
    return r;
  }).then(async (r) => {
    // Like Claude Code: an unchanged worktree is removed; one with changes is kept and reported.
    if (a.worktree && await dropWorktreeIfClean(a.worktree)) a.worktree = undefined;
    return r;
  });
  if (o.background) {
    run.then((r) => {
      const status = r.error ? (r.error === "stopped" ? "killed" : "failed") : "completed";
      scope.deliver(`<task-notification>\n<task-id>${a.id}</task-id>\n<status>${status}</status>\n<summary>Agent "${a.description}" ${status}${r.error && r.error !== "stopped" ? `: ${r.error}` : ""}</summary>\n` +
        `<result>${r.text.slice(0, RESULT_CHARS)}</result>${worktreeLine(a)}\n${usage(r)}\n</task-notification>`, status !== "killed");
    });
    return { content: [{ type: "text", text: `Async agent launched successfully.\nagentId: ${a.id} (use SendMessage with to: '${a.id}', summary: '<5-10 word recap>' to send it more work, TaskStop to stop it)\nYou will be notified when it completes. Do not duplicate its work; work on something else or end your turn.` }], details: details(a) };
  }
  const r = await run;
  if (!scope.depth) settled(host);
  const body = `${r.error ? `(${r.error}) ` : ""}${r.text}`.slice(0, RESULT_CHARS);
  return {
    content: [{ type: "text", text: `${body}\n\nagentId: ${a.id} (use SendMessage with to: '${a.id}', summary: '<5-10 word recap>' to continue this agent)${worktreeLine(a)}\n${usage(r)}` }],
    details: details(a),
    ...(r.error && r.error !== "stopped" ? { isError: true } : {}),
  };
}

const details = (a: Agent) => ({ agentId: a.id, description: a.description, subagentType: a.type, sessionFile: a.sessionFile, sessions: a.sessionFile ?? "", worktreePath: a.worktree?.path, worktreeBranch: a.worktree?.branch });

/** SendMessage to an agent: a running one gets it at its next tool round; a finished one resumes in the background. */
export async function sendToAgent(host: Host, id: string, text: string, scope = sessionScope(host)) {
  const a = findAgent(host, id, scope.owner);
  if (!a) return undefined;
  if (a.cancelled) throw new Error(`Agent ${id} was cancelled with TaskStop and cannot be continued; start a new agent instead.`);
  if (a.ac) {
    if (!a.session) return "The agent is starting; try again in a moment.";
    await a.session.steer(text);
    return `Message queued for agent ${id}; it will see it at its next tool round.`;
  }
  const def = agentTypes(host).find((d) => d.name === a.type) ?? BUILTIN[0];
  await runAgent(host, scope, a, text, { def, model: resolveModel(host, def.model), background: true, toolCallId: `send:${id}`, isolate: !!a.worktree });
  return `Resumed agent ${id} in the background with your message. You will be notified when it completes.`;
}

export function stopAgent(host: Host, id: string, owner = host.id) {
  const a = findAgent(host, id, owner);
  if (!a) return undefined;
  if (!a.ac) throw new Error(`agent ${id} is not running`);
  a.cancelled = true;
  a.ac.abort();
  return `Stopped agent ${id}.`;
}

export function agentTool(host: Host, scope = sessionScope(host)) {
  const types = agentTypes(host);
  const list = types.map((t) => `- ${t.name}: ${t.description} (Tools: ${t.tools ? t.tools.join(", ") : "*"})`).join("\n");
  return {
    name: "Agent",
    label: "Agent",
    description:
      "Launch a new agent to handle a complex, multi-step task on its own, with a fresh context window. Use it for independent " +
      "research or changes that would bloat your context (e.g. 'find every caller of X', 'update the docs for Y'). To run several " +
      "agents in parallel, call this tool several times in one message. The agent sees only `prompt`, so make it complete; it " +
      "returns one final report, which the user does not see, so relay what matters. With run_in_background the call returns at " +
      "once and you are notified when the agent finishes. isolation: \"worktree\" runs it in a temporary git worktree, removed " +
      "afterwards if the agent changed nothing (otherwise its path and branch are in the result). Each result has an agentId: " +
      `SendMessage continues that agent with its context, TaskStop stops it.\n\nAvailable agent types (subagent_type):\n${list}`,
    promptSnippet: "Agent: launch an agent (Explore, Plan, general-purpose, custom) with its own context; several calls run in parallel",
    parameters: Type.Object({
      description: Type.String({ description: "A short (3-5 word) description of the task" }),
      prompt: Type.String({ description: "The task for the agent to perform" }),
      subagent_type: Type.Optional(Type.String({ description: "The type of agent to use (default general-purpose)" })),
      model: Type.Optional(Type.String({ description: "Model override: an alias such as sonnet, opus or haiku, provider/model id, or inherit" })),
      run_in_background: Type.Optional(Type.Boolean({ description: "Run in the background; you are notified when it completes" })),
      isolation: Type.Optional(Type.Literal("worktree", { description: "Run in a temporary git worktree, an isolated copy of the repository" })),
    }),
    async execute(toolCallId: string, params: any, signal: AbortSignal | undefined, onUpdate: any) {
      const prompt = String(params.prompt ?? "").trim();
      if (!prompt) return { content: [{ type: "text", text: "error: prompt required" }], details: {}, isError: true };
      const want = String(params.subagent_type || "general-purpose");
      const def = agentTypes(host).find((t) => t.name === want);
      if (!def) return { content: [{ type: "text", text: `error: unknown subagent_type "${want}". Available: ${agentTypes(host).map((t) => t.name).join(", ")}` }], details: {}, isError: true };
      if ([...agents.values()].filter((x) => x.ac && x.root === scope.root).length >= maxRunning()) {
        return { content: [{ type: "text", text: `error: Concurrent subagent limit reached (${maxRunning()} running). Wait for one to finish or stop one with TaskStop.` }], details: {}, isError: true };
      }
      const description = String(params.description || prompt).trim().slice(0, 80);
      const a: Agent = { id: `a${randomBytes(8).toString("hex")}`, parentId: scope.owner, root: scope.root, depth: scope.depth + 1, description, type: def.name };
      agents.set(a.id, a);
      // Claude Code: custom agents started by the session run in the background unless the call says otherwise; background: true always does.
      const background = def.background || (params.run_in_background ?? (!def.builtin && !scope.depth));
      return runAgent(host, scope, a, prompt, { def, model: resolveModel(host, params.model || def.model), signal, background: !!background, toolCallId, onUpdate, isolate: params.isolation === "worktree" || def.isolation === "worktree" });
    },
  };
}

/** SendMessage and TaskStop for an agent that started agents of its own (sessions have the full set in children.ts). */
function agentMessageTools(host: Host, scope: Scope) {
  const res = (text: string, isError = false) => ({ content: [{ type: "text", text }], details: {}, ...(isError ? { isError } : {}) });
  return [
    {
      name: "SendMessage",
      label: "Send message",
      description: "Send a message to an agent you started (its agentId). A running agent sees it at its next tool round; a finished one resumes in the background with its context, and you are notified when it completes.",
      parameters: Type.Object({ to: Type.String({ description: "agentId" }), message: Type.String(), summary: Type.Optional(Type.String({ description: "A 5-10 word recap of the message" })) }),
      async execute(_id: string, p: any) {
        try {
          const r = await sendToAgent(host, String(p.to ?? ""), String(p.message ?? ""), scope);
          return r ? res(r) : res(`error: no agent ${p.to}`, true);
        } catch (e: any) {
          return res(`error: ${e?.message ?? e}`, true);
        }
      },
    },
    {
      name: "TaskStop",
      label: "Stop task",
      description: "Stop a running agent you started, by its agentId.",
      parameters: Type.Object({ task_id: Type.String() }),
      async execute(_id: string, p: any) {
        try {
          const r = stopAgent(host, String(p.task_id ?? ""), scope.owner);
          return r ? res(r) : res(`error: no agent ${p.task_id}`, true);
        } catch (e: any) {
          return res(`error: ${e?.message ?? e}`, true);
        }
      },
    },
  ];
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
