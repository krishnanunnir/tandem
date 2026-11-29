/**
 * LAN Web UI: an optional second HTTP server bound to all interfaces so a
 * phone or tablet on the same network can use Tandem. Off by default.
 *
 *  - access requires pairing: a 6-digit code (shown in the app, valid 5 min,
 *    single use) is exchanged for a random device token
 *  - only SHA-256 hashes of device tokens are stored; devices can be revoked
 *  - failed pairing attempts are rate-limited (5 per minute, then a lockout)
 *  - no router ports are opened and no tunnel is created
 *  - paired devices get a narrower API than the desktop (DEVICE_METHODS): they
 *    can browse, chat, attach, queue, stop and switch models; answering Bash /
 *    Write / Edit approvals (allow once or deny) needs a per-device opt-in;
 *    modes, plan and goal, settings, credentials, plugins, MCP, permission
 *    rules, git changes, shell commands and remote access stay on the desktop
 */

import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import os from "node:os";
import { ApiError, registerMethod } from "../api.ts";
import type { App } from "../app.ts";
import { createServer } from "../server.ts";
import type { DevicePrincipal } from "../server.ts";

/** Everything a paired device may call. Anything else is desktop-only. */
const DEVICE_METHODS = new Set([
  "app.info", "projects.list", "projects.open", "models.list", "state", "snapshot",
  "sessions.list", "session.new", "session.open", "session.rename", "session.flags", "session.forkPoints", "session.fork", "session.resume",
  "prompt", "abort", "approve", "model.set", "thinking.set", "compact",
  "files.list", "files.read", "files.search", "git.status", "git.diff", "git.worktrees", "plan.list",
  "plugins.list", "plugins.asset", "services.list",
]);
/** Approvals a trusted device may answer; plan and goal approvals stay on the desktop. */
const DEVICE_APPROVABLE = new Set(["bash", "write", "edit"]);

interface Device {
  id: string;
  name: string;
  hash: string;
  created: number;
  lastSeen: number;
  /** May answer Bash / Write / Edit approvals (allow once or deny). Off by default. */
  approvals?: boolean;
}

const CODE_TTL = 5 * 60_000;
const hash = (t: string) => createHash("sha256").update(t).digest("hex");

export class Lan {
  private app: App;
  private srv: ReturnType<typeof createServer> | null = null;
  port = 0;
  private code = "";
  private codeExpires = 0;
  private failures: number[] = [];
  private lockedUntil = 0;

  constructor(app: App) {
    this.app = app;
  }

  private devices(): Device[] {
    return this.app.store.setting<Device[]>("lan.devices", []);
  }

  private saveDevices(d: Device[]) {
    this.app.store.setSetting("lan.devices", d);
  }

  urls() {
    if (!this.srv) return [];
    const out: string[] = [];
    for (const list of Object.values(os.networkInterfaces())) {
      for (const a of list ?? []) {
        if (a.internal || a.family !== "IPv4") continue;
        out.push(`http://${a.address}:${this.port}/`);
      }
    }
    return out;
  }

  status() {
    return {
      enabled: !!this.srv,
      port: this.port,
      urls: this.urls(),
      code: this.srv && Date.now() < this.codeExpires ? this.code : "",
      expiresAt: this.srv ? this.codeExpires : 0,
      devices: this.devices().map(({ hash: _h, ...d }) => d),
    };
  }

  private publish() {
    this.app.emit({ t: "lan", status: this.status() });
  }

  newCode() {
    this.code = String(randomInt(0, 1_000_000)).padStart(6, "0");
    this.codeExpires = Date.now() + CODE_TTL;
    this.publish();
  }

  private pair = (code: string, name: string): string | null => {
    const now = Date.now();
    if (now < this.lockedUntil) return null;
    this.failures = this.failures.filter((t) => now - t < 60_000);
    const ok = this.code && now < this.codeExpires && code.length === 6 && timingSafeEqual(Buffer.from(code), Buffer.from(this.code));
    if (!ok) {
      this.failures.push(now);
      if (this.failures.length >= 5) (this.lockedUntil = now + 60_000), (this.failures = []);
      return null;
    }
    const token = randomBytes(32).toString("base64url");
    const dev: Device = { id: randomBytes(6).toString("hex"), name: name || "Browser", hash: hash(token), created: now, lastSeen: now };
    this.saveDevices([...this.devices(), dev]);
    this.code = ""; // single use
    this.codeExpires = 0;
    this.publish();
    return token;
  };

  private deviceAuth = (token: string): DevicePrincipal | null => {
    if (!token || token.length > 200) return null;
    const h = hash(token);
    const list = this.devices();
    const dev = list.find((d) => d.hash === h);
    if (!dev) return null;
    if (Date.now() - dev.lastSeen > 60_000) (dev.lastSeen = Date.now()), this.saveDevices(list);
    return { id: dev.id, name: dev.name, approvals: !!dev.approvals };
  };

  /** What a paired device may do: see DEVICE_METHODS and DEVICE_APPROVABLE. */
  private authorizeDevice = async (dev: DevicePrincipal, method: string, params: Record<string, unknown>) => {
    if (!DEVICE_METHODS.has(method)) throw new ApiError("forbidden", "This is only available in the desktop app.");
    if (method !== "approve") return;
    if (!dev.approvals) throw new ApiError("forbidden", "This device isn't allowed to answer approvals. Allow it under Settings → Remote access on the desktop.");
    if (params.remember) throw new ApiError("forbidden", "\"Don't ask again\" rules can only be saved on the desktop.");
    const id = String(params.id ?? "");
    const req = (await this.app.openHosts()).flatMap((h) => h.guard.pendingRequests()).find((r) => r.id === id);
    if (!req) throw new ApiError("not_found", "no such approval");
    if (!DEVICE_APPROVABLE.has(req.toolName)) throw new ApiError("forbidden", "Approve this on the desktop.");
  };

  setApprovals(id: string, on: boolean) {
    const list = this.devices();
    const dev = list.find((d) => d.id === id);
    if (!dev) throw new ApiError("not_found", "no such device");
    dev.approvals = on;
    this.saveDevices(list);
    this.publish();
    return this.status();
  }

  async enable(port?: number) {
    if (this.srv) return this.status();
    const want = Number(port) || this.app.store.setting<number>("lan.port", 8790);
    const srv = createServer(this.app, { port: want, bind: "0.0.0.0", deviceAuth: this.deviceAuth, authorizeDevice: this.authorizeDevice, pair: this.pair });
    try {
      this.port = await srv.listen();
    } catch (err: any) {
      if (err?.code !== "EADDRINUSE") throw err;
      const fallback = createServer(this.app, { port: 0, bind: "0.0.0.0", deviceAuth: this.deviceAuth, authorizeDevice: this.authorizeDevice, pair: this.pair });
      this.port = await fallback.listen();
      this.srv = fallback;
    }
    this.srv ??= srv;
    this.app.store.setSetting("lan.enabled", true);
    this.newCode();
    return this.status();
  }

  async disable() {
    await this.srv?.close();
    this.srv = null;
    this.port = 0;
    this.code = "";
    this.app.store.setSetting("lan.enabled", false);
    this.publish();
    return this.status();
  }

  revoke(id: string) {
    this.saveDevices(this.devices().filter((d) => d.id !== id));
    this.publish();
    return this.status();
  }
}

const lans = new WeakMap<App, Lan>();
export function lanFor(app: App) {
  let l = lans.get(app);
  if (!l) lans.set(app, (l = new Lan(app)));
  return l;
}

export function registerLan() {
  registerMethod("lan.status", (_p, app) => lanFor(app).status());
  registerMethod("lan.enable", (p, app) => lanFor(app).enable(p.port));
  registerMethod("lan.disable", (_p, app) => lanFor(app).disable());
  registerMethod("lan.newCode", (_p, app) => {
    const l = lanFor(app);
    if (!l.status().enabled) throw new ApiError("bad_request", "remote access is off");
    l.newCode();
    return l.status();
  });
  registerMethod("lan.revoke", (p, app) => lanFor(app).revoke(String(p.id ?? "")));
  registerMethod("lan.setDeviceApprovals", (p, app) => lanFor(app).setApprovals(String(p.id ?? ""), !!p.enabled));
}
