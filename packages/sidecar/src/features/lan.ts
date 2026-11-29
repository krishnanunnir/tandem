/**
 * LAN Web UI: an optional second HTTP server bound to all interfaces so a
 * phone or tablet on the same network can use Harness. Off by default.
 *
 *  - access requires pairing: a 6-digit code (shown in the app, valid 5 min,
 *    single use) is exchanged for a random device token
 *  - only SHA-256 hashes of device tokens are stored; devices can be revoked
 *  - failed pairing attempts are rate-limited (5 per minute, then a lockout)
 *  - no router ports are opened and no tunnel is created
 */

import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import os from "node:os";
import { ApiError, registerMethod } from "../api.ts";
import type { App } from "../app.ts";
import { createServer } from "../server.ts";

interface Device {
  id: string;
  name: string;
  hash: string;
  created: number;
  lastSeen: number;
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

  private deviceAuth = (token: string): boolean => {
    if (!token || token.length > 200) return false;
    const h = hash(token);
    const list = this.devices();
    const dev = list.find((d) => d.hash === h);
    if (!dev) return false;
    if (Date.now() - dev.lastSeen > 60_000) (dev.lastSeen = Date.now()), this.saveDevices(list);
    return true;
  };

  async enable(port?: number) {
    if (this.srv) return this.status();
    const want = Number(port) || this.app.store.setting<number>("lan.port", 8790);
    const srv = createServer(this.app, { port: want, bind: "0.0.0.0", deviceAuth: this.deviceAuth, pair: this.pair });
    try {
      this.port = await srv.listen();
    } catch (err: any) {
      if (err?.code !== "EADDRINUSE") throw err;
      const fallback = createServer(this.app, { port: 0, bind: "0.0.0.0", deviceAuth: this.deviceAuth, pair: this.pair });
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
}
