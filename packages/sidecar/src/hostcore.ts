/**
 * Node client for the Rust host core (crates/host-core).
 *
 * The core is a small native process (one per project) that owns permission-policy
 * evaluation, project path enforcement, sandboxed file and shell operations, rule
 * persistence and an audit log. It speaks NDJSON over stdio:
 *
 *   → {"id":1,"method":"fs.read","params":{"path":"a.ts"}}
 *   ← {"id":1,"result":{"data":"<base64>","size":3,"truncated":false}}
 *   ← {"event":"exec.data","params":{"execId":"x1","data":"<base64>"}}
 *
 * `createSandboxedToolOptions` turns a running core into pi `ToolsOptions`, so pi's
 * built-in tools do all their file and shell work through the core.
 */

import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createBashToolDefinition,
  createEditToolDefinition,
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type {
  BashOperations,
  EditOperations,
  FindOperations,
  GrepOperations,
  LsOperations,
  ReadOperations,
  ToolsOptions,
  WriteOperations,
} from "@earendil-works/pi-coding-agent";

export interface HostCoreInit {
  /** Project folder; the core canonicalizes it and enforces it as the root. */
  root: string;
  /** Saved project rules, same JSON format as guard.ts (`{ "<root>": ["key", …] }`). */
  rulesFile: string;
  /**
   * Global per-tool override table, same file and format as guard.ts `Policy`:
   * `{ "tools": { "<tool>": "allow"|"ask"|"deny" } }`. Reloaded by the core when it changes on disk.
   */
  policyFile: string;
  /** Directory for `<YYYY-MM-DD>.jsonl` audit logs; no audit when absent. */
  auditDir?: string;
  /** Remove secret-looking variables (API keys, tokens, passwords…) from commands' env. Default true. */
  scrubEnv?: boolean;
  /** Variable names kept even when they look secret. */
  envAllow?: string[];
}

export interface ExecResult {
  /** null when the process was killed by a signal. */
  exitCode: number | null;
  signal?: number;
  timedOut: boolean;
  /** exec.kill was called (abort). */
  killed: boolean;
  durationMs: number;
}

export interface ExecOptions {
  cwd?: string;
  timeoutMs?: number;
  /** Set (string) or unset (null) variables on top of the core's scrubbed environment. */
  env?: Record<string, string | null>;
  signal?: AbortSignal;
  onData?: (data: Buffer) => void;
  /** Allow a cwd outside the project root (only after the user approved). */
  allowOutside?: boolean;
}

export type PolicyAction = "allow" | "ask" | "deny";

export interface CoreVerdict {
  action: PolicyAction;
  reason: string;
  warning?: string;
  rule?: { key: string; label: string };
}

export class HostCoreError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "HostCoreError";
    this.code = code;
  }
}

const EXE = process.platform === "win32" ? ".exe" : "";
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

/** Locate the host-core binary: $HARNESS_HOST_CORE, then the repo's release and debug builds. */
export function findHostCoreBinary(): string | undefined {
  const candidates = [
    process.env.HARNESS_HOST_CORE,
    path.join(REPO, "target", "release", "host-core" + EXE),
    path.join(REPO, "target", "debug", "host-core" + EXE),
  ];
  for (const c of candidates) {
    if (!c) continue;
    try {
      if (fs.statSync(c).isFile()) return c;
    } catch {
      /* try the next one */
    }
  }
  return undefined;
}

type Pending = { resolve: (v: any) => void; reject: (e: Error) => void };

const MAX_RESTARTS = 5;
const RESTART_WINDOW_MS = 30_000;

export class HostCore {
  readonly bin: string;
  readonly initParams: HostCoreInit;
  /** Canonical project root reported by the core. */
  root = "";
  version = "";
  /** Number of automatic restarts after the core died. */
  restarts = 0;
  /** Called whenever the core process exits unexpectedly (before a restart is attempted). */
  onExit: (code: number | null, signal: NodeJS.Signals | null) => void = () => {};

  private proc?: ChildProcess;
  private ready: Promise<void>;
  private seq = 0;
  private execSeq = 0;
  private pending = new Map<number, Pending>();
  private execs = new Map<string, (data: Buffer) => void>();
  private disposed = false;
  private restartTimes: number[] = [];
  /** Session rules live in the core's memory; replayed after a restart. */
  private sessionRules = new Set<string>();

  private constructor(bin: string, init: HostCoreInit) {
    this.bin = bin;
    this.initParams = init;
    this.ready = Promise.resolve();
  }

  static async start(bin: string, initParams: HostCoreInit): Promise<HostCore> {
    const core = new HostCore(bin, initParams);
    core.ready = core.boot();
    await core.ready;
    return core;
  }

  /** Spawn the process, wait for its ready line and run init. */
  private boot(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const proc = spawn(this.bin, [], { stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
      this.proc = proc;
      let buf = "";
      let booted = false;
      proc.stdout!.setEncoding("utf8");
      proc.stdout!.on("data", (chunk: string) => {
        buf += chunk;
        let pos = 0;
        let nl: number;
        while ((nl = buf.indexOf("\n", pos)) >= 0) {
          const line = buf.slice(pos, nl);
          pos = nl + 1;
          if (!line) continue;
          let msg: any;
          try {
            msg = JSON.parse(line);
          } catch {
            continue;
          }
          if (!booted && msg.ready) {
            booted = true;
            this.version = String(msg.version ?? "");
            this.send("init", this.initParams)
              .then(async (r: any) => {
                this.root = r.root;
                for (const key of this.sessionRules) await this.send("rules.add", { key, scope: "session" });
                resolve();
              })
              .catch(reject);
            continue;
          }
          this.onMessage(msg);
        }
        if (pos > 0) buf = buf.slice(pos);
      });
      proc.stdin!.on("error", () => { /* surfaced through the exit handler */ });
      proc.on("error", (err) => {
        if (!booted) reject(err);
      });
      proc.on("exit", (code, signal) => {
        if (this.proc !== proc) return;
        this.proc = undefined;
        const err = new HostCoreError("core_exited", `host core exited (${signal ?? code})`);
        for (const p of this.pending.values()) p.reject(err);
        this.pending.clear();
        if (!booted) reject(err);
        if (this.disposed) return;
        this.onExit(code, signal);
        this.scheduleRestart();
      });
    });
  }

  private scheduleRestart() {
    const now = Date.now();
    this.restartTimes = this.restartTimes.filter((t) => now - t < RESTART_WINDOW_MS);
    if (this.restartTimes.length >= MAX_RESTARTS) {
      const err = new HostCoreError("core_failed", "host core keeps exiting; giving up");
      this.ready = Promise.reject(err);
      this.ready.catch(() => {});
      return;
    }
    this.restartTimes.push(now);
    this.restarts++;
    this.ready = this.boot();
    this.ready.catch(() => {});
  }

  private onMessage(msg: any) {
    if (msg.event === "exec.data") {
      const fn = this.execs.get(msg.params?.execId);
      if (fn) fn(Buffer.from(msg.params.data, "base64"));
      return;
    }
    if (typeof msg.id !== "number") return;
    const p = this.pending.get(msg.id);
    if (!p) return;
    this.pending.delete(msg.id);
    if (msg.error) p.reject(new HostCoreError(msg.error.code ?? "error", msg.error.message ?? "host core error"));
    else p.resolve(msg.result);
  }

  private send(method: string, params?: unknown): Promise<any> {
    const proc = this.proc;
    if (!proc || !proc.stdin || proc.stdin.destroyed) {
      return Promise.reject(new HostCoreError("core_exited", "host core is not running"));
    }
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      proc.stdin!.write(JSON.stringify({ id, method, params: params ?? {} }) + "\n");
    });
  }

  /** Send one request; waits for a restart in progress. */
  async request<T = any>(method: string, params?: Record<string, unknown>): Promise<T> {
    if (this.disposed) throw new HostCoreError("disposed", "host core was disposed");
    await this.ready;
    const result = await this.send(method, params);
    // A remembered rule is always added to the session (project ones are also persisted).
    if (method === "rules.add") this.sessionRules.add(String(params?.key));
    else if (method === "rules.remove") this.sessionRules.delete(String(params?.key));
    else if (method === "rules.clearSession") this.sessionRules.clear();
    return result;
  }

  evaluate(tool: string, input: Record<string, unknown>, mode: string): Promise<CoreVerdict> {
    return this.request("policy.evaluate", { tool, input, mode });
  }

  /** Run a shell command in the core's sandbox, streaming merged stdout/stderr to onData. */
  async exec(command: string, opts: ExecOptions = {}): Promise<ExecResult> {
    const execId = `x${process.pid}-${++this.execSeq}`;
    if (opts.signal?.aborted) throw new Error("aborted");
    if (opts.onData) this.execs.set(execId, opts.onData);
    const onAbort = () => {
      this.request("exec.kill", { execId }).catch(() => {});
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      return await this.request<ExecResult>("exec.start", {
        execId,
        command,
        cwd: opts.cwd,
        timeoutMs: opts.timeoutMs,
        env: opts.env,
        allowOutside: opts.allowOutside ?? false,
      });
    } finally {
      opts.signal?.removeEventListener("abort", onAbort);
      this.execs.delete(execId);
    }
  }

  /** Stop the core. Running commands are killed. */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    const proc = this.proc;
    if (!proc) return;
    const exited = new Promise<void>((resolve) => proc.once("exit", () => resolve()));
    try {
      const id = ++this.seq;
      proc.stdin!.write(JSON.stringify({ id, method: "shutdown", params: {} }) + "\n");
      proc.stdin!.end();
    } catch {
      /* already gone */
    }
    const timer = setTimeout(() => proc.kill("SIGKILL"), 2000);
    await exited;
    clearTimeout(timer);
    for (const p of this.pending.values()) p.reject(new HostCoreError("disposed", "host core was disposed"));
    this.pending.clear();
  }
}

// ---------------------------------------------------------------- pi tool operations

// Keep in step with `secret_env` in crates/host-core/src/exec.rs.
const SECRET_ENV = /api[_-]?key|token|secret|password|passwd|credential|private[_-]?key|session[_-]?key|(^|_)(key|pwd|pass|pat|auth|dsn)(_|$)/i;
const SECRET_URL = /^[a-z][a-z0-9+.-]*:\/\/[^/@\s:]*:[^/@\s]+@/i; // a password in a URL: postgres://u:p@h

/** Does this variable look like a secret, by name or by a password in a URL value? */
export function secretEnv(name: string, value = ""): boolean {
  return name !== "SSH_AUTH_SOCK" && (SECRET_ENV.test(name) || SECRET_URL.test(value));
}

/** The environment without secret-looking variables, for commands the app runs outside the core (agent hooks). */
export function scrubbedEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([k, v]) => !secretEnv(k, v)));
}

/**
 * pi hands bash the full environment it wants the command to see. Send only what differs from
 * this process's environment, so the core's scrubbing of inherited secrets still applies.
 */
export function envDelta(env: NodeJS.ProcessEnv | undefined): Record<string, string | null> | undefined {
  if (!env) return undefined;
  const out: Record<string, string | null> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined || process.env[k] === v) continue;
    if (secretEnv(k, v)) continue;
    out[k] = v;
  }
  for (const k of Object.keys(process.env)) if (!(k in env)) out[k] = null;
  return Object.keys(out).length ? out : undefined;
}

const IMAGE_SNIFF_BYTES = 4100;

function u32be(b: Uint8Array, o: number) {
  return (b[o] ?? 0) * 0x1000000 + ((b[o + 1] ?? 0) << 16) + ((b[o + 2] ?? 0) << 8) + (b[o + 3] ?? 0);
}
function u32le(b: Uint8Array, o: number) {
  return (b[o] ?? 0) + ((b[o + 1] ?? 0) << 8) + ((b[o + 2] ?? 0) << 16) + (b[o + 3] ?? 0) * 0x1000000;
}
function u16le(b: Uint8Array, o: number) {
  return (b[o] ?? 0) + ((b[o + 1] ?? 0) << 8);
}
function ascii(b: Uint8Array, o: number, s: string) {
  if (b.length < o + s.length) return false;
  for (let i = 0; i < s.length; i++) if (b[o + i] !== s.charCodeAt(i)) return false;
  return true;
}

/** Same detection as pi's detectSupportedImageMimeType (jpeg, still png, gif, webp, bmp). */
export function sniffImageMimeType(b: Uint8Array): string | null {
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return b[3] === 0xf7 ? null : "image/jpeg";
  const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (b.length >= 8 && png.every((x, i) => b[i] === x)) {
    if (!(b.length >= 16 && u32be(b, 8) === 13 && ascii(b, 12, "IHDR"))) return null;
    for (let off = 8; off + 8 <= b.length;) {
      if (ascii(b, off + 4, "acTL")) return null;
      if (ascii(b, off + 4, "IDAT")) break;
      const next = off + 8 + u32be(b, off) + 4;
      if (next <= off || next > b.length) break;
      off = next;
    }
    return "image/png";
  }
  if (ascii(b, 0, "GIF87a") || ascii(b, 0, "GIF89a")) return "image/gif";
  if (ascii(b, 0, "RIFF") && ascii(b, 8, "WEBP")) return "image/webp";
  if (ascii(b, 0, "BM") && b.length >= 26) {
    const size = u32le(b, 2), pixels = u32le(b, 10), dib = u32le(b, 14);
    if (size !== 0 && size < 26) return null;
    if (pixels < 14 + dib) return null;
    if (size !== 0 && pixels >= size) return null;
    let planes: number, bpp: number;
    if (dib === 12) {
      planes = u16le(b, 22);
      bpp = u16le(b, 24);
    } else if (dib >= 40 && dib <= 124 && b.length >= 30) {
      planes = u16le(b, 26);
      bpp = u16le(b, 28);
    } else return null;
    return planes === 1 && [1, 4, 8, 16, 24, 32].includes(bpp) ? "image/bmp" : null;
  }
  return null;
}

export interface SandboxOptions {
  /** True when the user approved touching this absolute path outside the project. */
  allowOutside: (absPath: string) => boolean;
}

/** pi ToolsOptions whose operations all run through the host core. */
export function createSandboxedToolOptions(core: HostCore, opts: SandboxOptions): ToolsOptions {
  const out = (p: string) => !!opts.allowOutside(p);
  const readBuf = async (p: string, maxBytes?: number) => {
    const r = await core.request("fs.read", { path: p, maxBytes, allowOutside: out(p) });
    return Buffer.from(r.data, "base64");
  };
  const writeText = async (p: string, content: string) => {
    await core.request("fs.write", { path: p, data: Buffer.from(content, "utf8").toString("base64"), allowOutside: out(p) });
  };
  const stat = (p: string) => core.request("fs.stat", { path: p, allowOutside: out(p) });
  const exists = (p: string) => core.request<boolean>("fs.exists", { path: p, allowOutside: out(p) });

  const read: ReadOperations = {
    readFile: (p) => readBuf(p),
    access: async (p) => {
      await core.request("fs.access", { path: p, allowOutside: out(p) });
    },
    detectImageMimeType: async (p) => sniffImageMimeType(await readBuf(p, IMAGE_SNIFF_BYTES)),
  };
  const write: WriteOperations = {
    writeFile: writeText,
    mkdir: async (dir) => {
      await core.request("fs.mkdir", { path: dir, allowOutside: out(dir) });
    },
  };
  const edit: EditOperations = {
    readFile: (p) => readBuf(p),
    writeFile: writeText,
    access: async (p) => {
      await core.request("fs.access", { path: p, write: true, allowOutside: out(p) });
    },
  };
  const ls: LsOperations = {
    exists,
    stat: async (p) => {
      const s = await stat(p);
      return { isDirectory: () => !!s.isDir };
    },
    readdir: (p) => core.request<string[]>("fs.readdir", { path: p, allowOutside: out(p) }),
  };
  const find: FindOperations = {
    exists,
    glob: async (pattern, cwd, o) => {
      const rel = await core.request<string[]>("fs.glob", { pattern, cwd, ignore: o.ignore, limit: o.limit, allowOutside: out(cwd) });
      return rel.map((r) => path.join(cwd, r));
    },
  };
  // grep always runs ripgrep locally (pi has no hook for the search itself); the core still
  // enforces the root on the path check it does first.
  const grep: GrepOperations = {
    isDirectory: async (p) => !!(await stat(p)).isDir,
  };
  const bash: BashOperations = {
    exec: async (command, cwd, { onData, signal, timeout, env }) => {
      if (timeout !== undefined && (!Number.isFinite(timeout) || timeout <= 0)) {
        throw new Error("Invalid timeout: must be a finite number of seconds");
      }
      if (signal?.aborted) throw new Error("aborted");
      const r = await core.exec(command, {
        cwd,
        timeoutMs: timeout !== undefined ? Math.round(timeout * 1000) : undefined,
        env: envDelta(env),
        signal,
        onData,
        allowOutside: out(cwd),
      });
      if (signal?.aborted || r.killed) throw new Error("aborted");
      if (r.timedOut) throw new Error(`timeout:${timeout}`);
      // pi's convention: a signal-terminated command reports 128 + signal.
      return { exitCode: r.exitCode ?? (r.signal ? 128 + r.signal : null) };
    },
  };
  return {
    read: { operations: read },
    write: { operations: write },
    edit: { operations: edit },
    ls: { operations: ls },
    find: { operations: find },
    grep: { operations: grep },
    bash: { operations: bash },
  };
}

/**
 * pi's default tools (read, bash, edit, write, grep, find, ls) built on the sandboxed operations,
 * ready to pass as `customTools` (a custom tool replaces the built-in tool of the same name).
 */
export function createSandboxedToolDefinitions(
  cwd: string,
  options: ToolsOptions,
  extra: { autoResizeImages?: boolean; commandPrefix?: string } = {},
) {
  return [
    createReadToolDefinition(cwd, { ...options.read, autoResizeImages: extra.autoResizeImages }),
    createBashToolDefinition(cwd, { ...options.bash, commandPrefix: extra.commandPrefix }),
    createEditToolDefinition(cwd, options.edit),
    createWriteToolDefinition(cwd, options.write),
    createGrepToolDefinition(cwd, options.grep),
    createFindToolDefinition(cwd, options.find),
    createLsToolDefinition(cwd, options.ls),
  ];
}
