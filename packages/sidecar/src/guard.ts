/**
 * Permission guard: decides whether each tool call pi wants to make may run.
 *
 * pi itself never asks before a tool call. Tandem installs this guard as a
 * `tool_call` hook, so every call is checked here first and, when needed,
 * paused until the user answers in the UI.
 *
 * Modes (cycled with Shift+Tab in the UI):
 *   ask          read-only tools run inside the project; edits and commands ask
 *   acceptEdits  edits inside the project run; commands still ask
 *   plan         read-only: edits and commands are refused, the agent plans
 *   bypass       everything runs (still logged), nothing asks
 *
 * In every mode but bypass, paths outside the project root ask first, and
 * writes to sensitive paths (.git, .env*, keys) always ask.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { realpath, writeFileAtomic } from "./fsutil.ts";

export type Mode = "ask" | "acceptEdits" | "plan" | "bypass";
export const MODES: Mode[] = ["ask", "acceptEdits", "plan", "bypass"];

export const READ_ONLY_TOOLS = new Set(["read", "grep", "find", "ls", "Skill"]);
/** Like Claude Code: delegating never asks, since each agent's own tool calls go through this guard. Starting a session still asks. */
// start_session decides itself: an offer always asks the user (in every mode), user_asked starts at once.
export const DELEGATION_TOOLS = new Set(["Agent", "SendMessage", "TaskStop", "list_sessions", "stop_session", "start_session"]);
export const EDIT_TOOLS = new Set(["edit", "write"]);

export interface Rule {
  /** e.g. "tool:edit", "bash:npm test", "dir:/abs/path" */
  key: string;
  label: string;
}

export interface ApprovalRequest {
  id: string;
  toolCallId: string;
  toolName: string;
  input: Record<string, unknown>;
  reason: string;
  warning?: string;
  /** Rule the user may save with "don't ask again"; absent when unsafe to offer. */
  rule?: Rule;
  /** The agent asking, when it is not the session itself. */
  agent?: string;
  createdAt: number;
}

export interface Decision {
  allow: boolean;
  remember?: "session" | "project";
  feedback?: string;
}

export interface Verdict {
  action: "allow" | "ask" | "deny";
  reason: string;
  warning?: string;
  rule?: Rule;
}

/** Matched case-insensitively against `/`-separated paths (Windows and macOS filesystems ignore case). */
const SENSITIVE = [
  /(^|\/)\.git(\/|$)/i,
  /(^|\/)\.env(\.|$)/i,
  /(^|\/)\.ssh(\/|$)/i,
  /(^|\/)(id_rsa|id_ed25519|id_ecdsa)(\.pub)?$/i,
  /\.(pem|key|p12|pfx)$/i,
  /(^|\/)\.npmrc$/i,
  /(^|\/)\.pypirc$/i,
  /(^|\/)\.netrc$/i,
  /(^|\/)\.git-credentials$/i,
  /(^|\/)\.aws\/(credentials|config)$/i,
  /(^|\/)\.docker\/config\.json$/i,
  /(^|\/)\.kube\/config$/i,
  // Files that make the app run code: agent hooks, settings hooks, skills, pi extensions, MCP servers.
  /(^|\/)\.claude\/(agents|skills|commands|hooks)(\/|$)/i,
  /(^|\/)\.claude\/settings[^/]*\.json$/i,
  /(^|\/)\.pi(\/|$)/i,
  /(^|\/)\.mcp\.json$/i,
];

// Each part runs to the next command separator, so a flag from a later command never counts.
const DANGEROUS_BASH: [RegExp, string][] = [
  [/\bsudo\b|\bdoas\b/, "runs as root"],
  [/\b(curl|wget)\b[^|]*\|\s*(sh|bash|zsh|python3?|node)\b/, "pipes a download into a shell"],
  [/<\(\s*(curl|wget)\b|\b(sh|bash|zsh)\s+-c\s+["']?\$\(\s*(curl|wget)\b/, "runs a downloaded script"],
  [/\bgit\s+push\b[^\n;&|]*(--force|-f\b|\s\+[^\s+])/, "force push"],
  [/\bgit\s+(reset\b[^\n;&|]*--hard|clean\b[^\n;&|]*\s(-[a-z]*f|--force\b))/, "discards local changes"],
  [/\bmkfs\b|\bdd\b[^\n;&|]*\s(if|of)=|>\s*\/dev\/(sd|disk|nvme)/, "writes to a disk device"],
  [/\bchmod\b[^\n;&|]*(\s[0-7]?[0-7][0-7][2367](\s|$)|[\s,][ugoa]*[ao][ugoa]*[+=][rwxXst]*w)/, "makes files world-writable"],
  [/\bfind\b[^\n;&|]*\s-delete\b/, "deletes found files"],
  [/:\(\)\s*\{\s*:\|:&\s*\};:/, "fork bomb"],
];
// rm flags in any order and spelling: -rf, -r -f, -R --force, --recursive --force.
const RM_RECURSIVE = /\brm\b[^;&|\n]*\s(-[a-z]*r|--recursive\b)/i;
const RM_FORCE = /\brm\b[^;&|\n]*\s(-[a-z]*f|--force\b)/i;

const PATH_KEYS = ["path", "file", "file_path", "dir", "directory", "cwd"];

/** Resolve a path the way the tool will, following symlinks of existing parents. */
export function realResolve(cwd: string, p: string): string {
  // Only `~` alone or `~/…` means home, as in a shell; `~notes.txt` is a file in cwd.
  const expanded = p.replace(/^~(?=[\/\\]|$)/, os.homedir());
  let abs = path.resolve(cwd, expanded);
  // Walk up to the first existing ancestor and resolve symlinks there.
  let probe = abs;
  const rest: string[] = [];
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    rest.unshift(path.basename(probe));
    probe = parent;
  }
  try {
    abs = path.join(realpath(probe), ...rest);
  } catch {
    /* keep lexical path */
  }
  return abs;
}

export function isInside(root: string, abs: string): boolean {
  const rel = path.relative(root, abs);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function toolPaths(input: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const k of PATH_KEYS) {
    const v = input?.[k];
    if (typeof v === "string" && v.trim()) out.push(v);
  }
  return out;
}

/** Simple single commands get a reusable prefix rule; compound ones never do. */
export function bashPrefix(command: string): string | undefined {
  const c = command.trim();
  if (!c || /[;&|`<>]|\$\(|\n/.test(c)) return undefined;
  const tokens = c.split(/\s+/);
  if (tokens.some((t) => /^[A-Z_][A-Z0-9_]*=/.test(t))) return undefined;
  const takeTwo = tokens.length > 1 && !tokens[1].startsWith("-") && /^[\w:.@/-]+$/.test(tokens[1]);
  return (takeTwo ? tokens.slice(0, 2) : tokens.slice(0, 1)).join(" ");
}

/** Commands that only read (with the options checked in `readOnlyBash`). Interpreters and anything that can run another command are left out. */
const READ_ONLY_CMDS = new Set([
  "ls", "cat", "head", "tail", "wc", "pwd", "echo", "printf", "which", "type", "file", "stat", "du", "df", "tree",
  "grep", "egrep", "fgrep", "rg", "sort", "uniq", "cut", "tr", "diff", "cmp", "basename", "dirname", "realpath",
  "date", "whoami", "nl", "jq", "column", "true", "find", "git",
]);
const READ_ONLY_GIT = new Set(["status", "diff", "log", "show", "rev-parse", "ls-files", "blame", "describe", "shortlog", "grep", "branch", "remote", "tag"]);
export const READ_ONLY_BASH = "read-only command";

/**
 * True when every part of a shell command only reads files inside `root`, so Ask mode can run it without a prompt
 * (like Claude Code's read-only allowlist). Conservative: anything it can't tell is safe returns false and asks.
 */
export function readOnlyBash(command: string, cwd: string, root: string): boolean {
  // Harmless redirects; any other redirect, substitution or heredoc could write or run something.
  const c = command.replace(/\s[12]?>\s*\/dev\/null/g, " ").replace(/\s2>&1/g, " ");
  // Control characters (a \r inside a word), and a lone `&` (background: what follows is a second command).
  if (!c.trim() || /[`<>\x00-\x08\x0a-\x1f\x7f]|\$\(/.test(c) || /&/.test(c.replace(/&&/g, ""))) return false;
  let dir = cwd; // follows `cd`, so later relative paths resolve where the shell would
  for (const part of c.split(/&&|\|\||;|\|/)) {
    const words = part.trim().split(/\s+/).filter(Boolean);
    if (!words.length || /=/.test(words[0])) return false; // empty part or VAR=x prefix
    // $VAR, ${…} and {a,b} expand to anything (cat $HOME/.ssh/id_rsa, cat {/etc/passwd,a}); fine only inside single quotes.
    if (words.some((w) => /[${}]/.test(w) && !/^'[^']*'$/.test(w))) return false;
    // A glob starting with `.` can match `..` in older shells.
    if (words.some((w) => /(^|\/)\.[*?[]/.test(w))) return false;
    const [cmd, ...args] = words;
    const insidePath = (p: string) => {
      if (/^~[^/]/.test(p)) return false; // the shell expands ~user to that user's home
      if (p === "/dev/null" || !/^(\/|~|\.\.)|\/\.\.(\/|$)/.test(p)) return true;
      return isInside(root, realResolve(dir, p));
    };
    const inside = (a: string) => {
      const p = a.replace(/^["']|["']$/g, "");
      // Option values are paths too: --file=/etc/passwd, -f/etc/passwd.
      const value = p.match(/^--?[^=]*=(.*)$/)?.[1] ?? p.match(/^-[A-Za-z]+([/~.].*)$/)?.[1];
      return insidePath(p) && (value === undefined || insidePath(value));
    };
    if (cmd === "cd") {
      if (args.length !== 1 || args[0] === "-" || !inside(args[0])) return false;
      dir = realResolve(dir, args[0].replace(/^["']|["']$/g, ""));
      continue;
    }
    if (!READ_ONLY_CMDS.has(cmd) || !args.every(inside)) return false;
    const opts = args.filter((a) => a.startsWith("-"));
    const operands = args.filter((a) => !a.startsWith("-"));
    if (cmd === "find" && args.some((a) => /^-(exec|execdir|ok|okdir|delete|fprint0?|fprintf|fls)$/.test(a))) return false;
    if (cmd === "rg" && args.some((a) => /^--(pre|search-zip|hostname-bin)/.test(a))) return false;
    // sort: -o/--output writes, --compress-program runs a program, -T picks a temp folder.
    if (cmd === "sort" && opts.some((a) => /^(--output|--compress-program|--temporary-directory|--random-source)|^-[^-]*[oT]/.test(a))) return false;
    if (cmd === "uniq" && operands.length > 1) return false; // the second operand is an output file
    if (cmd === "tree" && opts.some((a) => /^(-[^-]*[oR]|--output)/.test(a))) return false; // -o writes, -R with -H writes pages
    if (cmd === "date" && (opts.some((a) => /^(-[ujnR]*s|--set)/.test(a)) || operands.some((a) => !a.startsWith("+")))) return false; // sets the clock
    if (cmd === "file" && opts.some((a) => /^(-[^-]*C|--compile)/.test(a))) return false; // writes a .mgc file
    if (cmd === "jq" && args.some((a) => /\benv\b|\$ENV|\$__loc__|input_filename/.test(a))) return false; // reads the environment
    if (cmd === "git") {
      const sub = args[0];
      if (!sub || !READ_ONLY_GIT.has(sub) || args.some((a) => /^(--output|--ext-diff|--exec|--open-files-in-pager|-O)/.test(a))) return false;
      // branch / remote / tag change things when given names; only their listing forms are read-only.
      if (["branch", "remote", "tag"].includes(sub) && args.slice(1).some((a) => !/^(-a|-r|-v|-vv|-l|--list|--all|--show-current|--verbose|--remotes)$/.test(a))) return false;
    }
  }
  return true;
}

export function bashWarning(command: string): string | undefined {
  if (command.split(/[;&|\n]/).some((part) => RM_RECURSIVE.test(part) && RM_FORCE.test(part))) return "recursive force delete";
  for (const [rx, why] of DANGEROUS_BASH) if (rx.test(command)) return why;
  return undefined;
}

/** The first word of a command that names a path outside the project (absolute, `~`, `$HOME`, `..`), if any. */
export function bashOutsidePath(command: string, cwd: string, root: string): string | undefined {
  for (const w of command.split(/[\s;&|()<>]+/)) {
    const word = w.replace(/^["']+|["']+$/g, "").replace(/^[^=]*=(?=[\/~$.])/, ""); // --opt=/path
    const p = word.replace(/^(\$HOME|\$\{HOME\})(?=\/|$)/, "~");
    if (/^~[^/]/.test(p)) return p; // ~user: another user's home
    if (!p || p === "/dev/null" || !/^(\/|~(\/|$)|\.\.(\/|$))|\/\.\.(\/|$)/.test(p)) continue;
    const abs = realResolve(cwd, p);
    if (!isInside(root, abs)) return abs;
  }
  return undefined;
}

export type ToolAction = "allow" | "ask" | "deny";

/** Global per-tool overrides (Settings → Permissions), shared by all projects. */
export class Policy {
  file: string;
  tools: Record<string, ToolAction> = {};
  /** Notified on every change (the Rust core keeps its own copy in sync). */
  listeners = new Set<(tool: string, action: ToolAction | null) => void>();
  constructor(file: string) {
    this.file = file;
    try {
      const raw = JSON.parse(fs.readFileSync(file, "utf8"));
      for (const [k, v] of Object.entries(raw?.tools ?? {})) if (v === "allow" || v === "ask" || v === "deny") this.tools[k] = v;
    } catch {
      /* none yet */
    }
  }
  set(tool: string, action: ToolAction | null) {
    if (action) this.tools[tool] = action;
    else delete this.tools[tool];
    writeFileAtomic(this.file, JSON.stringify({ tools: this.tools }, null, 2));
    for (const fn of this.listeners) fn(tool, action);
  }
}

/** The subset of the Rust host core the guard needs (see hostcore.ts). */
export interface PolicyCore {
  evaluate(tool: string, input: Record<string, unknown>, mode: string): Promise<Verdict>;
  request(method: string, params?: Record<string, unknown>): Promise<any>;
}

export class Guard {
  cwd: string;
  root: string;
  mode: Mode = "ask";
  sessionRules = new Set<string>();
  projectRules = new Set<string>();
  pending = new Map<string, { req: ApprovalRequest; resolve: (d: Decision) => void }>();
  onRequest: (req: ApprovalRequest) => void = () => {};
  onResolved: (id: string, d: Decision) => void = () => {};
  onModeChange: (mode: Mode) => void = () => {};
  private rulesFile: string;
  policy?: Policy;
  /** When set, verdicts and rule persistence come from the Rust host core. */
  core?: PolicyCore;
  /** Absolute paths outside the project the user approved for this session. */
  private grants = new Set<string>();

  constructor(cwd: string, rulesFile: string, policy?: Policy) {
    this.policy = policy;
    this.cwd = cwd;
    this.root = realResolve(cwd, ".");
    this.rulesFile = rulesFile;
    this.loadProjectRules();
  }

  private loadProjectRules() {
    try {
      const all = JSON.parse(fs.readFileSync(this.rulesFile, "utf8"));
      for (const k of all?.[this.root] ?? []) if (typeof k === "string") this.projectRules.add(k);
    } catch {
      /* no saved rules yet */
    }
  }

  private saveProjectRules() {
    if (this.core) return; // the core persists project rules (same file format)
    let all: Record<string, string[]> = {};
    try {
      all = JSON.parse(fs.readFileSync(this.rulesFile, "utf8")) ?? {};
    } catch {
      /* new file */
    }
    all[this.root] = [...this.projectRules].sort();
    writeFileAtomic(this.rulesFile, JSON.stringify(all, null, 2));
  }

  setMode(mode: Mode) {
    if (!MODES.includes(mode)) throw new Error(`unknown mode: ${mode}`);
    this.mode = mode;
    this.onModeChange(mode);
  }

  rules() {
    return { session: [...this.sessionRules].sort(), project: [...this.projectRules].sort() };
  }

  removeRule(key: string) {
    this.sessionRules.delete(key);
    if (this.projectRules.delete(key)) this.saveProjectRules();
    this.core?.request("rules.remove", { key }).catch(() => {});
  }

  clearSession() {
    this.sessionRules.clear();
    this.grants.clear();
    this.core?.request("rules.clearSession").catch(() => {});
  }

  /** May a tool touch this absolute path outside the project? (bypass, approved paths, folder rules) */
  allowsOutside(abs: string): boolean {
    if (this.mode === "bypass") return true;
    for (const g of this.grants) if (abs === g || abs.startsWith(g + path.sep)) return true;
    for (const key of [...this.sessionRules, ...this.projectRules]) {
      if (key.startsWith("dir:")) {
        const d = key.slice(4);
        if (abs === d || abs.startsWith(d + path.sep)) return true;
      }
    }
    return false;
  }

  private hasRule(key: string) {
    return this.sessionRules.has(key) || this.projectRules.has(key);
  }

  /**
   * Pure policy: what should happen to this call right now?
   * Per-tool overrides apply in every mode except bypass: "deny" always wins,
   * "ask" forces a prompt, and "allow" never lifts the safety floor (outside the
   * project, sensitive files, dangerous commands).
   */
  evaluate(toolName: string, input: Record<string, unknown>, mode: Mode = this.mode): Verdict {
    if (mode === "bypass") return { action: "allow", reason: "bypass mode" };
    const base = this.evaluateBase(toolName, input, mode);
    const override = this.policy?.tools[toolName];
    if (!override || base.action === "deny") return override === "deny" ? { action: "deny", reason: `The ${toolName} tool is disabled in Tandem settings.` } : base;
    if (override === "deny") return { action: "deny", reason: `The ${toolName} tool is disabled in Tandem settings.` };
    if (override === "ask" && base.action === "allow") return { action: "ask", reason: `Settings require approval for ${toolName}` };
    if (override === "allow" && base.action === "ask" && !base.warning && !/outside the project|sensitive/i.test(base.reason)) {
      return { action: "allow", reason: `${toolName} allowed in settings` };
    }
    return base;
  }

  private evaluateBase(toolName: string, input: Record<string, unknown>, mode: Mode): Verdict {
    const paths = toolPaths(input).map((p) => realResolve(this.cwd, p));
    const outside = paths.filter((p) => !isInside(this.root, p));
    const sensitive = paths.filter((p) => {
      const slashed = p.replaceAll("\\", "/");
      return SENSITIVE.some((rx) => rx.test(slashed));
    });

    if (DELEGATION_TOOLS.has(toolName)) return { action: "allow", reason: "delegation; the agent's own tool calls are checked" };

    if (READ_ONLY_TOOLS.has(toolName)) {
      if (!outside.length) return { action: "allow", reason: "read-only inside the project" };
      const dir = path.dirname(outside[0]);
      const key = `dir:${dir}`;
      if (this.hasRule(key)) return { action: "allow", reason: "folder allowed" };
      return {
        action: "ask",
        reason: `Reads outside the project: ${outside[0]}`,
        rule: { key, label: `reads in ${dir}` },
      };
    }

    if (EDIT_TOOLS.has(toolName)) {
      if (mode === "plan") return { action: "deny", reason: PLAN_REFUSAL };
      if (outside.length) {
        return { action: "ask", reason: `Writes outside the project: ${outside[0]}`, warning: "outside the project" };
      }
      if (sensitive.length) {
        return { action: "ask", reason: `Writes a sensitive file: ${path.relative(this.root, sensitive[0])}`, warning: "sensitive file" };
      }
      if (mode === "acceptEdits" || this.hasRule("tool:edits")) return { action: "allow", reason: "edits accepted" };
      return { action: "ask", reason: "Edits a file", rule: { key: "tool:edits", label: "all file edits" } };
    }

    if (toolName === "bash") {
      const command = String(input?.command ?? "");
      // Read-only commands run without asking, in plan mode too: they change nothing.
      if (readOnlyBash(command, this.cwd, this.root)) return { action: "allow", reason: READ_ONLY_BASH };
      if (mode === "plan") return { action: "deny", reason: PLAN_REFUSAL };
      const warning = bashWarning(command);
      const prefix = bashPrefix(command);
      // A saved prefix rule never covers paths outside the project (`rm` allowed is not `rm ~/x` allowed).
      const outsidePath = bashOutsidePath(command, this.cwd, this.root);
      if (!warning && !outsidePath && prefix && this.hasRule(`bash:${prefix}`)) return { action: "allow", reason: `\`${prefix}\` allowed` };
      return {
        action: "ask",
        reason: outsidePath ? `Runs a shell command outside the project: ${outsidePath}` : "Runs a shell command",
        warning,
        rule: !warning && prefix ? { key: `bash:${prefix}`, label: `\`${prefix}\` commands` } : undefined,
      };
    }

    // Extension, MCP and other tools: unknown side effects.
    if (mode === "plan") return { action: "deny", reason: PLAN_REFUSAL };
    const key = `tool:${toolName}`;
    if (this.hasRule(key)) return { action: "allow", reason: `${toolName} allowed` };
    return { action: "ask", reason: `Uses the ${toolName} tool`, rule: { key, label: `the ${toolName} tool` } };
  }

  /** Called from pi's tool_call hook. Resolves when the call may proceed or is refused. */
  async check(
    toolCallId: string,
    toolName: string,
    input: Record<string, unknown>,
    signal?: AbortSignal,
    /** An agent's own permission mode, and its name for the prompt. */
    as: { mode?: Mode; dontAsk?: boolean; agent?: string } = {},
  ): Promise<{ block: true; reason: string } | undefined> {
    const mode = as.mode ?? this.mode;
    let v: Verdict;
    try {
      v = this.core ? await this.core.evaluate(toolName, input, mode) : this.evaluate(toolName, input, mode);
    } catch {
      v = this.evaluate(toolName, input, mode); // core unavailable: same policy in-process
    }
    // The Rust core predates the read-only allowlist; apply it here so both paths agree.
    if (this.core && toolName === "bash" && v.action !== "allow") {
      const local = this.evaluate(toolName, input, mode);
      if (local.action === "allow" && local.reason === READ_ONLY_BASH) v = local;
    }
    // A core built before DELEGATION_TOOLS (or Skill) asks for them; the local policy (with the user's overrides) decides instead.
    if (this.core && (DELEGATION_TOOLS.has(toolName) || toolName === "Skill") && v.action === "ask") v = this.evaluate(toolName, input, mode);
    const outside = toolPaths(input).map((p) => realResolve(this.cwd, p)).filter((p) => !isInside(this.root, p));
    if (v.action === "allow") {
      // Read-only access allowed by a folder rule still needs a grant for the sandboxed ops.
      for (const p of outside) this.grants.add(p);
      return undefined;
    }
    if (v.action === "deny") return { block: true, reason: v.reason };
    // permissionMode dontAsk: anything that would ask is refused.
    if (as.dontAsk) return { block: true, reason: `${v.reason}: this agent runs with permissionMode dontAsk, so calls that need approval are refused.` };

    const req: ApprovalRequest = {
      id: randomUUID(),
      toolCallId,
      toolName,
      input,
      reason: v.reason,
      warning: v.warning,
      rule: v.rule,
      agent: as.agent,
      createdAt: Date.now(),
    };
    const decision = await this.request(req, signal);

    if (decision.allow) for (const p of outside) this.grants.add(p);
    if (decision.allow && decision.remember && req.rule) {
      if (req.rule.key === "tool:edits" && decision.remember === "session") {
        this.setMode("acceptEdits");
      } else {
        this.sessionRules.add(req.rule.key);
        if (decision.remember === "project") {
          this.projectRules.add(req.rule.key);
          this.saveProjectRules();
        }
        this.core?.request("rules.add", { key: req.rule.key, scope: decision.remember }).catch(() => {});
      }
    }
    if (decision.allow) return undefined;
    const why = decision.feedback?.trim();
    return {
      block: true,
      reason: why && why !== "interrupted"
        ? `The user declined this ${toolName} call and said: ${why}`
        : `The user declined this ${toolName} call. Stop and wait for instructions instead of retrying.`,
    };
  }

  /** Show an approval request and wait for the user's decision (also used for start_session offers, in every mode). */
  request(req: ApprovalRequest, signal?: AbortSignal): Promise<Decision> {
    return new Promise<Decision>((resolve) => {
      const done = (d: Decision) => {
        if (!this.pending.has(req.id)) return;
        this.pending.delete(req.id);
        signal?.removeEventListener("abort", onAbort);
        this.onResolved(req.id, d);
        resolve(d);
      };
      const onAbort = () => done({ allow: false, feedback: "interrupted" });
      this.pending.set(req.id, { req, resolve: done });
      signal?.addEventListener("abort", onAbort, { once: true });
      this.onRequest(req);
      if (signal?.aborted) onAbort();
    });
  }

  resolve(id: string, decision: Decision): boolean {
    const p = this.pending.get(id);
    if (!p) return false;
    p.resolve(decision);
    return true;
  }

  pendingRequests(): ApprovalRequest[] {
    return [...this.pending.values()].map((p) => p.req);
  }

  cancelAll(feedback = "interrupted") {
    for (const p of [...this.pending.values()]) p.resolve({ allow: false, feedback });
  }
}

export const PLAN_REFUSAL =
  "Plan mode is active: the workspace is read-only. Investigate with read-only tools, then present a " +
  "concise, numbered implementation plan and wait for the user to approve it before changing anything.";

export const PLAN_PROMPT =
  "\n\n## Plan mode\nYou are in PLAN MODE. Do not edit files or run commands that change anything. " +
  "Use read-only tools (read, grep, find, ls) to understand the code, then reply with a clear, numbered " +
  "implementation plan (files to change, what changes, how you will verify). End by asking the user to approve it.";
