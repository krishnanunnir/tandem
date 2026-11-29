/**
 * Plugin resident services and the message bus.
 *
 * Services: long-running processes a plugin declares (`contributes.services`).
 * They start when the plugin is enabled, restart with backoff if they crash,
 * and stop when it is disabled. Output is kept in a small ring buffer.
 *
 * Message bus: topics carrying small JSON payloads between the UI, plugin
 * panels and widgets (via postMessage in the renderer) and services (one JSON
 * line per message on stdin/stdout: `{"bus": {"topic": "...", "data": ...}}`).
 * Bus messages are delivered to every client as `bus` events.
 */

import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import path from "node:path";
import readline from "node:readline";
import { ApiError, registerMethod } from "../api.ts";
import type { App } from "../app.ts";

export interface ServiceSpec {
  id: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

interface Running {
  key: string;
  pluginId: string;
  spec: ServiceSpec;
  dir: string;
  proc?: ChildProcess;
  status: "starting" | "running" | "restarting" | "stopped" | "failed";
  starts: number[];
  log: string[];
  stopping: boolean;
  pid?: number;
}

const TOPIC = /^[\w.:-]{1,100}$/;
const MAX_LOG = 200;

export class Services {
  private app: App;
  private running = new Map<string, Running>();
  constructor(app: App) {
    this.app = app;
  }

  /** Make the set of running services match the enabled plugins. */
  sync(wanted: { pluginId: string; dir: string; spec: ServiceSpec }[]) {
    const keys = new Set(wanted.map((w) => `${w.pluginId}:${w.spec.id}`));
    for (const [key, r] of this.running) if (!keys.has(key)) this.stop(r);
    for (const w of wanted) {
      const key = `${w.pluginId}:${w.spec.id}`;
      const cur = this.running.get(key);
      if (cur && JSON.stringify(cur.spec) === JSON.stringify(w.spec) && cur.status !== "stopped" && cur.status !== "failed") continue;
      if (cur) this.stop(cur);
      const r: Running = { key, pluginId: w.pluginId, spec: w.spec, dir: w.dir, status: "starting", starts: [], log: [], stopping: false };
      this.running.set(key, r);
      this.start(r);
    }
  }

  private start(r: Running) {
    const now = Date.now();
    r.starts = r.starts.filter((t) => now - t < 60_000);
    if (r.starts.length >= 5) {
      r.status = "failed";
      this.push(r, "[harness] crashed 5 times within a minute; not restarting");
      return this.changed();
    }
    r.starts.push(now);
    const env: NodeJS.ProcessEnv = { ...process.env, ...(r.spec.env ?? {}), HARNESS_PLUGIN_ID: r.pluginId, HARNESS_SERVICE_ID: r.spec.id };
    delete env.HARNESS_CRED_KEY;
    delete env.ELECTRON_RUN_AS_NODE;
    // "node" means the runtime Harness itself runs on (works in the packaged app without Node on PATH).
    let command = r.spec.command;
    if (command === "node") {
      command = process.execPath;
      if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = "1";
    }
    let proc: ChildProcess;
    try {
      proc = spawn(command, r.spec.args ?? [], { cwd: r.dir, env, stdio: ["pipe", "pipe", "pipe"], detached: process.platform !== "win32" });
    } catch (err: any) {
      r.status = "failed";
      this.push(r, `[harness] failed to start: ${err?.message ?? err}`);
      return this.changed();
    }
    r.proc = proc;
    r.pid = proc.pid;
    r.status = "running";
    proc.on("error", (err) => this.push(r, `[harness] ${err.message}`));
    readline.createInterface({ input: proc.stdout! }).on("line", (line) => {
      if (line.startsWith('{"bus"')) {
        try {
          const m = JSON.parse(line).bus;
          if (m && TOPIC.test(String(m.topic))) return this.publish(String(m.topic), m.data, `service:${r.key}`);
        } catch {
          /* fall through to log */
        }
      }
      this.push(r, line);
    });
    readline.createInterface({ input: proc.stderr! }).on("line", (line) => this.push(r, line));
    proc.stdin?.on("error", () => {});
    proc.on("exit", (code, signal) => {
      r.proc = undefined;
      if (r.stopping) {
        r.status = "stopped";
        return this.changed();
      }
      this.push(r, `[harness] exited (${signal ?? code}); restarting`);
      r.status = "restarting";
      this.changed();
      setTimeout(() => !r.stopping && this.start(r), Math.min(500 * 2 ** (r.starts.length - 1), 10_000));
    });
    this.changed();
  }

  private stop(r: Running) {
    r.stopping = true;
    this.running.delete(r.key);
    const p = r.proc;
    if (!p) return;
    const kill = (sig: NodeJS.Signals) => {
      try {
        if (process.platform !== "win32" && p.pid) process.kill(-p.pid, sig);
        else p.kill(sig);
      } catch {
        /* already gone */
      }
    };
    kill("SIGTERM");
    setTimeout(() => p.exitCode === null && kill("SIGKILL"), 2000).unref();
  }

  stopAll() {
    for (const r of [...this.running.values()]) this.stop(r);
  }

  private push(r: Running, line: string) {
    r.log.push(line.slice(0, 2000));
    if (r.log.length > MAX_LOG) r.log.splice(0, r.log.length - MAX_LOG);
  }

  private changed() {
    this.app.emit({ t: "services", services: this.list() });
  }

  list() {
    return [...this.running.values()].map((r) => ({ key: r.key, pluginId: r.pluginId, id: r.spec.id, status: r.status, pid: r.pid, restarts: Math.max(0, r.starts.length - 1) }));
  }

  logs(key: string) {
    return this.running.get(key)?.log ?? [];
  }

  publish(topic: string, data: unknown, from: string) {
    if (!TOPIC.test(topic)) throw new ApiError("bad_request", "invalid topic");
    const json = JSON.stringify(data ?? null);
    if (json.length > 65_536) throw new ApiError("too_large", "bus messages are limited to 64 KB");
    this.app.emit({ t: "bus", topic, data: JSON.parse(json), from });
    const line = JSON.stringify({ bus: { topic, data: JSON.parse(json), from } }) + "\n";
    for (const r of this.running.values()) if (r.proc?.stdin?.writable && `service:${r.key}` !== from) r.proc.stdin.write(line);
  }
}

const all = new WeakMap<App, Services>();
export function servicesFor(app: App) {
  let s = all.get(app);
  if (!s) all.set(app, (s = new Services(app)));
  return s;
}

export function registerServices() {
  registerMethod("services.list", (_p, app) => servicesFor(app).list());
  registerMethod("services.logs", (p, app) => ({ lines: servicesFor(app).logs(String(p.key ?? "")) }));
  registerMethod("bus.publish", (p, app) => {
    const topic = String(p.topic ?? "");
    const from = typeof p.from === "string" && /^[\w.:-]{1,100}$/.test(p.from) ? `ui:${p.from}` : "ui";
    servicesFor(app).publish(topic, p.data, from);
    return { ok: true };
  });
}

export function serviceDir(pluginDir: string) {
  return path.resolve(pluginDir);
}
