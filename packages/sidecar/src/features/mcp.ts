/**
 * MCP servers through pi's built-in MCP extension. Configuration lives in pi's
 * standard files (user `~/.pi/agent/mcp.json`, project `.pi/mcp.json`), so it is
 * shared with the pi CLI and uses the same format as Claude Desktop / Cursor.
 * Every MCP tool call still goes through the Harness permission guard.
 */

import fs from "node:fs";
import path from "node:path";
import { createMcpExtension, createToolSearchExtension } from "@earendil-works/pi-coding-agent";
import { ApiError, registerMethod } from "../api.ts";
import type { Params } from "../api.ts";
import type { App } from "../app.ts";
import type { Host } from "../host.ts";

const NAME = /^[A-Za-z0-9_-]{1,64}$/;

export function mcpExtensions() {
  return [createMcpExtension(), createToolSearchExtension()];
}

function files(app: App, h?: Host) {
  return { user: path.join(app.agentDir, "mcp.json"), project: h ? path.join(h.cwd, ".pi", "mcp.json") : undefined };
}

function read(file: string | undefined): any {
  if (!file) return {};
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) ?? {};
  } catch {
    return {};
  }
}

function write(file: string, data: any) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, file);
}

const host = (p: Params, app: App) => app.host(typeof p.projectId === "string" ? p.projectId : undefined).catch(() => undefined);

async function list(app: App, h?: Host) {
  const f = files(app, h);
  const tools = h ? (h.session.getAllTools() as any[]).map((t) => t.name as string) : [];
  const active = new Set(h ? h.session.getActiveToolNames() : []);
  const out: any[] = [];
  const seen = new Set<string>();
  const trusted = h ? h.state().trust.trusted : false;
  for (const [scope, file] of [["project", trusted ? f.project : undefined], ["user", f.user]] as const) {
    const servers = read(file).mcpServers ?? {};
    for (const [name, cfg] of Object.entries<any>(servers)) {
      if (seen.has(name)) continue;
      seen.add(name);
      const key = `mcp__${name.replace(/[^A-Za-z0-9_]/g, "_")}__`;
      const own = tools.filter((t) => t.startsWith(key));
      out.push({
        name,
        scope,
        command: cfg.command,
        args: cfg.args,
        url: cfg.url,
        description: cfg.description,
        enabled: cfg.enabled !== false,
        tools: own.length,
        activeTools: own.filter((t) => active.has(t)).length,
        status: cfg.enabled === false ? "disabled" : own.length ? "connected" : "pending",
      });
    }
  }
  if (h && f.project && !trusted && Object.keys(read(f.project).mcpServers ?? {}).length) {
    out.push({ name: "(project servers)", scope: "project", status: "untrusted", tools: 0, enabled: false, note: "Trust this project to load .pi/mcp.json" });
  }
  return out;
}

async function reloadAll(app: App) {
  for (const h of await app.openHosts()) {
    try {
      if (!h.state().busy) await h.session.reload?.();
      h.pushState();
    } catch {
      /* best effort */
    }
  }
}

export function registerMcp() {
  registerMethod("mcp.list", async (p, app) => list(app, await host(p, app)));
  registerMethod("mcp.add", async (p, app) => {
    const h = await host(p, app);
    const name = String(p.name ?? "").trim();
    if (!NAME.test(name)) throw new ApiError("bad_request", "name: letters, digits, '_' or '-'");
    const scope = p.scope === "project" ? "project" : "user";
    const f = files(app, h);
    const file = scope === "project" ? f.project : f.user;
    if (!file) throw new ApiError("bad_request", "open a project first");
    const entry: Record<string, unknown> = {};
    if (typeof p.url === "string" && p.url.trim()) {
      const u = new URL(p.url.trim());
      if (u.protocol !== "http:" && u.protocol !== "https:") throw new ApiError("bad_request", "url must be http(s)");
      entry.url = u.toString();
      if (p.headers && typeof p.headers === "object") entry.headers = p.headers;
    } else if (typeof p.command === "string" && p.command.trim()) {
      entry.command = p.command.trim();
      if (Array.isArray(p.args)) entry.args = p.args.map(String);
      if (p.env && typeof p.env === "object") entry.env = Object.fromEntries(Object.entries(p.env).map(([k, v]) => [k, String(v)]));
    } else throw new ApiError("bad_request", "command (stdio) or url (HTTP) required");
    if (typeof p.description === "string" && p.description.trim()) entry.description = p.description.trim().slice(0, 300);
    const data = read(file);
    data.mcpServers = { ...(data.mcpServers ?? {}), [name]: entry };
    write(file, data);
    await reloadAll(app);
    return list(app, h);
  });
  registerMethod("mcp.remove", async (p, app) => {
    const h = await host(p, app);
    const name = String(p.name ?? "");
    const f = files(app, h);
    const file = p.scope === "project" ? f.project : f.user;
    if (!file) throw new ApiError("bad_request", "unknown scope");
    const data = read(file);
    if (!data.mcpServers?.[name]) throw new ApiError("not_found", `no server named ${name}`);
    delete data.mcpServers[name];
    write(file, data);
    await reloadAll(app);
    return list(app, h);
  });
  registerMethod("mcp.setEnabled", async (p, app) => {
    const h = await host(p, app);
    const name = String(p.name ?? "");
    const f = files(app, h);
    const file = p.scope === "project" ? f.project : f.user;
    if (!file) throw new ApiError("bad_request", "unknown scope");
    const data = read(file);
    if (!data.mcpServers?.[name]) throw new ApiError("not_found", `no server named ${name}`);
    if (p.enabled) delete data.mcpServers[name].enabled;
    else data.mcpServers[name].enabled = false;
    write(file, data);
    await reloadAll(app);
    return list(app, h);
  });
}
