/**
 * App: the multi-project layer. Owns the shared model/credential runtime,
 * the durable store, and one Host (pi runtime) per open project. Every
 * event leaving a Host is tagged with its project id.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getAgentDir, initTheme } from "@earendil-works/pi-coding-agent";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { ApiError } from "./api.ts";
import { Policy } from "./guard.ts";
import { createModelRuntime, HARNESS_DIR, Host } from "./host.ts";
import type { HostFeatures, HostOptions } from "./host.ts";
import type { WireEvent } from "./host.ts";
import { installFeatures } from "./features/index.ts";
import { CompositeCredentialStore, credentialKeyFromEnv, EncryptedCredentialStore, piAuthStorage } from "./credentials.ts";
import { realpath } from "./fsutil.ts";
import { Store } from "./store.ts";
import type { ProjectRecord } from "./store.ts";

export interface AppOptions {
  agentDir?: string;
  offline?: boolean;
  /** Folders passed on the command line are trusted for project resources. */
  trustPaths?: string[];
  /** Register extra providers (e.g. the offline demo model); may return a default model. */
  setupModels?: (rt: ModelRuntime) => Promise<{ provider: string; id: string } | void> | { provider: string; id: string } | void;
  ephemeral?: boolean;
  storeFile?: string;
}

export function projectId(dir: string): string {
  let real = dir;
  try {
    real = realpath(dir);
  } catch {
    /* keep */
  }
  return crypto.createHash("sha256").update(real).digest("hex").slice(0, 12);
}

export class App {
  readonly agentDir: string;
  readonly store: Store;
  readonly policy: Policy;
  modelRuntime!: ModelRuntime;
  /** Feature modules contribute pi extensions, tools, resources and state (see features/index.ts). */
  features: HostFeatures = {};
  private opts: AppOptions;
  private hosts = new Map<string, Promise<Host>>();
  private listeners = new Set<(ev: WireEvent) => void>();
  private defaultModel: { provider: string; id: string } | undefined;

  constructor(opts: AppOptions = {}) {
    this.opts = opts;
    this.agentDir = opts.agentDir ?? getAgentDir();
    this.store = new Store(opts.storeFile ?? path.join(HARNESS_DIR, "state.json"));
    this.policy = new Policy(path.join(path.dirname(this.store.file), "policy.json"));
  }

  static async create(opts: AppOptions = {}) {
    const app = new App(opts);
    // pi extensions written for the TUI read its theme; without this they throw and take the sidecar down.
    initTheme();
    installFeatures(app);
    // Start from the cached catalog; the network refresh (~1.4s) runs after startup instead of delaying it.
    app.modelRuntime = await createModelRuntime(app.agentDir, false, await app.secureCredentials());
    if (!opts.offline) void app.modelRuntime.refresh({ allowNetwork: true }).then(() => app.refreshStates(), () => {});
    app.defaultModel = (await opts.setupModels?.(app.modelRuntime)) ?? undefined;
    return app;
  }

  /** Where credentials live: "keychain" (desktop, encrypted with an OS-keychain key) or pi's auth.json. */
  credentialStorage: "keychain" | "auth.json" = "auth.json";

  /**
   * In the desktop app Electron passes a key protected by the OS keychain. Providers in pi's auth.json
   * stay there (shared with the pi CLI); only Tandem-only credentials are stored AES-256-GCM encrypted.
   */
  private async secureCredentials() {
    const key = credentialKeyFromEnv();
    if (!key) return undefined;
    const local = new EncryptedCredentialStore(path.join(path.dirname(this.store.file), "credentials.enc"), key);
    const store = new CompositeCredentialStore(await piAuthStorage(path.join(this.agentDir, "auth.json")), local);
    await store.dropShadowed().catch((err) => console.error("credentials: cleanup failed:", err?.message ?? err));
    this.credentialStorage = "keychain";
    return store;
  }

  // ------------------------------------------------------------ events

  subscribe(fn: (ev: WireEvent) => void) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit(ev: WireEvent) {
    for (const fn of this.listeners) {
      try {
        fn(ev);
      } catch {
        /* isolate listeners */
      }
    }
  }

  // ---------------------------------------------------------- projects

  projects(): (ProjectRecord & { open: boolean })[] {
    return [...this.store.data.projects]
      .filter((p) => fs.existsSync(p.path))
      .sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || b.lastOpened - a.lastOpened)
      .map((p) => ({ ...p, open: this.hosts.has(p.id) }));
  }

  /** Register (if new) and start a project; returns its record. */
  async openProject(dir: string): Promise<ProjectRecord> {
    const abs = path.resolve(dir);
    if (!fs.statSync(abs, { throwIfNoEntry: false })?.isDirectory()) throw new ApiError("bad_request", `not a folder: ${abs}`);
    const id = projectId(abs);
    let rec = this.store.data.projects.find((p) => p.id === id);
    if (!rec) {
      rec = { id, path: abs, name: path.basename(abs) || abs, lastOpened: Date.now() };
      this.store.data.projects.push(rec);
    }
    rec.lastOpened = Date.now();
    this.store.save();
    await this.host(id);
    this.emit({ t: "projects", projects: this.projects() });
    return rec;
  }

  removeProject(id: string) {
    this.store.data.projects = this.store.data.projects.filter((p) => p.id !== id);
    this.store.save();
    const h = this.hosts.get(id);
    this.hosts.delete(id);
    h?.then((x) => x.dispose()).catch(() => {});
    this.emit({ t: "projects", projects: this.projects() });
  }

  pinProject(id: string, pinned: boolean) {
    const rec = this.store.data.projects.find((p) => p.id === id);
    if (rec) {
      rec.pinned = pinned || undefined;
      this.store.save();
    }
    this.emit({ t: "projects", projects: this.projects() });
  }

  /** The Host for a project, started on first use. Defaults to the most recent project. */
  host(id?: string): Promise<Host> {
    // Live child sessions are hosts without a project record.
    const live = id ? this.hosts.get(id) : undefined;
    if (live) return live;
    const rec = id ? this.store.data.projects.find((p) => p.id === id) : this.projects()[0];
    if (!rec) return Promise.reject(new ApiError("not_found", id ? `unknown project ${id}` : "no project open"));
    return this.hosts.get(rec.id) ?? this.startHost(rec.id, rec.path, { trustProject: (this.opts.trustPaths ?? []).some((t) => projectId(t) === rec.id) });
  }

  /** Start a Host (a project, or a child session) whose events are forwarded tagged with its id. */
  startHost(id: string, cwd: string, extra: Partial<HostOptions> = {}): Promise<Host> {
    const h = Host.create({
      cwd,
      id,
      agentDir: this.agentDir,
      offline: this.opts.offline,
      ephemeral: this.opts.ephemeral,
      modelRuntime: this.modelRuntime,
      setupModels: () => this.defaultModel,
      store: this.store,
      policy: this.policy,
      features: this.features,
      ...extra,
    } as any).then((host) => {
      host.subscribe((ev) => this.emit({ ...ev, p: id }));
      return host;
    });
    h.catch(() => this.hosts.delete(id));
    this.hosts.set(id, h);
    return h;
  }

  /** Forget a host started with startHost (the caller disposes it). */
  dropHost(id: string) {
    this.hosts.delete(id);
  }

  openHosts(): Promise<Host[]> {
    return Promise.all([...this.hosts.values()]);
  }

  // ------------------------------------------------------- models/keys

  async listModels() {
    const rt = this.modelRuntime;
    const availableModels = await rt.getAvailable();
    const available = new Set(availableModels.map((m: any) => `${m.provider}/${m.id}`));
    const ready = new Set(availableModels.map((m: any) => m.provider));
    const stored = new Set((await rt.listCredentials()).map((c: any) => c.providerId));
    const providers = rt.getProviders().map((p: any) => ({
      id: p.id,
      name: p.name ?? p.id,
      stored: stored.has(p.id),
      configured: ready.has(p.id),
      oauth: rt.isUsingOAuth(p.id),
      authTypes: authTypes(p),
      custom: !!this.customProviders()[p.id],
    }));
    const models = rt.getModels().map((m: any) => ({
      provider: m.provider,
      id: m.id,
      name: m.name ?? m.id,
      reasoning: !!m.reasoning,
      contextWindow: m.contextWindow,
      cost: m.cost ? { input: m.cost.input, output: m.cost.output } : undefined,
      available: available.has(`${m.provider}/${m.id}`),
    }));
    return { providers, models };
  }

  async setApiKey(provider: string, key: string) {
    if (!this.modelRuntime.getProvider(provider)) throw new ApiError("not_found", `unknown provider ${provider}`);
    await this.modelRuntime.login(provider, "api_key", {
      prompt: async (p: any) => (p.type === "secret" ? key : p.type === "select" ? p.options?.[0]?.id ?? "" : ""),
      notify: () => {},
    } as any);
    await this.modelRuntime.settleCredentialWrites();
    await this.refreshStates();
  }

  async removeApiKey(provider: string) {
    await this.modelRuntime.logout(provider);
    await this.refreshStates();
  }

  customProviders(): Record<string, any> {
    return this.store.setting<Record<string, any>>("customProviders", {});
  }

  async refreshStates() {
    for (const h of await this.openHosts()) h.pushState();
  }

  private disposers: (() => void)[] = [];
  onDispose(fn: () => void) {
    this.disposers.push(fn);
  }

  async dispose() {
    for (const fn of this.disposers) {
      try {
        fn();
      } catch {
        /* ignore */
      }
    }
    this.store.flush();
    for (const h of await this.openHosts().catch(() => [])) await h.dispose().catch(() => {});
  }
}

function authTypes(p: any): string[] {
  const out: string[] = [];
  if (p?.auth?.apiKey || p?.auth?.api_key || p?.apiKey) out.push("api_key");
  if (p?.auth?.oauth || p?.oauth) out.push("oauth");
  return out.length ? out : ["api_key"];
}
