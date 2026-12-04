/**
 * NDJSON client for the pi sidecar (`harness --stdio`), independent of Electron
 * so it can be tested against the real sidecar with plain Node.
 *
 *   → {"id", "method", "params"}
 *   ← {"ready": true, "pid"} once, then {"id", "result"} | {"id", "error": {code, message}} | {"events": [...]}
 *
 * Owns the child process: correlates request ids, emits event batches, and
 * restarts the sidecar with exponential backoff when it dies.
 */

import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";

export type WireEvent = Record<string, unknown> & { t: string; p?: string };

export type SidecarState = "starting" | "ready" | "restarting" | "stopped" | "failed";

export interface SidecarStatus {
  state: SidecarState;
  pid?: number;
  /** Milliseconds from spawn to the `ready` line (state "ready"). */
  startupMs?: number;
  /** Restarts since the client was created. */
  restarts: number;
  /** Exit code / signal / reason for the last exit (state "restarting" | "failed"). */
  exitCode?: number | null;
  signal?: string | null;
  error?: string;
  /** Delay before the next start attempt (state "restarting"). */
  retryInMs?: number;
}

export interface SidecarOptions {
  command: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  /** Restart the process when it exits unexpectedly (default true). */
  restart?: boolean;
  /** Backoff: base * 2^n, capped (defaults 250ms … 10s). */
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  /** Give up after this many consecutive failed starts (default 8). */
  maxConsecutiveFailures?: number;
  /** A process that stays up this long resets the backoff (default 30s). */
  stableAfterMs?: number;
  /** Reject a start that hasn't printed `ready` within this window (default 30s). */
  readyTimeoutMs?: number;
  /** Default per-call timeout; 0 = none (default 0: prompts and OAuth can take long). */
  callTimeoutMs?: number;
}

export class SidecarError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "SidecarError";
    this.code = code;
  }
}

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer?: NodeJS.Timeout;
}

const MAX_LINE = 64 << 20;

export interface SidecarClient {
  on(ev: "events", fn: (events: WireEvent[]) => void): this;
  on(ev: "status", fn: (status: SidecarStatus) => void): this;
  on(ev: "stderr", fn: (text: string) => void): this;
}

export class SidecarClient extends EventEmitter {
  readonly opts: SidecarOptions;
  status: SidecarStatus = { state: "stopped", restarts: 0 };
  private child: ChildProcess | null = null;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private readyWaiters: { resolve: () => void; reject: (e: Error) => void }[] = [];
  private failures = 0;
  private stopping = false;
  private restartTimer: NodeJS.Timeout | null = null;
  private stableTimer: NodeJS.Timeout | null = null;

  constructor(opts: SidecarOptions) {
    super();
    this.opts = opts;
  }

  /** Start the sidecar (if not running) and resolve once it printed `ready`. */
  start(): Promise<SidecarStatus> {
    this.stopping = false;
    if (this.status.state === "failed") this.failures = 0;
    if (!this.child && !this.restartTimer) this.spawnChild();
    return this.whenReady().then(() => this.status);
  }

  /** Resolves when the sidecar is ready; rejects if it is stopped or gives up. */
  whenReady(): Promise<void> {
    if (this.status.state === "ready") return Promise.resolve();
    if (this.status.state === "stopped" || this.status.state === "failed") {
      return Promise.reject(new SidecarError("sidecar_unavailable", `sidecar is ${this.status.state}`));
    }
    return new Promise((resolve, reject) => this.readyWaiters.push({ resolve, reject }));
  }

  /** Send a request. Waits for the sidecar to be ready (e.g. during a restart). */
  async call(method: string, params: Record<string, unknown> = {}, timeoutMs = this.opts.callTimeoutMs ?? 0): Promise<unknown> {
    await this.whenReady();
    const child = this.child;
    if (!child?.stdin?.writable) throw new SidecarError("sidecar_unavailable", "sidecar is not running");
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const p: Pending = { resolve, reject };
      if (timeoutMs > 0) {
        p.timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new SidecarError("timeout", `${method} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }
      this.pending.set(id, p);
      child.stdin!.write(JSON.stringify({ id, method, params }) + "\n", (err) => {
        if (err && this.pending.delete(id)) {
          if (p.timer) clearTimeout(p.timer);
          reject(new SidecarError("sidecar_unavailable", String(err.message ?? err)));
        }
      });
    });
  }

  /** Stop the sidecar: close stdin (it shuts down cleanly), SIGTERM, then SIGKILL. */
  async stop(graceMs = 3000): Promise<void> {
    this.stopping = true;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = null;
    const child = this.child;
    if (!child) return this.setStatus({ state: "stopped" });
    await new Promise<void>((resolve) => {
      const done = () => (clearTimeout(t1), clearTimeout(t2), resolve());
      child.once("exit", done);
      child.stdin?.end();
      const t1 = setTimeout(() => child.kill("SIGTERM"), Math.min(500, graceMs));
      const t2 = setTimeout(() => child.kill("SIGKILL"), graceMs);
      if (child.exitCode !== null || child.signalCode !== null) done();
    });
  }

  // -------------------------------------------------------------- internals

  private setStatus(patch: Partial<SidecarStatus> & { state: SidecarState }) {
    this.status = { restarts: this.status.restarts, ...patch };
    this.emit("status", this.status);
    if (patch.state === "ready") for (const w of this.readyWaiters.splice(0)) w.resolve();
    if (patch.state === "stopped" || patch.state === "failed") {
      const err = new SidecarError("sidecar_unavailable", patch.error ?? `sidecar ${patch.state}`);
      for (const w of this.readyWaiters.splice(0)) w.reject(err);
    }
  }

  private spawnChild() {
    const started = performance.now();
    this.setStatus({ state: "starting" });
    let child: ChildProcess;
    try {
      child = spawn(this.opts.command, this.opts.args, {
        cwd: this.opts.cwd,
        env: this.opts.env ?? process.env,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (err: any) {
      return this.onExit(null, null, String(err?.message ?? err));
    }
    this.child = child;
    let ready = false;
    const readyTimer = setTimeout(() => {
      if (!ready) {
        this.emit("stderr", `sidecar did not become ready within ${this.opts.readyTimeoutMs ?? 30_000}ms\n`);
        child.kill("SIGKILL");
      }
    }, this.opts.readyTimeoutMs ?? 30_000);

    let buf = "";
    child.stdout!.setEncoding("utf8");
    child.stdout!.on("data", (chunk: string) => {
      buf += chunk;
      let pos = 0;
      let nl: number;
      while ((nl = buf.indexOf("\n", pos)) >= 0) {
        const len = nl - pos;
        const line = len > MAX_LINE ? "" : buf.slice(pos, nl);
        pos = nl + 1;
        if (!line.trim()) continue;
        let msg: any;
        try {
          msg = JSON.parse(line);
        } catch {
          this.emit("stderr", `[sidecar stdout] ${line}\n`);
          continue;
        }
        if (msg?.ready === true && !ready) {
          ready = true;
          clearTimeout(readyTimer);
          this.armStable();
          this.setStatus({ state: "ready", pid: child.pid, startupMs: Math.round(performance.now() - started) });
        } else this.onMessage(msg);
      }
      if (pos > 0) buf = buf.slice(pos);
      if (buf.length > MAX_LINE) buf = ""; // runaway line without newline: drop it
    });
    child.stderr!.setEncoding("utf8");
    child.stderr!.on("data", (s: string) => this.emit("stderr", s));
    child.stdin!.on("error", () => {}); // EPIPE when the child dies; handled by exit
    child.on("error", (err) => {
      clearTimeout(readyTimer);
      if (this.child === child && child.exitCode === null && child.pid === undefined) this.onExit(null, null, err.message);
    });
    child.on("exit", (code, signal) => {
      clearTimeout(readyTimer);
      if (this.child === child) this.onExit(code, signal);
    });
  }

  private armStable() {
    if (this.stableTimer) clearTimeout(this.stableTimer);
    this.stableTimer = setTimeout(() => (this.failures = 0), this.opts.stableAfterMs ?? 30_000);
    this.stableTimer.unref?.();
  }

  private onMessage(msg: any) {
    if (Array.isArray(msg?.events)) {
      if (msg.events.length) this.emit("events", msg.events as WireEvent[]);
      return;
    }
    const p = typeof msg?.id === "number" ? this.pending.get(msg.id) : undefined;
    if (!p) return;
    this.pending.delete(msg.id);
    if (p.timer) clearTimeout(p.timer);
    if (msg.error) p.reject(new SidecarError(String(msg.error.code ?? "error"), String(msg.error.message ?? "sidecar error")));
    else p.resolve(msg.result ?? null);
  }

  private onExit(code: number | null, signal: string | null, error?: string) {
    this.child = null;
    if (this.stableTimer) clearTimeout(this.stableTimer);
    const err = new SidecarError("sidecar_exited", error ?? `sidecar exited (${signal ?? code})`);
    for (const p of this.pending.values()) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
    if (this.stopping || this.opts.restart === false) {
      return this.setStatus({ state: "stopped", exitCode: code, signal, error });
    }
    this.failures++;
    if (this.failures > (this.opts.maxConsecutiveFailures ?? 8)) {
      return this.setStatus({ state: "failed", exitCode: code, signal, error: error ?? `sidecar keeps exiting (${signal ?? code})` });
    }
    const delay = Math.min((this.opts.backoffBaseMs ?? 250) * 2 ** (this.failures - 1), this.opts.backoffMaxMs ?? 10_000);
    this.status.restarts++;
    this.setStatus({ state: "restarting", exitCode: code, signal, error, retryInMs: delay });
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (!this.stopping) this.spawnChild();
    }, delay);
  }
}
