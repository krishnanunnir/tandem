/**
 * Transport-neutral API: `call(method, params)` plus the App event stream.
 * Both the HTTP/SSE server (browser, LAN Web UI) and the stdio NDJSON RPC
 * (Electron main) dispatch through this one table, so every frontend sees
 * exactly the same contract. See docs/protocol.md.
 */

import fs from "node:fs";
import path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { MODES } from "./guard.ts";
import type { Mode } from "./guard.ts";
import type { App } from "./app.ts";
import type { Host } from "./host.ts";
import { liveChildHost } from "./features/children.ts";

export type Params = Record<string, any>;
type Handler = (p: Params, app: App) => unknown | Promise<unknown>;

export class ApiError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

const str = (v: unknown, name: string, max = 200_000): string => {
  if (typeof v !== "string") throw new ApiError("bad_request", `${name} must be a string`);
  if (v.length > max) throw new ApiError("bad_request", `${name} is too long`);
  return v;
};
/** Compare paths after resolving symlinks (macOS /var -> /private/var, Windows case). */
export function samePath(a?: string, b?: string): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  const real = (p: string) => {
    try {
      return fs.realpathSync.native(p);
    } catch {
      return path.resolve(p);
    }
  };
  const ra = real(a);
  const rb = real(b);
  return process.platform === "win32" || process.platform === "darwin" ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

const sectionName = (v: unknown) => {
  const name = str(v, "name", 200).replace(/\s+/g, " ").trim().slice(0, 60);
  if (!name) throw new ApiError("bad_request", "name is required");
  return name;
};

const pageLimit = (v: unknown) => {
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > 100_000) throw new ApiError("bad_request", "limit must be a positive integer");
  return v;
};
const optStr = (v: unknown, name: string, max = 200_000) => (v === undefined || v === null ? undefined : str(v, name, max));

/** Resolve the Host a project-scoped call targets. */
const host = (p: Params, app: App): Promise<Host> => app.host(optStr(p.projectId, "projectId", 64));

/** Registry of extra methods contributed by feature modules (MCP, providers, workspace…). */
const extra = new Map<string, Handler>();
export function registerMethod(name: string, fn: Handler) {
  extra.set(name, fn);
}

/** Settings the app manages through dedicated methods; never read or written raw. */
const INTERNAL_SETTING = /^(lan\.|plugins$|mcpControl\.)/;
function publicSettings(app: App) {
  return Object.fromEntries(Object.entries(app.store.data.settings).filter(([k]) => !INTERNAL_SETTING.test(k)));
}

const methods: Record<string, Handler> = {
  // ------------------------------------------------------------ app
  "app.info": (_p, app) => ({ projects: app.projects(), methods: methodNames(), credentialStorage: app.credentialStorage, platform: process.platform }),
  "projects.list": (_p, app) => app.projects(),
  "projects.open": async (p, app) => {
    const dir = str(p.path, "path", 4096).trim();
    // A relative path would resolve against the sidecar's own cwd, which the user never chose.
    if (!path.isAbsolute(dir)) throw new ApiError("bad_request", "path must be absolute");
    return app.openProject(dir);
  },
  "projects.openScratch": (_p, app) => app.openScratch(),
  "projects.remove": (p, app) => (app.removeProject(str(p.id, "id", 64)), app.projects()),
  "projects.pin": (p, app) => (app.pinProject(str(p.id, "id", 64), !!p.pinned), app.projects()),
  "settings.get": (_p, app) => publicSettings(app),
  "settings.set": (p, app) => {
    const key = str(p.key, "key", 100);
    if (!/^[a-zA-Z][\w.]*$/.test(key)) throw new ApiError("bad_request", "invalid setting key");
    // Paired devices, plugin enablement and the MCP control server have their own methods.
    if (INTERNAL_SETTING.test(key)) throw new ApiError("bad_request", `${key} is managed by the app`);
    app.store.setSetting(key, p.value);
    return publicSettings(app);
  },

  // --------------------------------------------------------- models
  "models.list": (_p, app) => app.listModels(),
  "providers.setKey": async (p, app) => {
    const key = str(p.key, "key", 8000).trim();
    if (!key) throw new ApiError("bad_request", "key required");
    await app.setApiKey(str(p.provider, "provider", 200), key);
    return app.listModels();
  },
  "providers.removeKey": async (p, app) => (await app.removeApiKey(str(p.provider, "provider", 200)), app.listModels()),

  // ----------------------------------------------- project: session
  snapshot: async (p, app) => (await host(p, app)).snapshot(),
  state: async (p, app) => (await host(p, app)).state(),
  prompt: async (p, app) => {
    const h = await host(p, app);
    const text = str(p.text, "text").trim();
    const images = Array.isArray(p.images) ? p.images.slice(0, 8) : undefined;
    if (!text && !images?.length) throw new ApiError("bad_request", "text required");
    return { status: await h.prompt(text, p.as === "steer" ? "steer" : p.as === "followUp" ? "followUp" : undefined, images) };
  },
  bash: async (p, app) => {
    const h = await host(p, app);
    const command = str(p.command, "command", 20_000).trim();
    if (!command) throw new ApiError("bad_request", "command required");
    try {
      return h.bash(command, !!p.exclude);
    } catch (e: any) {
      throw new ApiError("conflict", e.message);
    }
  },
  abort: async (p, app) => ({ restored: await (await host(p, app)).abort() }),
  approve: async (p, app) => ({
    ok: (await host(p, app)).approve(str(p.id, "id", 100), {
      allow: !!p.allow,
      remember: p.remember === "session" || p.remember === "project" ? p.remember : undefined,
      feedback: optStr(p.feedback, "feedback", 4000),
    }),
  }),
  "mode.set": async (p, app) => {
    if (!MODES.includes(p.mode)) throw new ApiError("bad_request", "unknown mode");
    const h = await host(p, app);
    h.setMode(p.mode as Mode);
    return h.state();
  },
  "model.set": async (p, app) => {
    const h = await host(p, app);
    await h.setModel(str(p.provider, "provider", 200), str(p.id, "id", 300));
    return h.state();
  },
  "thinking.set": async (p, app) => {
    const h = await host(p, app);
    const level = str(p.level, "level", 40);
    const levels = h.session.supportsThinking() ? h.session.getAvailableThinkingLevels() : [];
    if (level !== "off" && !levels.includes(level as any)) throw new ApiError("bad_request", `unsupported thinking level ${level}`);
    h.setThinking(level);
    return h.state();
  },
  compact: async (p, app) => {
    const h = await host(p, app);
    await h.compact(optStr(p.instructions, "instructions", 4000));
    return h.state();
  },
  // With `limit`, one page: { sessions, more }. Without, every session (Archived, the palette).
  "sessions.list": async (p, app) => {
    const h = await host(p, app);
    const query = optStr(p.query, "query", 200) ?? "";
    if (p.archived) return (await h.listSessionsPage(query, Infinity, true)).sessions;
    return p.limit === undefined ? h.listSessions(query) : h.listSessionsPage(query, pageLimit(p.limit));
  },
  "session.new": async (p, app) => {
    const h = await host(p, app);
    await h.newSession();
    return h.state();
  },
  "session.open": async (p, app) => {
    const h = await host(p, app);
    await h.openSession(str(p.path, "path", 4096));
    return h.state();
  },
  "session.rename": async (p, app) => {
    const h = await host(p, app);
    const name = str(p.name, "name", 500);
    const file = optStr(p.path, "path", 4096);
    if (!file || samePath(file, h.sessionFilePath)) {
      h.rename(name);
      return h.state();
    }
    const known = h.sessionFile(file);
    if (!known) throw new ApiError("not_found", "unknown session");
    // If that session is open in a live child/side host, rename it in memory too so it stays in sync.
    const child = liveChildHost(h.id, known);
    if (child) {
      child.rename(name);
      return h.state();
    }
    // Rename a session that isn't open: append pi's session-info entry to its file.
    SessionManager.open(known).appendSessionInfo(name.trim().slice(0, 120));
    h.emit({ t: "sessions_changed" });
    return h.state();
  },
  "session.forkPoints": async (p, app) => (await host(p, app)).forkPoints(),
  "session.fork": async (p, app) => ({ text: await (await host(p, app)).fork(str(p.entryId, "entryId", 200)) }),
  "session.flags": async (p, app) => {
    const h = await host(p, app);
    const file = str(p.path, "path", 4096);
    const known = h.sessionFile(file);
    if (!known) throw new ApiError("not_found", "unknown session");
    let section: string | undefined;
    if (p.section !== undefined) {
      // null / "" takes the session out of its section.
      section = p.section ? str(p.section, "section", 64) : "";
      if (section && !h.sections().some((x) => x.id === section)) throw new ApiError("not_found", "unknown section");
    }
    h.setSessionFlags(known, { pinned: p.pinned === undefined ? undefined : !!p.pinned, archived: p.archived === undefined ? undefined : !!p.archived, section });
    // The sidebar passes its page size so the answer replaces its list without growing it.
    if (p.listArchived) return (await h.listSessionsPage("", Infinity, true)).sessions; // the Archived pane
    return p.limit === undefined ? h.listSessions() : (await h.listSessionsPage("", pageLimit(p.limit))).sessions;
  },
  "sections.list": async (p, app) => (await host(p, app)).sections(),
  "sections.create": async (p, app) => {
    const h = await host(p, app);
    return h.setSections([...h.sections(), { id: crypto.randomUUID().slice(0, 8), name: sectionName(p.name) }]);
  },
  "sections.rename": async (p, app) => {
    const h = await host(p, app);
    const id = str(p.id, "id", 64);
    if (!h.sections().some((x) => x.id === id)) throw new ApiError("not_found", "unknown section");
    const name = sectionName(p.name);
    return h.setSections(h.sections().map((x) => (x.id === id ? { ...x, name } : x)));
  },
  "sections.delete": async (p, app) => {
    const h = await host(p, app);
    const id = str(p.id, "id", 64);
    return h.setSections(h.sections().filter((x) => x.id !== id));
  },
  "sections.reorder": async (p, app) => {
    const h = await host(p, app);
    if (!Array.isArray(p.ids)) throw new ApiError("bad_request", "ids must be an array");
    const list = h.sections();
    const byId = new Map(list.map((x) => [x.id, x]));
    const ids = p.ids.map((v: unknown) => str(v, "ids[]", 64));
    if (ids.length !== list.length || new Set(ids).size !== ids.length || !ids.every((id: string) => byId.has(id))) throw new ApiError("bad_request", "ids must list every section once");
    return h.setSections(ids.map((id: string) => byId.get(id)!));
  },
  "files.search": async (p, app) => (await host(p, app)).files(optStr(p.query, "query", 500) ?? "", 40),
  "trust.set": async (p, app) => {
    const h = await host(p, app);
    await h.setTrust(!!p.trusted);
    return h.state();
  },
  "rules.remove": async (p, app) => {
    const h = await host(p, app);
    h.guard.removeRule(str(p.key, "key", 2000));
    return h.state();
  },
};

export function methodNames() {
  return [...Object.keys(methods), ...extra.keys()].sort();
}

export async function dispatch(app: App, method: string, params: Params = {}): Promise<unknown> {
  const fn = methods[method] ?? extra.get(method);
  if (!fn) throw new ApiError("not_found", `unknown method ${method}`);
  if (params === null || typeof params !== "object" || Array.isArray(params)) throw new ApiError("bad_request", "params must be an object");
  return fn(params, app);
}

