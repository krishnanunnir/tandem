/**
 * Workspace host: owns one pi agent runtime for a project folder, installs
 * the permission guard, and turns pi's event stream into a compact wire
 * format for the browser.
 */

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { Type } from "typebox";
import {
  createAgentSessionFromServices,
  createBashToolDefinition,
  createAgentSessionRuntime,
  createAgentSessionServices,
  getAgentDir,
  ModelRuntime,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import type { AgentSession, AgentSessionRuntime } from "@earendil-works/pi-coding-agent";
import { Guard, PLAN_PROMPT, realResolve } from "./guard.ts";
import type { Policy } from "./guard.ts";
import type { ApprovalRequest, Decision, Mode } from "./guard.ts";
import type { Store } from "./store.ts";
import { ApiError, samePath } from "./api.ts";
import { writeFileAtomic } from "./fsutil.ts";
import { run, SKIP_DIRS } from "./features/workspace.ts";
import { createSandboxedToolDefinitions, createSandboxedToolOptions, findHostCoreBinary, HostCore } from "./hostcore.ts";
import { UiBroker } from "./uibroker.ts";

/**
 * bash with an optional `description`: a few words the UI shows as the command's title ("Run the test suite"), as
 * Claude Code does. pi's bash reads only `command` and `timeout`, so the extra argument is ignored when it runs.
 */
function describedBash(def: any) {
  return {
    ...def,
    parameters: Type.Object({
      ...def.parameters.properties,
      description: Type.Optional(
        Type.String({ description: "What this command does, in 4-6 words of active voice, e.g. \"List files in src\" or \"Run unit tests\". Shown to the user as the command's title." }),
      ),
    }),
  };
}

/** pi's built-in tools; the read-only ones spare the agent from shelling out to ls/grep. */
export const DEFAULT_TOOLS = ["read", "bash", "edit", "write", "grep", "find", "ls"];

/** Project-supplied pi resources that require a trust decision before loading. */
export function projectResources(cwd: string): string[] {
  const found: string[] = [];
  const pi = path.join(cwd, ".pi");
  for (const f of ["settings.json", "mcp.json", "extensions", "skills", "prompts", "themes", "SYSTEM.md", "APPEND_SYSTEM.md"]) {
    if (fs.existsSync(path.join(pi, f))) found.push(".pi/" + f);
  }
  if (fs.existsSync(path.join(cwd, ".claude", "skills"))) found.push(".claude/skills");
  for (let dir = cwd; ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, ".agents", "skills"))) {
      found.push(path.relative(cwd, path.join(dir, ".agents", "skills")) || ".agents/skills");
      break;
    }
    if (path.dirname(dir) === dir) break;
  }
  return found;
}

/** Drops the project's .claude/skills until the project is trusted (pi gates its own project skills itself). */
export function trustedSkills(cwd: string, trusted: boolean, r: { skills: any[]; diagnostics: any[] }) {
  const dir = path.join(path.resolve(cwd), ".claude") + path.sep;
  return trusted ? r : { ...r, skills: r.skills.filter((s) => !path.resolve(s.filePath).startsWith(dir)) };
}

export const HARNESS_DIR = process.env.HARNESS_HOME || path.join(os.homedir(), ".harness");

export interface HostOptions {
  cwd: string;
  agentDir?: string;
  /** Skip startup network requests (model catalog refresh). */
  offline?: boolean;
  /** Trust project-local pi resources (.pi/extensions, skills, settings). */
  trustProject?: boolean;
  /** Folderless chat workspace ("No folder"). */
  scratch?: boolean;
  /** Called before the first session is created, e.g. to register a demo provider. */
  setupModels?: (rt: ModelRuntime) => Promise<{ provider: string; id: string } | void> | { provider: string; id: string } | void;
  /** Keep sessions in memory only (tests). */
  ephemeral?: boolean;
  /** Session file of the parent session; the new session links to it (child sessions). */
  parentSession?: string;
  /** Open this existing session file instead of starting a new session (resuming a child session). */
  sessionFile?: string;
  /** Start from this session manager (a fork) instead of opening or creating one. */
  sessionManager?: any;
  /** Share one model/credential runtime across projects. */
  modelRuntime?: ModelRuntime;
  /** Stable id used to tag events when several projects are open. */
  id?: string;
  /** App store for session flags (pinned / archived). */
  store?: Store;
  /** Feature modules (MCP, subagents, sandboxed tools…). */
  features?: HostFeatures;
  /** Global per-tool permission overrides. */
  policy?: Policy;
  /** Use the Rust host core when its binary is available (default true). */
  useCore?: boolean;
  /** Strip secret-looking variables from shell commands' environment (default true). */
  scrubEnv?: boolean;
}

export interface HostFeatures {
  extensionFactories?: (host: Host) => any[];
  customTools?: (host: Host) => any[];
  resources?: (host: Host) => { skills?: string[]; prompts?: string[]; extensions?: string[]; themes?: string[]; defaultTools?: string[] };
  /** Extra fields merged into State. */
  state?: (host: Host) => Record<string, unknown>;
}

export type WireEvent = Record<string, unknown> & { t: string };

const MAX_TEXT = 60_000;
const clip = (s: string, n = MAX_TEXT) => (s.length > n ? s.slice(0, n) + `\n… [${s.length - n} more characters]` : s);

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((b: any) => (b?.type === "text" ? b.text : b?.type === "image" ? "[image]" : ""))
    .filter(Boolean)
    .join("\n");
}

const MAX_TITLE_WORDS = 5;
const DANGLING_END = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "for", "from", "in", "into",
  "is", "it", "of", "on", "or", "that", "the", "these", "this", "those", "to",
  "was", "were", "which", "with", "about", "after", "before",
]);
const TITLE_PREFIX = /^(?:session\s+title|title|name|summary|topic)\s*[:\-–—]\s*/i;
const WRAP_LEFT = /^[\s"'`“”‘’*#_>•\-–—]+/;
const WRAP_RIGHT = /[\s"'`“”‘’*#_.,:;!?—–-]+$/;
const FILLER_START = /^(?:(?:hey|hi|hello|please|pls|can\s+you|could\s+you|would\s+you|will\s+you|help\s+me(?:\s+to)?|i\s+want\s+to|i\s+need\s+to|i'?d\s+like\s+to|i\s+would\s+like\s+to|let'?s)\b[\s,:\-–—]*)+/i;

/**
 * Normalize a model reply (or raw prompt snippet) into a crisp 4–5 word sidebar title:
 * strips `<think>` blocks, labels ("Title:"), quotes/markdown, trailing punctuation,
 * and dangling connector words when clipped.
 */
export function cleanTitle(raw: string): string {
  const noThink = raw.replace(/<think>[\s\S]*?<\/think>/gi, "").replace(/<think>[\s\S]*$/i, "");
  const firstLine = noThink.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? "";
  let line = firstLine.replace(/^\d+[.)]\s+/, "").replace(WRAP_LEFT, "");
  line = line.replace(TITLE_PREFIX, "").replace(WRAP_LEFT, "").replace(WRAP_RIGHT, "");
  if (!line) return "";
  const all = line.split(/\s+/).filter(Boolean);
  const clipped = all.length > MAX_TITLE_WORDS;
  const words = all.slice(0, MAX_TITLE_WORDS);
  while (words.length > 2) {
    const tail = words[words.length - 1].replace(/[.,:;!?—–-]+$/, "");
    if ((clipped || words.length > 3) && DANGLING_END.has(tail.toLowerCase())) words.pop();
    else break;
  }
  let out = words.join(" ").replace(WRAP_RIGHT, "").trim();
  if (out.length > 60) {
    const cut = out.slice(0, 60);
    const sp = cut.lastIndexOf(" ");
    out = (sp > 20 ? cut.slice(0, sp) : cut).replace(WRAP_RIGHT, "").trim();
  }
  return out;
}

/**
 * Short 4–5 word fallback title derived from a session's first user message while unnamed.
 * Never returns pi's synthetic "(no messages)" placeholder or a full sentence.
 */
export function fallbackTitle(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "(no messages)") return "";
  const cmd = skillCommand(trimmed);
  const cleaned = cmd
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/https?:\/\/\S+/g, " ")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean) ?? "";
  if (!cleaned) return "";
  const stripped = cleaned.replace(FILLER_START, "").trim();
  const base = stripped.split(/\s+/).filter(Boolean).length >= 2 ? stripped : cleaned;
  let title = cleanTitle(base);
  if (title && /^[a-z][a-z0-9]*(\s|$)/.test(title)) title = title[0].toUpperCase() + title.slice(1);
  return title;
}

function slimDetails(details: any): any {
  if (!details || typeof details !== "object") return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(details)) {
    if (typeof v === "string") out[k] = clip(v, 40_000);
    else if (typeof v === "number" || typeof v === "boolean") out[k] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

/** A skill the user ran shows as they typed it, `/name args`, not as the instructions pi put in its place. */
export function skillCommand(text: string) {
  const name = /^<skill name="([^"]+)" location="[^"]*">\n/.exec(text)?.[1];
  if (!name) return text;
  const end = text.indexOf("\n</skill>");
  const args = end < 0 ? "" : text.slice(end + 9).trim();
  return `/${name}${args ? " " + args : ""}`;
}

/** Convert a pi AgentMessage into the small shape the UI renders. */
export function wireMessage(m: any): Record<string, unknown> | undefined {
  switch (m?.role) {
    case "user":
      return { role: "user", text: skillCommand(textOf(m.content)), images: Array.isArray(m.content) ? m.content.filter((b: any) => b.type === "image").length : 0, ts: m.timestamp };
    case "assistant":
      return {
        role: "assistant",
        ts: m.timestamp,
        model: m.model,
        provider: m.provider,
        stop: m.stopReason,
        error: m.errorMessage,
        usage: m.usage ? { input: m.usage.input, output: m.usage.output, cost: m.usage.cost?.total } : undefined,
        blocks: (m.content ?? []).map((b: any) =>
          b.type === "text" ? { k: "text", text: b.text }
          : b.type === "thinking" ? { k: "thinking", text: b.thinking ?? "", redacted: !!b.redacted }
          : b.type === "toolCall" ? { k: "tool", id: b.id, name: b.name, args: b.arguments ?? {} }
          : { k: "other" }),
      };
    case "toolResult":
      return { role: "toolResult", id: m.toolCallId, name: m.toolName, isError: !!m.isError, text: clip(textOf(m.content)), details: slimDetails(m.details), ts: m.timestamp };
    case "bashExecution":
      return { role: "bash", command: m.command, output: clip(m.output ?? ""), exitCode: m.exitCode, cancelled: m.cancelled, excluded: !!m.excludeFromContext, ts: m.timestamp };
    case "compactionSummary":
      return { role: "compaction", summary: m.summary, tokensBefore: m.tokensBefore, ts: m.timestamp };
    case "branchSummary":
      return { role: "branch", summary: m.summary, ts: m.timestamp };
    case "custom":
      return m.display ? { role: "custom", customType: m.customType, text: textOf(m.content), ts: m.timestamp } : undefined;
    default:
      return undefined;
  }
}

/** git output, or "" on any failure (no repo, no commits). */
const git = (cwd: string, args: string[]) => run(cwd, "git", args).then((r) => (r.code ? "" : r.out.trim()));

export function createModelRuntime(agentDir: string, network: boolean, credentials?: any) {
  return ModelRuntime.create({
    ...(credentials ? { credentials } : { authPath: path.join(agentDir, "auth.json") }),
    modelsPath: path.join(agentDir, "models.json"),
    allowModelNetwork: network,
  });
}

export class Host {
  readonly cwd: string;
  readonly id: string;
  readonly agentDir: string;
  readonly guard: Guard;
  readonly ui: UiBroker;
  /** Unfiltered extensions discovered on the last resource load (so disabled extensions remain toggleable). */
  discoveredExtensions: any[] = [];
  /** Resolved image file paths successfully opened via `read` in this session (lets the UI preview approved outside-project images). */
  readonly readImagePaths = new Set<string>();
  private toolArgs = new Map<string, any>();
  runtime!: AgentSessionRuntime;
  /** Rust host core for this project (policy, sandboxed file/shell ops, audit), if available. */
  core?: HostCore;
  modelRuntime!: ModelRuntime;
  private opts: HostOptions;
  private listeners = new Set<(ev: WireEvent) => void>();
  private unsubscribe?: () => void;
  private msgSeq = 0;
  private liveId: string | null = null;
  private branch = "";
  private trustResources: string[] = [];
  private trustNeeded = false;
  private trusted: boolean;
  /** Readable while the session is still being created (state() is not). */
  get projectTrusted() { return this.trusted; }
  get isBusy() { return this.running || !!this.session?.isStreaming; }
  get sessionFilePath() { return this.session?.sessionFile; }
  get sessionName() { return this.session?.sessionName; }
  lastError: string | null = null;
  /** True from the moment a prompt is accepted until pi settles (covers pi's async start). */
  private running = false;
  /** Auto-naming state per bound session: bounded retries, no overlap, cancelled on switch/dispose. */
  private autoNamed = false;
  private autoNaming = false;
  private autoNameTries = 0;
  private autoNameAbort?: AbortController;

  constructor(opts: HostOptions) {
    this.opts = opts;
    this.cwd = path.resolve(opts.cwd);
    this.id = opts.id ?? "default";
    this.agentDir = opts.agentDir ?? getAgentDir();
    this.guard = new Guard(this.cwd, path.join(HARNESS_DIR, "permissions.json"), opts.policy);
    this.ui = new UiBroker((ev) => this.emit(ev));
    this.trusted = !!opts.trustProject || this.savedTrust().includes(this.guard.root);
    this.trustResources = projectResources(this.cwd);
    this.trustNeeded = this.trustResources.length > 0;
    this.guard.onRequest = (req) => this.emit({ t: "approval", req: { ...req } });
    this.guard.onResolved = (id, d) => this.emit({ t: "approval_done", id, allow: d.allow });
    this.guard.onModeChange = () => this.emit({ t: "state", state: this.state() });
  }

  get session(): AgentSession {
    return this.runtime.session;
  }

  static async create(opts: HostOptions): Promise<Host> {
    const host = new Host(opts);
    await host.init();
    return host;
  }

  private savedTrust(): string[] {
    try {
      return JSON.parse(fs.readFileSync(path.join(HARNESS_DIR, "trust.json"), "utf8"))?.trusted ?? [];
    } catch {
      return [];
    }
  }

  async refreshBranch(emitIfChanged = false) {
    const next = await git(this.cwd, ["symbolic-ref", "--short", "-q", "HEAD"]) || (await git(this.cwd, ["rev-parse", "--short", "HEAD"]));
    if (next !== this.branch) {
      this.branch = next;
      if (emitIfChanged && this.runtime) this.emit({ t: "state", state: this.state() });
    }
  }

  private async init() {
    const branchP = this.refreshBranch(false);
    this.modelRuntime = this.opts.modelRuntime ?? await createModelRuntime(this.agentDir, !this.opts.offline);
    await this.startCore();
    const preferred = await this.opts.setupModels?.(this.modelRuntime);
    const guard = this.guard;
    const host = this;
    const agentDir = this.agentDir;
    const modelRuntime = this.modelRuntime;

    const factory = async ({ cwd, sessionManager, sessionStartEvent }: any) => {
      const features = host.opts.features;
      const res = features?.resources?.(host) ?? {};
      const services = await createAgentSessionServices({
        cwd,
        agentDir,
        modelRuntime,
        resourceLoaderOptions: {
          additionalSkillPaths: res.skills,
          skillsOverride: (r: any) => trustedSkills(cwd, host.trusted, r),
          extensionsOverride: (r: any) => {
            host.discoveredExtensions = [...(r?.extensions ?? [])];
            const disabled: string[] = (host.opts.store?.data?.settings?.plugins as any)?.disabled ?? [];
            if (!disabled.length) return r;
            const disabledSet = new Set(disabled.map((p) => path.resolve(p)));
            return {
              ...r,
              extensions: (r.extensions ?? []).filter((e: any) => !e?.path || !disabledSet.has(path.resolve(e.path))),
            };
          },
          additionalPromptTemplatePaths: res.prompts,
          additionalExtensionPaths: res.extensions,
          additionalThemePaths: res.themes,
          extensionFactories: [...(features?.extensionFactories?.(host) ?? []), {
            name: "harness",
            hidden: true,
            factory: (pi: any) => {
              pi.on("tool_call", async (ev: any, ctx: any) => guard.check(ev.toolCallId, ev.toolName, ev.input ?? {}, ctx?.signal));
              pi.on("before_agent_start", async (ev: any) => (guard.mode === "plan" ? { systemPrompt: ev.systemPrompt + PLAN_PROMPT } : undefined));
            },
          }],
        },
        resourceLoaderReloadOptions: {
          resolveProjectTrust: async () => host.trusted,
        },
      } as any);
      let model: any;
      if (preferred) model = modelRuntime.getModel(preferred.provider, preferred.id);
      // A custom tool replaces the built-in of the same name, so bash gets its description argument either way.
      const base: any[] | undefined = host.sandboxedTools();
      const tools = base?.map((t) => (t.name === "bash" ? describedBash(t) : t));
      const created = await createAgentSessionFromServices({
        services,
        sessionManager,
        sessionStartEvent,
        ...(tools ? { noTools: "builtin" as const } : {}),
        customTools: [...(tools ?? [describedBash(createBashToolDefinition(cwd))]), ...(features?.customTools?.(host) ?? [])],
        ...(model ? { model } : {}),
      });
      return { ...created, services, diagnostics: services.diagnostics };
    };

    const sessionManager = this.opts.sessionManager ?? (this.opts.ephemeral
      ? SessionManager.inMemory(this.cwd)
      : this.opts.sessionFile
        ? SessionManager.open(this.opts.sessionFile)
        : SessionManager.create(this.cwd, undefined, this.opts.parentSession ? { parentSession: this.opts.parentSession } : undefined));
    this.runtime = await createAgentSessionRuntime(factory as any, { cwd: this.cwd, agentDir, sessionManager });
    this.runtime.setBeforeSessionInvalidate(() => {
      this.guard.cancelAll();
      this.ui.cancelAll();
    });
    await branchP;
    await this.bind();
  }

  private async startCore() {
    const bin = this.opts.useCore === false || process.env.HARNESS_NO_CORE ? undefined : findHostCoreBinary();
    if (!bin) return;
    try {
      this.core = await HostCore.start(bin, {
        root: this.cwd,
        rulesFile: path.join(HARNESS_DIR, "permissions.json"),
        // Same global `{ "tools": {...} }` file as Policy; the core reloads it when it changes.
        policyFile: this.opts.policy?.file ?? path.join(HARNESS_DIR, "policy.json"),
        auditDir: path.join(HARNESS_DIR, "audit"),
        scrubEnv: this.opts.scrubEnv ?? true,
      });
      this.guard.core = this.core as any;
    } catch (err: any) {
      console.error(`harness: host core unavailable, using in-process policy and tools (${err?.message ?? err})`);
      this.core = undefined;
    }
  }

  /** pi's built-in tools with every file and shell operation routed through the Rust core. */
  sandboxedTools(cwd = this.cwd): any[] | undefined {
    if (!this.core) return undefined;
    const options = createSandboxedToolOptions(this.core, { allowOutside: (p) => this.guard.allowsOutside(p) });
    return createSandboxedToolDefinitions(cwd, options);
  }

  /** (Re)subscribe to the active session after creation or replacement. */
  private async bind() {
    this.unsubscribe?.();
    this.autoNameAbort?.abort();
    this.autoNameAbort = undefined;
    this.ui.cancelAll();
    this.ui.clearTransientState();
    const s = this.session;
    await s.bindExtensions({
      uiContext: this.ui.createExtensionUIContext({
        getThemes: () => (s.resourceLoader as any)?.getThemes?.()?.themes ?? [],
      }),
      mode: "tui",
      commandContextActions: {
        waitForIdle: () => s.waitForIdle(),
        newSession: async (options) => {
          this.guard.cancelAll();
          this.ui.cancelAll();
          const r = await this.runtime.newSession(options);
          if (!r.cancelled) {
            this.guard.clearSession();
            await this.bind();
          }
          return { cancelled: r.cancelled };
        },
        fork: async (entryId, forkOptions) => {
          this.guard.cancelAll();
          this.ui.cancelAll();
          const r = await this.runtime.fork(entryId, forkOptions);
          if (!r.cancelled) await this.bind();
          return { cancelled: r.cancelled };
        },
        navigateTree: async (targetId, options) => {
          const r = await s.navigateTree(targetId, options);
          if (!r.cancelled) this.emit({ t: "reset", snapshot: this.snapshot() });
          return { cancelled: r.cancelled };
        },
        switchSession: async (sessionPath, options) => {
          this.guard.cancelAll();
          this.ui.cancelAll();
          const r = await this.runtime.switchSession(sessionPath, options);
          if (!r.cancelled) {
            this.guard.clearSession();
            await this.bind();
          }
          return { cancelled: r.cancelled };
        },
        reload: async () => {
          await s.reload();
          this.pushState();
        },
      },
      abortHandler: () => {
        void this.abort();
      },
      onError: (err) => {
        this.ui.recordError(err);
      },
    });
    // Keep the user's active tools and add pi's read-only search tools plus feature tools.
    const all = new Set(s.getAllTools().map((t: any) => t.name));
    const want = new Set([...s.getActiveToolNames(), ...DEFAULT_TOOLS, ...(this.opts.features?.resources?.(this).defaultTools ?? [])]);
    s.setActiveToolsByName([...want].filter((n) => all.has(n)));
    this.liveId = null;
    this.autoNamed = !!s.sessionName;
    this.autoNaming = false;
    this.autoNameTries = 0;
    this.running = s.isStreaming;
    this.unsubscribe = s.subscribe((ev: any) => this.onPiEvent(ev));
    this.emit({ t: "reset", snapshot: this.snapshot() });
    // If we reopened an older unnamed session that already has a completed reply, give it a crisp 4-5 word title.
    if (!this.running && !s.sessionName) void this.autoName();
  }

  // ---------------------------------------------------------------- events

  subscribe(fn: (ev: WireEvent) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit(ev: WireEvent) {
    for (const fn of this.listeners) {
      try {
        fn(ev);
      } catch {
        /* a broken client must not break the agent */
      }
    }
  }

  private onPiEvent(ev: any) {
    switch (ev.type) {
      case "agent_start":
        this.lastError = null;
        this.emit({ t: "busy", busy: true });
        break;
      case "message_start": {
        if (ev.message?.role === "assistant") {
          this.liveId = "m" + ++this.msgSeq;
          this.emit({ t: "a_start", id: this.liveId, ts: ev.message.timestamp, model: ev.message.model });
        }
        break;
      }
      case "message_update": {
        const a = ev.assistantMessageEvent;
        if (!this.liveId || !a) break;
        if (a.type === "text_delta") this.emit({ t: "delta", id: this.liveId, i: a.contentIndex, k: "text", d: a.delta });
        else if (a.type === "thinking_delta") this.emit({ t: "delta", id: this.liveId, i: a.contentIndex, k: "thinking", d: a.delta });
        else if (a.type === "toolcall_start") {
          const tc = a.partial?.content?.[a.contentIndex];
          this.emit({ t: "tc_start", id: this.liveId, i: a.contentIndex, name: tc?.name });
        }
        break;
      }
      case "message_end": {
        const w = wireMessage(ev.message);
        if (!w) break;
        if (w.role === "assistant") {
          this.emit({ t: "a_end", id: this.liveId ?? "m" + ++this.msgSeq, msg: w });
          this.liveId = null;
          if (w.error && w.stop === "error") this.lastError = String(w.error);
        } else if (w.role !== "toolResult") {
          this.emit({ t: "msg", msg: w });
        }
        break;
      }
      case "tool_execution_start":
        this.toolArgs.set(ev.toolCallId, ev.args ?? {});
        this.emit({ t: "tool_start", id: ev.toolCallId, name: ev.toolName, args: ev.args ?? {}, parent: ev.parentToolCallId });
        break;
      case "tool_execution_update": {
        const text = textOf(ev.partialResult?.content);
        if (text) this.emit({ t: "tool_update", id: ev.toolCallId, text: text.length > 8000 ? "…" + text.slice(-8000) : text });
        break;
      }
      case "tool_execution_end": {
        const args = this.toolArgs.get(ev.toolCallId);
        this.toolArgs.delete(ev.toolCallId);
        if (!ev.isError && ev.toolName === "read") this.recordReadImage(args?.path ?? args?.file_path ?? args?.file);
        this.fileList = null; // the tool may have added or removed files
        if (ev.toolName === "bash") void this.refreshBranch(true);
        this.emit({
          t: "tool_end",
          id: ev.toolCallId,
          name: ev.toolName,
          isError: !!ev.isError,
          text: clip(textOf(ev.result?.content)),
          details: slimDetails(ev.result?.details),
          ms: ev.durationMs,
        });
        break;
      }
      case "queue_update":
        this.emit({ t: "queue", steering: [...ev.steering], followUp: [...ev.followUp] });
        break;
      case "compaction_start":
        this.emit({ t: "compaction", phase: "start", reason: ev.reason });
        break;
      case "compaction_end":
        this.emit({ t: "compaction", phase: "end", reason: ev.reason, aborted: ev.aborted, error: ev.errorMessage });
        if (!ev.aborted && ev.result) this.emit({ t: "reset", snapshot: this.snapshot() });
        break;
      case "auto_retry_start":
        this.emit({ t: "retry", attempt: ev.attempt, max: ev.maxAttempts, delayMs: ev.delayMs, error: ev.errorMessage });
        break;
      case "agent_settled":
        this.running = false;
        void this.autoName();
        this.emit({ t: "idle", aborted: ev.aborted, error: this.lastError });
        this.emit({ t: "state", state: this.state() });
        break;
      case "session_info_changed":
        this.emit({ t: "state", state: this.state() });
        this.emit({ t: "sessions_changed" });
        break;
      case "thinking_level_changed":
        this.emit({ t: "state", state: this.state() });
        break;
    }
  }

  // ---------------------------------------------------------------- state

  state() {
    const s = this.session;
    const m: any = s.model;
    let context: any;
    let stats: any;
    try {
      const st: any = s.getSessionStats();
      context = st.contextUsage ?? s.getContextUsage();
      stats = { cost: st.cost, tokens: st.tokens.total, toolCalls: st.toolCalls };
    } catch {
      /* stats are best-effort */
    }
    return {
      projectId: this.id,
      cwd: this.cwd,
      project: this.opts.scratch ? "" : (path.basename(this.cwd) || this.cwd),
      ...(this.opts.scratch ? { scratch: true } : {}),
      branch: this.branch,
      sessionId: s.sessionId,
      sessionFile: s.sessionFile,
      name: s.sessionName,
      model: m ? { provider: m.provider, id: m.id, name: m.name ?? m.id, reasoning: !!m.reasoning, contextWindow: m.contextWindow } : null,
      thinking: s.thinkingLevel,
      thinkingLevels: s.supportsThinking() ? s.getAvailableThinkingLevels() : [],
      busy: this.running || s.isStreaming,
      compacting: s.isCompacting,
      queue: { steering: [...s.getSteeringMessages()], followUp: [...s.getFollowUpMessages()] },
      context,
      stats,
      mode: this.guard.mode,
      rules: this.guard.rules(),
      trust: { needed: this.trustNeeded, trusted: this.trusted, resources: this.trustNeeded ? this.trustResources : [] },
      tools: s.getActiveToolNames(),
      autoCompaction: s.autoCompactionEnabled,
      sandbox: this.core ? { engine: "host-core", version: this.core.version, scrubEnv: this.opts.scrubEnv ?? true } : { engine: "in-process" },
      modelError: this.modelRuntime.getError() ?? null,
      interrupted: this.interrupted(),
      ...(this.opts.features?.state?.(this) ?? {}),
    };
  }

  private recordReadImage(p: unknown) {
    if (typeof p !== "string" || !p || !/\.(png|jpe?g|gif|webp|svg|avif)$/i.test(p)) return;
    try {
      this.readImagePaths.add(realResolve(this.cwd, p));
    } catch {
      /* ignore invalid path */
    }
  }

  snapshot() {
    this.readImagePaths.clear();
    const failedTools = new Set<string>();
    for (const m of this.session.messages as any[]) {
      if (m?.role === "toolResult" && m.isError && m.toolCallId) failedTools.add(m.toolCallId);
    }
    for (const m of this.session.messages as any[]) {
      if (m?.role !== "assistant" || !Array.isArray(m.content)) continue;
      for (const b of m.content) {
        if (b?.type === "toolCall" && b.name === "read" && !failedTools.has(b.id)) {
          this.recordReadImage(b.arguments?.path ?? b.arguments?.file_path ?? b.arguments?.file);
        }
      }
    }
    const messages = this.session.messages.map(wireMessage).filter(Boolean);
    return {
      state: this.state(),
      messages,
      approvals: this.guard.pendingRequests().map((r) => ({ ...r })),
      prompts: this.ui.pendingPrompts(),
    };
  }

  // ---------------------------------------------------------------- commands

  /** Send a prompt. While busy, `as` decides whether it steers or queues. */
  async prompt(text: string, as?: "steer" | "followUp", rawImages?: unknown[]) {
    const s = this.session;
    const images = cleanImages(rawImages);
    // Claude Code runs a skill as /name; pi spells it /skill:name (unless an extension command claims it).
    const cmd = /^\/([^\s:/]+)/.exec(text)?.[1];
    if (cmd && !s.extensionRunner?.getCommand?.(cmd) && s.resourceLoader.getSkills().skills.some((k) => k.name === cmd)) text = "/skill:" + text.slice(1);
    if (this.running || s.isStreaming || s.isCompacting) {
      if (as === "steer") return s.steer(text, images);
      return s.followUp(text, images);
    }
    this.running = true;
    // Fire and forget: progress arrives as events.
    s.prompt(text, images ? { images } : undefined).then(() => {
      if (this.running && !s.isStreaming) {
        // Handled without starting an agent turn (e.g. an extension /command or input hook): clear optimistic busy state.
        this.running = false;
        this.emit({ t: "idle", aborted: false, error: null });
        this.emit({ t: "state", state: this.state() });
      }
    }, (err: any) => {
      this.running = false;
      this.lastError = String(err?.message ?? err);
      this.emit({ t: "error", text: this.lastError });
      this.emit({ t: "idle", aborted: false, error: this.lastError });
    });
    return "started";
  }

  /**
   * A shell command the user typed (`!cmd`, or `!!cmd` to keep the output out of the
   * model's context). Runs through the host core like the agent's bash tool (so it is
   * root-confined and audited) but needs no approval: the user wrote it.
   */
  bash(command: string, excludeFromContext = false) {
    const s = this.session;
    if (s.isBashRunning) throw new Error("a shell command is already running");
    const id = "ub" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const operations = this.core ? (createSandboxedToolOptions(this.core, { allowOutside: (p) => this.guard.allowsOutside(p) }) as any).bash.operations : undefined;
    const started = Date.now();
    this.emit({ t: "bash_start", id, command, excluded: excludeFromContext });
    s.executeBash(command, (delta) => this.emit({ t: "bash_delta", id, delta }), { excludeFromContext, id, operations }).then(
      (r) => this.emit({ t: "bash_end", id, exitCode: r.exitCode ?? null, cancelled: r.cancelled, truncated: r.truncated, output: clip(r.output ?? ""), ms: Date.now() - started }),
      (err: any) => this.emit({ t: "bash_end", id, exitCode: null, cancelled: false, output: String(err?.message ?? err), ms: Date.now() - started }),
    );
    return { id };
  }

  async abort() {
    this.guard.cancelAll();
    this.ui.cancelAll();
    const s = this.session;
    if (s.isBashRunning) s.abortBash();
    const queued = s.clearQueue?.();
    await s.abort();
    return queued;
  }

  approve(id: string, decision: Decision) {
    return this.guard.resolve(id, decision);
  }

  setMode(mode: Mode) {
    this.guard.setMode(mode);
  }

  async newSession() {
    this.guard.cancelAll();
    this.ui.cancelAll();
    await this.runtime.newSession();
    this.guard.clearSession();
    await this.bind();
  }

  async openSession(file: string) {
    const known = this.sessionFile(file);
    if (!known) throw new ApiError("not_found", "unknown session");
    this.guard.cancelAll();
    this.ui.cancelAll();
    await this.runtime.switchSession(known);
    this.guard.clearSession();
    await this.bind();
  }

  forkPoints() {
    return this.session.getUserMessagesForForking().map((p) => ({ entryId: p.entryId, text: p.text.slice(0, 200) }));
  }

  /** Branch the conversation from an earlier user message; returns its text for editing. */
  async fork(entryId: string) {
    this.guard.cancelAll();
    this.ui.cancelAll();
    const r: any = await this.runtime.fork(entryId);
    await this.bind();
    return r?.selectedText ?? r?.editorText ?? "";
  }

  /** Name an unnamed session in 4–5 words from what the user asked. A name the user set always wins. */
  private async autoName() {
    const s = this.session;
    // Wait for a turn that got a reply, so a failed first turn (no auth, aborted) does not use up a try.
    if (
      this.autoNamed ||
      this.autoNaming ||
      this.autoNameTries >= 2 ||
      s.sessionName ||
      !s.model ||
      !s.messages.some((m: any) => m.role === "assistant" && m.stopReason !== "error" && m.stopReason !== "aborted")
    ) {
      return;
    }
    const asked = s.messages
      .filter((m: any) => m.role === "user")
      .map((m: any) => skillCommand(textOf(m.content)).trim())
      .filter((t: string) => t && !/^<(?:child-session|task-notification)\b/.test(t))
      .map((t: string) => t.slice(0, 1000));
    const digest = [...new Set([...asked.slice(0, 3), ...asked.slice(-2)])].join("\n---\n");
    if (!digest) return;
    this.autoNaming = true;
    this.autoNameTries++;
    const ac = new AbortController();
    this.autoNameAbort = ac;
    try {
      const model: any = s.model;
      const mustReason = !!model.reasoning && model.thinkingLevelMap?.off === null;
      // The agent's own stream function resolves the provider's auth; a fresh sessionId keeps it off the session's prompt cache.
      const stream: any = await s.agent.streamFunction(
        s.model,
        {
          systemPrompt:
            "You name coding sessions. Reply with ONLY a crisp 4 to 5 word title in sentence case describing the task. " +
            "No quotes, no prefix, no trailing period, not a full sentence.",
          messages: [{ role: "user", content: `What the user asked in this session:\n\n${digest}`, timestamp: Date.now() }],
        } as any,
        {
          sessionId: randomUUID(),
          maxTokens: model.reasoning ? 1024 : 80,
          cacheRetention: "none",
          signal: ac.signal,
          ...(mustReason ? { reasoning: "minimal" } : {}),
        } as any,
      );
      const res: any = await stream.result();
      if (ac.signal.aborted || res?.stopReason === "aborted") return;
      if (res?.stopReason === "error") {
        if (res.errorMessage && !/No more faux responses/i.test(res.errorMessage)) console.error(`[harness] auto-name failed: ${res.errorMessage}`);
        return;
      }
      const name = cleanTitle(textOf(res?.content));
      if (!name) return;
      if (this.session === s) {
        this.autoNamed = true;
        if (!s.sessionName) s.setSessionName(name);
      } else if (s.sessionFile && !s.sessionName) {
        // The user switched sessions while naming was in flight: still persist the title to its file.
        try {
          SessionManager.open(s.sessionFile).appendSessionInfo(name);
          this.emit({ t: "sessions_changed" });
        } catch {
          /* best-effort */
        }
      }
    } catch (err: any) {
      if (!ac.signal.aborted) console.error(`[harness] auto-name error: ${err?.message ?? err}`);
    } finally {
      if (this.autoNameAbort === ac) this.autoNameAbort = undefined;
      this.autoNaming = false;
    }
  }

  rename(name: string) {
    this.session.setSessionName(name.trim().slice(0, 120));
  }

  async compact(instructions?: string) {
    await this.session.compact(instructions || undefined);
  }

  setThinking(level: string) {
    const prev = this.session.thinkingLevel;
    this.session.setThinkingLevel(level as any);
    if (this.session.thinkingLevel === prev) this.emit({ t: "state", state: this.state() });
  }

  async setModel(provider: string, id: string) {
    const model = this.modelRuntime.getModel(provider, id);
    if (!model) throw new ApiError("not_found", `unknown model ${provider}/${id}`);
    await this.session.setModel(model as any);
    this.emit({ t: "state", state: this.state() });
  }

  /** True when the session ended mid-task (no reply, unfinished tool calls, error or abort). */
  interrupted(): boolean {
    if (this.running || this.session.isStreaming) return false;
    const msgs = this.session.messages as any[];
    const last = msgs[msgs.length - 1];
    if (!last) return false;
    if (last.role === "user" || last.role === "toolResult") return true;
    if (last.role === "assistant") return last.stopReason === "aborted" || last.stopReason === "error" || last.stopReason === "toolUse";
    return false;
  }

  async resume() {
    if (!this.interrupted()) return "nothing to resume";
    return this.prompt("Continue where you left off. If the previous step failed or was interrupted, retry it or explain what is blocking you.");
  }

  /** The text of the most recent assistant reply (used for saving plans). */
  lastAssistantText(): string {
    return this.session.getLastAssistantText() ?? "";
  }

  pushState() {
    this.emit({ t: "state", state: this.state() });
  }

  setSessionFlags(file: string, flags: { pinned?: boolean; archived?: boolean; section?: string }) {
    if (!this.opts.store) throw new Error("no store");
    this.opts.store.setSessionFlags(file, flags);
    this.emit({ t: "sessions_changed" });
  }

  /** User sidebar sections for this project, in display order. */
  sections() {
    return this.opts.store?.sections(this.cwd) ?? [];
  }

  setSections(list: { id: string; name: string }[]) {
    if (!this.opts.store) throw new Error("no store");
    this.opts.store.setSections(this.cwd, list);
    this.emit({ t: "sessions_changed" });
    return this.sections();
  }

  /**
   * Settings → Archived → "Archive sessions idle for N days": archive sessions untouched that long. Pinned sessions and
   * the open one are kept (a live child session is written to as it runs); an unarchived session counts idle time from then.
   */
  private autoArchive(list: any[], store: Store) {
    const days = Number(store.setting("autoArchiveDays", 0));
    if (!(days > 0)) return;
    const cutoff = Date.now() - days * 86_400_000;
    let changed = false;
    for (const s of list) {
      const f = store.sessionFlags(s.path);
      if (f.archived || f.pinned || this.isOpen(s.path)) continue;
      if (Math.max(+new Date(s.modified), f.unarchived ?? 0) < cutoff) (store.setSessionFlags(s.path, { archived: true }), (changed = true));
    }
    if (changed) this.emit({ t: "sessions_changed" });
  }

  /** Parsed session infos by file, with the (mtime, size) key they were parsed at. */
  private sessionCache = new Map<string, { key: string; info: SessionInfo }>();
  /** Bounded LRU of searchable session text, keyed by file path and validated against (mtime, size). */
  private searchTextCache = new Map<string, { key: string; text: string }>();
  private listInflight = new Map<string, Promise<{ sessions: any[]; more: boolean }>>();

  /** This project's session files, newest first by mtime, with the (mtime, size) key the parse cache is checked against. */
  private async sessionFiles(): Promise<SessionFiles | undefined> {
    const dir = this.session.sessionManager.getSessionDir();
    if (!dir) return;
    let names: string[];
    try {
      names = (await fsp.readdir(dir)).filter((n) => n.endsWith(".jsonl"));
    } catch {
      return;
    }
    const key = new Map<string, string>();
    const mtime = new Map<string, number>();
    await mapPool(names, 32, async (n) => {
      const full = path.join(dir, n);
      try {
        const st = await fsp.stat(full);
        key.set(full, `${st.mtimeMs}:${st.size}`);
        mtime.set(full, st.mtimeMs);
      } catch {
        /* vanished */
      }
    });
    for (const k of [...this.sessionCache.keys()]) if (!key.has(k)) this.sessionCache.delete(k);
    for (const k of [...this.searchTextCache.keys()]) if (!key.has(k)) this.searchTextCache.delete(k);
    return { dir, key, mtime, files: [...key.keys()].sort((x, y) => mtime.get(y)! - mtime.get(x)!) };
  }

  /**
   * Parsed infos for `want` only, reading only stale files directly (no temp symlink dirs, works on Windows,
   * never parses the whole directory on cold start or search).
   */
  private async sessionInfos(all: SessionFiles, want: string[], withText = false): Promise<SessionInfo[]> {
    const { key, mtime } = all;
    const stale = want.filter((f) => {
      const k = key.get(f);
      if (!k) return false;
      if (this.sessionCache.get(f)?.key !== k) return true;
      return withText && this.searchTextCache.get(f)?.key !== k;
    });
    if (stale.length) {
      await mapPool(stale, 16, async (f) => {
        const k = key.get(f);
        if (!k) return;
        const parsed = await readSessionInfo(f, mtime.get(f) ?? Date.now(), withText);
        if (!parsed) return;
        const { allMessagesText, ...info } = parsed;
        this.sessionCache.set(f, { key: k, info });
        if (withText && allMessagesText !== undefined) {
          this.searchTextCache.delete(f);
          this.searchTextCache.set(f, { key: k, text: allMessagesText });
          if (this.searchTextCache.size > 200) {
            const oldest = this.searchTextCache.keys().next().value;
            if (oldest) this.searchTextCache.delete(oldest);
          }
        }
      });
    }
    return want
      .map((f) => {
        const info = this.sessionCache.get(f)?.info;
        if (!info) return undefined;
        return withText ? { ...info, allMessagesText: this.searchTextCache.get(f)?.text ?? "" } : info;
      })
      .filter((x): x is SessionInfo => !!x);
  }

  /** Whether `file` is the open session; the basename check skips resolving paths for every other file. */
  private isOpen(file: string) {
    const open = this.session?.sessionFile;
    return !!open && path.basename(open) === path.basename(file) && samePath(open, file);
  }

  /** `file` if it is one of this project's session files, checked without parsing any session. */
  sessionFile(file: string): string | undefined {
    const dir = this.session.sessionManager.getSessionDir();
    if (!dir || !file.endsWith(".jsonl")) return;
    const full = path.join(dir, path.basename(file));
    return fs.existsSync(full) && samePath(full, file) ? full : undefined;
  }

  async listSessions(query = "") {
    return (await this.listSessionsPage(query)).sessions;
  }

  /**
   * One page of sessions, so a project with thousands of them never parses them all at once.
   * - No query: the newest `limit` files by mtime, plus pinned, sectioned and open ones wherever they fall.
   * - A query: matches among the newest `limit` files only; a bigger `limit` searches further back.
   * `more` says older files were left out.
   */
  listSessionsPage(query = "", limit = Infinity, archivedOnly = false): Promise<{ sessions: any[]; more: boolean }> {
    const reqKey = `${query}\0${limit}\0${archivedOnly}`;
    const pending = this.listInflight.get(reqKey);
    if (pending) return pending;
    const runPage = this._listSessionsPage(query, limit, archivedOnly).finally(() => this.listInflight.delete(reqKey));
    this.listInflight.set(reqKey, runPage);
    return runPage;
  }

  private async _listSessionsPage(query: string, limit: number, archivedOnly: boolean): Promise<{ sessions: any[]; more: boolean }> {
    const store = this.opts.store;
    const all = await this.sessionFiles();
    if (!all) return { sessions: [], more: false };
    const q = query.trim().toLowerCase();
    // File mtimes are enough to find idle sessions, so auto-archive covers every session without parsing any.
    if (store && !q && !archivedOnly) this.autoArchive(all.files.map((f) => ({ path: f, modified: all.mtime.get(f) })), store);
    const more = !archivedOnly && all.files.length > limit;
    // Archived sessions come from the store's flags, so the Archived pane parses only those.
    const want = archivedOnly
      ? all.files.filter((f) => store?.sessionFlags(f).archived)
      : q
      ? all.files.slice(0, limit)
      : all.files.filter((f, i) => {
          if (i < limit || this.isOpen(f)) return true;
          const fl: any = store?.sessionFlags(f) ?? {};
          return (fl.pinned || fl.section) && !fl.archived;
        });
    let list = await this.sessionInfos(all, want, !!q);
    // Search results leave out what the sidebar hides (empty sessions, subagent runs), so a page is all real rows.
    if (q)
      list = list.filter(
        (s) =>
          (this.isOpen(s.path) || (s.messageCount > 0 && !(s.parentSessionPath && /^↳/.test(s.name ?? "")))) &&
          `${s.name ?? ""} ${s.firstMessage ?? ""} ${s.allMessagesText ?? ""}`.toLowerCase().includes(q),
      );
    const sessions = list
      .map((s) => {
        let snippet: string | undefined;
        if (q && s.allMessagesText) {
          const text = String(s.allMessagesText);
          const at = text.toLowerCase().indexOf(q);
          if (at >= 0) snippet = (at > 40 ? "…" : "") + text.slice(Math.max(0, at - 40), at + q.length + 60).replace(/\s+/g, " ");
        }
        return {
          ...(store ? store.sessionFlags(s.path) : {}),
          path: s.path,
          id: s.id,
          name: s.name,
          title: (s.name?.trim() || fallbackTitle(s.firstMessage ?? "") || "Untitled").slice(0, 100),
          created: +new Date(s.created),
          modified: +new Date(s.modified),
          messages: s.messageCount,
          parent: s.parentSessionPath,
          // Subagent runs (features/subagents.ts) are named "↳ title"; other linked sessions are child sessions.
          kind: s.parentSessionPath ? (/^↳/.test(s.name ?? "") ? "agent" : "session") : undefined,
          snippet,
        };
      })
      .sort((x: any, y: any) => y.modified - x.modified);
    return { sessions, more };
  }

  refreshTrustResources() {
    this.trustResources = projectResources(this.cwd);
    this.trustNeeded = this.trustResources.length > 0;
  }

  async setTrust(trusted: boolean) {
    const file = path.join(HARNESS_DIR, "trust.json");
    const list = new Set(this.savedTrust());
    if (trusted) list.add(this.guard.root);
    else list.delete(this.guard.root);
    writeFileAtomic(file, JSON.stringify({ trusted: [...list].sort() }, null, 2), 0o600);
    this.trusted = trusted;
    this.refreshTrustResources();
    (this.session as any).settingsManager?.setProjectTrusted?.(trusted);
    await this.session.reload?.();
    this.emit({ t: "state", state: this.state() });
  }

  /** The project's file list for @-mentions, shared by every keystroke for a few seconds or until a tool call ends. */
  private fileList: { at: number; list: Promise<string[]> } | null = null;

  async files(query: string, limit = 50): Promise<string[]> {
    if (!this.fileList || Date.now() - this.fileList.at > FILE_LIST_TTL) {
      const list = git(this.cwd, ["ls-files", "--cached", "--others", "--exclude-standard"]).then((out) => {
        const files = out.split("\n").filter(Boolean);
        return files.length ? files : walkAsync(this.cwd, 50_000);
      });
      this.fileList = { at: Date.now(), list };
    }
    const all = await this.fileList.list;
    const q = query.toLowerCase();
    if (!q) return all.slice(0, limit);
    const scored: [number, string][] = [];
    for (const f of all) {
      const lf = f.toLowerCase();
      const base = lf.slice(lf.lastIndexOf("/") + 1);
      const score = base.startsWith(q) ? 0 : base.includes(q) ? 1 : lf.includes(q) ? 2 : fuzzy(lf, q) ? 3 : -1;
      if (score >= 0) scored.push([score * 1000 + f.length, f]);
    }
    return scored.sort((a, b) => a[0] - b[0]).slice(0, limit).map((x) => x[1]);
  }

  async dispose() {
    this.autoNameAbort?.abort();
    this.guard.cancelAll();
    this.ui.cancelAll();
    this.unsubscribe?.();
    await this.runtime.dispose();
    await this.core?.dispose().catch(() => {});
  }
}

const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
/** Accept only well-formed, size-capped base64 images from clients. */
export function cleanImages(raw?: unknown[]) {
  if (!Array.isArray(raw) || !raw.length) return undefined;
  const out: { type: "image"; data: string; mimeType: string }[] = [];
  for (const im of raw.slice(0, 8)) {
    const { data, mimeType } = (im ?? {}) as any;
    if (typeof data !== "string" || typeof mimeType !== "string" || !IMAGE_TYPES.has(mimeType)) continue;
    if (data.length > 14_000_000 || !/^[A-Za-z0-9+/=\s]+$/.test(data.slice(0, 4096))) continue;
    out.push({ type: "image", data: data.replace(/\s+/g, ""), mimeType });
  }
  return out.length ? out : undefined;
}

const FILE_LIST_TTL = 5000;

function fuzzy(s: string, q: string) {
  let i = 0;
  for (const c of s) if (c === q[i] && ++i === q.length) return true;
  return false;
}

async function walkAsync(root: string, max: number): Promise<string[]> {
  const out: string[] = [];
  const stack = [""];
  while (stack.length && out.length < max) {
    const rel = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(path.join(root, rel), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (SKIP_DIRS.has(e.name)) continue;
      const r = rel ? rel + "/" + e.name : e.name;
      if (e.isDirectory()) stack.push(r);
      else out.push(r);
      if (out.length >= max) break;
    }
  }
  return out.sort();
}

async function mapPool<T>(items: T[], limit: number, fn: (item: T) => Promise<void>) {
  let idx = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (idx < items.length) await fn(items[idx++]);
  });
  await Promise.all(workers);
}

const TS_RX = /"timestamp"\s*:\s*"([^"]+)"/;

async function readSessionInfo(filePath: string, fallbackMtime: number, withText: boolean): Promise<SessionInfo | null> {
  const stream = fs.createReadStream(filePath, { encoding: "utf8" });
  try {
    let header: any = null;
    let messageCount = 0;
    let firstMessage = "";
    let name: string | undefined;
    let lastActivity = 0;
    const texts: string[] = [];
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    for await (const line of rl) {
      if (!line.trim()) continue;
      // Skip JSON.parse on bulky toolResult lines (their text is never indexed or displayed in session lists).
      if (header && line.includes('"type":"message"') && line.includes('"role":"toolResult"')) {
        messageCount++;
        const tm = TS_RX.exec(line)?.[1];
        if (tm) {
          const ms = Date.parse(tm);
          if (ms > lastActivity) lastActivity = ms;
        }
        continue;
      }
      let entry: any;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (!header) {
        if (entry?.type !== "session") return null;
        header = entry;
        continue;
      }
      if (entry.type === "session_info") {
        name = typeof entry.name === "string" && entry.name.trim() ? entry.name.trim() : undefined;
        continue;
      }
      if (entry.type !== "message") continue;
      messageCount++;
      const msg = entry.message;
      const ts = typeof msg?.timestamp === "number" ? msg.timestamp : typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : NaN;
      if (ts > lastActivity) lastActivity = ts;
      if (!msg || (msg.role !== "user" && msg.role !== "assistant")) continue;
      if (!withText && (firstMessage || msg.role !== "user")) continue;
      const text = textOf(msg.content).trim();
      if (!text) continue;
      if (!firstMessage && msg.role === "user") firstMessage = text;
      if (withText) texts.push(text);
    }
    if (!header) return null;
    const headerMs = typeof header.timestamp === "string" ? Date.parse(header.timestamp) : NaN;
    const modified = lastActivity > 0 ? new Date(lastActivity) : !Number.isNaN(headerMs) ? new Date(headerMs) : new Date(fallbackMtime);
    return {
      path: filePath,
      id: header.id,
      cwd: typeof header.cwd === "string" ? header.cwd : "",
      name,
      parentSessionPath: header.parentSession,
      created: new Date(header.timestamp ?? fallbackMtime),
      modified,
      messageCount,
      firstMessage,
      ...(withText ? { allMessagesText: texts.join(" ") } : {}),
    };
  } catch {
    return null;
  } finally {
    stream.destroy();
  }
}

interface SessionInfo {
  path: string;
  id: string;
  cwd: string;
  name?: string;
  parentSessionPath?: string;
  created: Date;
  modified: Date;
  messageCount: number;
  firstMessage: string;
  allMessagesText?: string;
}

type SessionFiles = { dir: string; key: Map<string, string>; mtime: Map<string, number>; files: string[] };
