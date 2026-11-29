/**
 * Plugins: folders with a `plugin.json` manifest that extend both the agent
 * and the desktop app.
 *
 *   contributes.commands    slash commands that expand to prompts
 *   contributes.skills      pi skills directory            (agent)
 *   contributes.prompts     pi prompt templates directory  (agent)
 *   contributes.extensions  pi extension modules — run code, so a plugin that
 *                           has them is installed disabled until you enable it
 *   contributes.themes      CSS themes for the UI
 *   contributes.panels      HTML pages shown in the Work Panel (sandboxed iframe)
 *   contributes.mcpServers  MCP servers, active while the plugin is enabled
 *
 * Installed plugins live in ~/.harness/plugins/<id>. The marketplace lists the
 * plugins bundled with Tandem plus an optional remote index (setting
 * `plugins.indexUrl`, a JSON array of {id, name, description, source}).
 */

import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ApiError, registerMethod } from "../api.ts";
import type { App } from "../app.ts";
import { HARNESS_DIR } from "../host.ts";
import { servicesFor } from "./services.ts";

/**
 * Bundled plugins dir. From the sources: packages/sidecar/plugins. The desktop
 * bundler (apps/desktop/scripts/build.mjs) copies it next to dist/sidecar.mjs
 * and defines __HARNESS_PLUGINS_REL__ = "plugins" (relative to the bundle).
 * HARNESS_PLUGINS_DIR overrides both.
 */
declare const __HARNESS_PLUGINS_REL__: string | undefined;
const HERE = path.dirname(fileURLToPath(import.meta.url));
const BUNDLED = process.env.HARNESS_PLUGINS_DIR
  ? path.resolve(process.env.HARNESS_PLUGINS_DIR)
  : typeof __HARNESS_PLUGINS_REL__ === "string"
    ? path.resolve(HERE, __HARNESS_PLUGINS_REL__)
    : path.resolve(HERE, "..", "..", "plugins");
const ID = /^[a-z0-9][a-z0-9-]{1,60}$/;

export interface Manifest {
  id: string;
  name: string;
  version?: string;
  description?: string;
  author?: string;
  contributes?: {
    commands?: { name: string; description?: string; prompt: string }[];
    skills?: string;
    prompts?: string;
    extensions?: string[];
    themes?: { id: string; name: string; css: string; dark?: boolean }[];
    panels?: { id: string; title: string; html: string }[];
    /** Floating windows the user can open from the palette (sandboxed iframes). */
    widgets?: { id: string; title: string; html: string; width?: number; height?: number }[];
    /** Composer completions: typing `trigger` offers these items. */
    completions?: { trigger: string; items: { label: string; insert?: string; description?: string }[] }[];
    /** Long-running processes started while the plugin is enabled. */
    services?: { id: string; command: string; args?: string[]; env?: Record<string, string> }[];
    mcpServers?: Record<string, any>;
  };
}

function pluginsDir() {
  return path.join(HARNESS_DIR, "plugins");
}

function readManifest(dir: string): Manifest {
  const file = path.join(dir, "plugin.json");
  let m: any;
  try {
    m = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err: any) {
    throw new ApiError("bad_plugin", `cannot read ${file}: ${err?.message ?? err}`);
  }
  if (!m || typeof m !== "object" || !ID.test(String(m.id ?? ""))) throw new ApiError("bad_plugin", "plugin.json needs an id (lowercase letters, digits, '-')");
  if (typeof m.name !== "string" || !m.name.trim()) throw new ApiError("bad_plugin", "plugin.json needs a name");
  // Every contributed path must stay inside the plugin folder.
  const c = m.contributes ?? {};
  const rel = [c.skills, c.prompts, ...(c.extensions ?? []), ...(c.themes ?? []).map((t: any) => t.css), ...(c.panels ?? []).map((p: any) => p.html), ...(c.widgets ?? []).map((w: any) => w.html)].filter(Boolean);
  for (const comp of c.completions ?? []) {
    if (typeof comp?.trigger !== "string" || !/^[#!%&~^$]{1}$/.test(comp.trigger)) throw new ApiError("bad_plugin", "completion triggers must be one of # ! % & ~ ^ $");
  }
  for (const svc of c.services ?? []) {
    if (!/^[\w-]{1,40}$/.test(String(svc?.id)) || typeof svc?.command !== "string") throw new ApiError("bad_plugin", "services need an id and a command");
  }
  for (const r of rel) {
    const abs = path.resolve(dir, String(r));
    if (!abs.startsWith(path.resolve(dir) + path.sep)) throw new ApiError("bad_plugin", `path escapes the plugin folder: ${r}`);
  }
  return m as Manifest;
}

/** Extensions run code in the agent process and MCP servers launch programs: both need explicit enabling. */
function runsCode(m: Manifest) {
  return !!m.contributes?.extensions?.length || !!m.contributes?.services?.length || !!Object.keys(m.contributes?.mcpServers ?? {}).length;
}

/** What a plugin adds, for marketplace badges and filters. */
function kinds(m: Manifest): string[] {
  const c: any = m.contributes ?? {};
  const k: string[] = [];
  if (c.themes?.length) k.push("theme");
  if (c.panels?.length || c.widgets?.length) k.push("panel");
  if (c.commands?.length || c.prompts || c.completions?.length) k.push("commands");
  if (c.skills) k.push("skills");
  if (Object.keys(c.mcpServers ?? {}).length) k.push("mcp");
  if (c.extensions?.length) k.push("extension");
  if (c.services?.length) k.push("service");
  return k;
}

function flags(app: App): Record<string, { enabled: boolean }> {
  return app.store.setting<Record<string, { enabled: boolean }>>("plugins", {});
}

export function installed(app: App) {
  const dir = pluginsDir();
  if (!fs.existsSync(dir)) return [];
  const out: (Manifest & { dir: string; enabled: boolean; runsCode: boolean })[] = [];
  for (const name of fs.readdirSync(dir).sort()) {
    const pdir = path.join(dir, name);
    try {
      const m = readManifest(pdir);
      out.push({ ...m, dir: pdir, enabled: flags(app)[m.id]?.enabled ?? false, runsCode: runsCode(m) });
    } catch {
      /* skip broken plugin folders */
    }
  }
  return out;
}

/** pi resources contributed by enabled plugins. */
export function pluginResources(app: App) {
  const res = { skills: [] as string[], prompts: [] as string[], extensions: [] as string[] };
  for (const p of installed(app)) {
    if (!p.enabled) continue;
    const c = p.contributes ?? {};
    if (c.skills) res.skills.push(path.join(p.dir, c.skills));
    if (c.prompts) res.prompts.push(path.join(p.dir, c.prompts));
    for (const e of c.extensions ?? []) res.extensions.push(path.join(p.dir, e));
  }
  return res;
}

function run(cmd: string, args: string[], cwd?: string) {
  return new Promise<void>((resolve, reject) =>
    execFile(cmd, args, { cwd, timeout: 120_000 }, (err, _o, e) => (err ? reject(new ApiError("install_failed", String(e || err.message).trim())) : resolve())),
  );
}

/** Sync plugin MCP servers into the user mcp.json (tagged so they can be removed). */
function syncMcp(app: App) {
  const file = path.join(app.agentDir, "mcp.json");
  let data: any = {};
  try {
    data = JSON.parse(fs.readFileSync(file, "utf8")) ?? {};
  } catch {
    /* none */
  }
  const servers: Record<string, any> = { ...(data.mcpServers ?? {}) };
  for (const [k, v] of Object.entries<any>(servers)) if (v?.harnessPlugin) delete servers[k];
  for (const p of installed(app)) {
    if (!p.enabled) continue;
    for (const [name, cfg] of Object.entries<any>(p.contributes?.mcpServers ?? {})) servers[`${p.id}-${name}`.slice(0, 64)] = { ...cfg, harnessPlugin: p.id };
  }
  const before = JSON.stringify(data.mcpServers ?? {});
  if (before === JSON.stringify(servers)) return;
  data.mcpServers = servers;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
}

/** Start/stop plugin services to match the enabled plugins. */
export function syncServices(app: App) {
  const wanted: { pluginId: string; dir: string; spec: any }[] = [];
  for (const p of installed(app)) if (p.enabled) for (const spec of p.contributes?.services ?? []) wanted.push({ pluginId: p.id, dir: p.dir, spec });
  servicesFor(app).sync(wanted);
}

async function reload(app: App) {
  syncMcp(app);
  syncServices(app);
  for (const h of await app.openHosts()) {
    try {
      if (!h.state().busy) await h.session.reload?.();
      h.pushState();
    } catch {
      /* best effort */
    }
  }
  app.emit({ t: "plugins" });
}

async function installFrom(app: App, source: string) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "harness-plugin-"));
  try {
    let src: string;
    if (/^(https:\/\/|git@)[\w.@:/~-]+$/.test(source)) {
      await run("git", ["clone", "--depth", "1", "--", source, path.join(tmp, "src")]);
      fs.rmSync(path.join(tmp, "src", ".git"), { recursive: true, force: true });
      src = path.join(tmp, "src");
    } else if (source.startsWith("bundled:")) {
      src = path.join(BUNDLED, source.slice(8));
      if (!ID.test(source.slice(8)) || !fs.existsSync(src)) throw new ApiError("not_found", "no such bundled plugin");
    } else {
      const abs = path.resolve(source.replace(/^~(?=\/)/, os.homedir()));
      if (abs.endsWith(".piplug") && fs.statSync(abs, { throwIfNoEntry: false })?.isFile()) {
        await run("unzip", ["-q", abs, "-d", path.join(tmp, "src")]);
        const inner = fs.readdirSync(path.join(tmp, "src"));
        src = inner.length === 1 && fs.existsSync(path.join(tmp, "src", inner[0], "plugin.json")) ? path.join(tmp, "src", inner[0]) : path.join(tmp, "src");
      } else if (fs.statSync(abs, { throwIfNoEntry: false })?.isDirectory()) src = abs;
      else throw new ApiError("bad_request", "source must be a plugin folder, a .piplug file, a git URL or bundled:<id>");
    }
    const m = readManifest(src);
    const dest = path.join(pluginsDir(), m.id);
    fs.mkdirSync(pluginsDir(), { recursive: true });
    fs.rmSync(dest, { recursive: true, force: true });
    fs.cpSync(src, dest, { recursive: true, dereference: false, filter: (f) => !f.split(path.sep).includes(".git") });
    // Plugins that run code start disabled; the UI asks before enabling them.
    app.store.setSetting("plugins", { ...flags(app), [m.id]: { enabled: !runsCode(m) } });
    return m;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function view(p: ReturnType<typeof installed>[number]) {
  const c = p.contributes ?? {};
  return {
    id: p.id,
    name: p.name,
    version: p.version,
    description: p.description,
    author: p.author,
    enabled: p.enabled,
    runsCode: p.runsCode,
    kinds: kinds(p),
    contributes: {
      commands: c.commands ?? [],
      skills: !!c.skills,
      prompts: !!c.prompts,
      extensions: c.extensions?.length ?? 0,
      themes: (c.themes ?? []).map((t) => ({ id: t.id, name: t.name, dark: t.dark })),
      panels: (c.panels ?? []).map((x) => ({ id: x.id, title: x.title })),
      widgets: (c.widgets ?? []).map((x) => ({ id: x.id, title: x.title, width: x.width, height: x.height })),
      completions: (c.completions ?? []).map((x) => ({ trigger: x.trigger, items: (x.items ?? []).slice(0, 500) })),
      services: (c.services ?? []).map((x) => ({ id: x.id, command: x.command })),
      mcpServers: Object.keys(c.mcpServers ?? {}),
    },
  };
}

export function registerPlugins() {
  registerMethod("plugins.list", (_p, app) => installed(app).map(view));
  registerMethod("plugins.marketplace", async (_p, app) => {
    const have = new Set(installed(app).map((p) => p.id));
    const out: any[] = [];
    if (fs.existsSync(BUNDLED)) {
      for (const id of fs.readdirSync(BUNDLED).sort()) {
        try {
          const m = readManifest(path.join(BUNDLED, id));
          out.push({ id: m.id, name: m.name, version: m.version, description: m.description, author: m.author, source: `bundled:${id}`, installed: have.has(m.id), runsCode: runsCode(m), kinds: kinds(m) });
        } catch {
          /* skip */
        }
      }
    }
    const indexUrl = app.store.setting<string>("plugins.indexUrl", "");
    if (indexUrl.startsWith("https://")) {
      try {
        const r = await fetch(indexUrl, { signal: AbortSignal.timeout(5000) });
        const list: any = await r.json();
        for (const e of Array.isArray(list) ? list.slice(0, 500) : []) {
          if (!ID.test(String(e?.id)) || typeof e?.source !== "string" || out.some((x) => x.id === e.id)) continue;
          out.push({ id: e.id, name: String(e.name ?? e.id), version: typeof e.version === "string" ? e.version : undefined, description: String(e.description ?? ""), author: e.author, source: e.source, installed: have.has(e.id), remote: true, kinds: Array.isArray(e.kinds) ? e.kinds.map(String).slice(0, 8) : [] });
        }
      } catch {
        /* offline: bundled only */
      }
    }
    return out;
  });
  registerMethod("plugins.install", async (p, app) => {
    const source = String(p.source ?? "").trim();
    if (!source) throw new ApiError("bad_request", "source required");
    await installFrom(app, source);
    await reload(app);
    return installed(app).map(view);
  });
  registerMethod("plugins.uninstall", async (p, app) => {
    const id = String(p.id ?? "");
    if (!ID.test(id)) throw new ApiError("bad_request", "invalid id");
    fs.rmSync(path.join(pluginsDir(), id), { recursive: true, force: true });
    const f = { ...flags(app) };
    delete f[id];
    app.store.setSetting("plugins", f);
    await reload(app);
    return installed(app).map(view);
  });
  registerMethod("plugins.setEnabled", async (p, app) => {
    const id = String(p.id ?? "");
    if (!installed(app).some((x) => x.id === id)) throw new ApiError("not_found", "plugin not installed");
    app.store.setSetting("plugins", { ...flags(app), [id]: { enabled: !!p.enabled } });
    await reload(app);
    return installed(app).map(view);
  });
  registerMethod("plugins.asset", (p, app) => {
    const plugin = installed(app).find((x) => x.id === p.id && x.enabled);
    if (!plugin) throw new ApiError("not_found", "plugin not enabled");
    const c = plugin.contributes ?? {};
    const item = p.kind === "theme" ? c.themes?.find((t) => t.id === p.name)?.css : p.kind === "panel" ? c.panels?.find((x) => x.id === p.name)?.html : p.kind === "widget" ? c.widgets?.find((x) => x.id === p.name)?.html : undefined;
    if (!item) throw new ApiError("not_found", "no such asset");
    const file = path.resolve(plugin.dir, item);
    if (!file.startsWith(plugin.dir + path.sep)) throw new ApiError("forbidden", "bad path");
    return { content: fs.readFileSync(file, "utf8").slice(0, 2_000_000) };
  });
}
