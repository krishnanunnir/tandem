/**
 * MCP control server: lets another agent (Claude Code, Cursor, pi…) drive
 * Harness over the Model Context Protocol. Off by default; enable with the
 * setting `mcpControl.enabled` (Settings → Remote access) or HARNESS_MCP_CONTROL=1.
 *
 *  - loopback only (127.0.0.1), streamable-HTTP transport (JSON responses)
 *  - bearer token required; the URL and token are written to
 *    ~/.harness/mcp-control.json (mode 0600) for MCP client configuration
 *  - prompts sent this way still go through the normal permission guard, so
 *    edits and commands keep asking in the Harness window
 */

import { randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { registerMethod } from "../api.ts";
import type { App } from "../app.ts";
import { HARNESS_DIR } from "../host.ts";

const PROTOCOL = "2025-06-18";

const TOOLS = [
  { name: "harness_projects", description: "List the projects open in Harness with their status.", inputSchema: { type: "object", properties: {} } },
  {
    name: "harness_prompt",
    description: "Send a message to the Harness agent in a project and wait for it to finish (or time out). Tool approvals still appear in the Harness window.",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "The message for the agent" },
        projectId: { type: "string", description: "Project id from harness_projects (default: most recent)" },
        waitSeconds: { type: "number", description: "How long to wait for the answer (default 120, max 900)" },
      },
      required: ["text"],
    },
  },
  {
    name: "harness_status",
    description: "Current status of a project's agent: busy, mode, model, pending approvals, context usage.",
    inputSchema: { type: "object", properties: { projectId: { type: "string" } } },
  },
  {
    name: "harness_transcript",
    description: "The last messages of a project's current session as plain text.",
    inputSchema: { type: "object", properties: { projectId: { type: "string" }, limit: { type: "number", description: "Messages to return (default 20)" } } },
  },
];

function text(t: string, isError = false) {
  return { content: [{ type: "text", text: t }], ...(isError ? { isError: true } : {}) };
}

function transcriptText(messages: any[], limit: number) {
  return messages
    .slice(-limit)
    .map((m) => {
      if (m.role === "user") return `USER: ${m.text}`;
      if (m.role === "assistant") {
        return "ASSISTANT: " + (m.blocks ?? []).map((b: any) => (b.k === "text" ? b.text : b.k === "tool" ? `[tool ${b.name} ${JSON.stringify(b.args).slice(0, 200)}]` : "")).filter(Boolean).join("\n");
      }
      if (m.role === "toolResult") return `TOOL RESULT (${m.name}${m.isError ? ", error" : ""}): ${String(m.text).slice(0, 500)}`;
      return "";
    })
    .filter(Boolean)
    .join("\n\n");
}

async function callTool(app: App, name: string, args: any) {
  switch (name) {
    case "harness_projects": {
      const list = await Promise.all(app.projects().map(async (p) => {
        const st = p.open ? (await app.host(p.id)).state() : undefined;
        return { id: p.id, name: p.name, path: p.path, open: p.open, busy: st?.busy ?? false, session: st?.name };
      }));
      return text(JSON.stringify(list, null, 2));
    }
    case "harness_status": {
      const h = await app.host(args?.projectId);
      const st = h.state();
      return text(JSON.stringify({ project: st.project, busy: st.busy, mode: st.mode, model: st.model, pendingApprovals: h.guard.pendingRequests().length, context: st.context, goal: (st as any).goal }, null, 2));
    }
    case "harness_transcript": {
      const h = await app.host(args?.projectId);
      return text(transcriptText(h.snapshot().messages as any[], Math.min(Math.max(Number(args?.limit) || 20, 1), 200)) || "(empty session)");
    }
    case "harness_prompt": {
      const prompt = String(args?.text ?? "").trim();
      if (!prompt) return text("text is required", true);
      const h = await app.host(args?.projectId);
      const wait = Math.min(Math.max(Number(args?.waitSeconds) || 120, 1), 900) * 1000;
      const before = h.snapshot().messages.length;
      const done = new Promise<string>((resolve) => {
        const timer = setTimeout(() => (off(), resolve("timeout")), wait);
        const off = h.subscribe((e) => {
          if (e.t === "idle") (clearTimeout(timer), off(), resolve(e.aborted ? "aborted" : "done"));
        });
      });
      const status = await h.prompt(prompt);
      if (status !== "started") return text(`Harness is busy; your message was ${status} and will run after the current turn.`);
      const outcome = await done;
      const reply = h.lastAssistantText();
      if (outcome === "timeout") return text(`Still working after ${wait / 1000}s (approvals may be waiting in Harness). Use harness_status / harness_transcript to follow up.\n\nSo far:\n${transcriptText(h.snapshot().messages.slice(before) as any[], 10)}`);
      return text(reply || `(${outcome}, no reply)`, outcome === "aborted");
    }
  }
  throw Object.assign(new Error(`unknown tool ${name}`), { rpc: -32602 });
}

export class McpControl {
  private srv: http.Server | null = null;
  port = 0;
  private token = "";
  private app: App;
  constructor(app: App) {
    this.app = app;
  }

  status() {
    return { enabled: !!this.srv, url: this.srv ? `http://127.0.0.1:${this.port}/mcp` : "", configFile: path.join(HARNESS_DIR, "mcp-control.json") };
  }

  async start() {
    if (this.srv) return this.status();
    this.token = randomBytes(24).toString("base64url");
    const tokenBuf = Buffer.from(this.token);
    const srv = http.createServer((req, res) => this.handle(req, res, tokenBuf));
    await new Promise<void>((resolve, reject) => {
      srv.once("error", reject);
      srv.listen(Number(process.env.HARNESS_MCP_CONTROL_PORT) || 0, "127.0.0.1", () => resolve());
    });
    this.srv = srv;
    this.port = (srv.address() as any).port;
    fs.mkdirSync(HARNESS_DIR, { recursive: true });
    fs.writeFileSync(
      path.join(HARNESS_DIR, "mcp-control.json"),
      JSON.stringify({ mcpServers: { harness: { url: `http://127.0.0.1:${this.port}/mcp`, headers: { Authorization: `Bearer ${this.token}` } } } }, null, 2),
      { mode: 0o600 },
    );
    return this.status();
  }

  async stop() {
    const srv = this.srv;
    this.srv = null;
    if (srv) await new Promise<void>((r) => (srv.close(() => r()), srv.closeAllConnections?.()));
    try {
      fs.rmSync(path.join(HARNESS_DIR, "mcp-control.json"), { force: true });
    } catch {
      /* ignore */
    }
    return this.status();
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse, tokenBuf: Buffer) {
    const send = (code: number, body?: unknown) => {
      const data = body === undefined ? "" : JSON.stringify(body);
      res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(data);
    };
    const host = String(req.headers.host ?? "").replace(/:\d+$/, "");
    if (host !== "127.0.0.1" && host !== "localhost") return send(403, { error: "forbidden host" });
    if (req.headers.origin) return send(403, { error: "browser requests are not allowed" });
    const auth = String(req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
    const given = Buffer.from(auth);
    if (given.length !== tokenBuf.length || !timingSafeEqual(given, tokenBuf)) return send(401, { error: "unauthorized" });
    if (!req.url?.startsWith("/mcp")) return send(404, { error: "not found" });
    if (req.method === "GET" || req.method === "DELETE") return send(405);
    if (req.method !== "POST") return send(405);
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (c) => {
      body += c;
      if (body.length > 1_000_000) req.destroy();
    });
    req.on("end", async () => {
      let msg: any;
      try {
        msg = JSON.parse(body);
      } catch {
        return send(400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
      }
      const batch = Array.isArray(msg) ? msg : [msg];
      const out = (await Promise.all(batch.map((m) => this.rpc(m)))).filter(Boolean);
      if (!out.length) return send(202);
      send(200, Array.isArray(msg) ? out : out[0]);
    });
  }

  private async rpc(m: any) {
    if (!m || m.jsonrpc !== "2.0" || typeof m.method !== "string") return { jsonrpc: "2.0", id: m?.id ?? null, error: { code: -32600, message: "invalid request" } };
    if (m.id === undefined) return null; // notification (e.g. notifications/initialized)
    try {
      let result: unknown;
      if (m.method === "initialize") result = { protocolVersion: PROTOCOL, capabilities: { tools: {} }, serverInfo: { name: "harness", version: "0.4.0" }, instructions: "Drive the Harness desktop coding agent: list projects, send prompts, read status and transcripts." };
      else if (m.method === "ping") result = {};
      else if (m.method === "tools/list") result = { tools: TOOLS };
      else if (m.method === "tools/call") result = await callTool(this.app, String(m.params?.name ?? ""), m.params?.arguments ?? {});
      else return { jsonrpc: "2.0", id: m.id, error: { code: -32601, message: `method not found: ${m.method}` } };
      return { jsonrpc: "2.0", id: m.id, result };
    } catch (err: any) {
      if (err?.rpc) return { jsonrpc: "2.0", id: m.id, error: { code: err.rpc, message: err.message } };
      return { jsonrpc: "2.0", id: m.id, result: text(String(err?.message ?? err), true) };
    }
  }
}

const controls = new WeakMap<App, McpControl>();
export function mcpControlFor(app: App) {
  let c = controls.get(app);
  if (!c) controls.set(app, (c = new McpControl(app)));
  return c;
}

export function registerMcpControl() {
  registerMethod("mcpControl.status", (_p, app) => mcpControlFor(app).status());
  registerMethod("mcpControl.enable", async (_p, app) => {
    app.store.setSetting("mcpControl.enabled", true);
    return mcpControlFor(app).start();
  });
  registerMethod("mcpControl.disable", async (_p, app) => {
    app.store.setSetting("mcpControl.enabled", false);
    return mcpControlFor(app).stop();
  });
}

/** Start at launch when enabled by env or setting. */
export async function autostartMcpControl(app: App) {
  if (process.env.HARNESS_MCP_CONTROL === "1" || app.store.setting("mcpControl.enabled", false)) {
    await mcpControlFor(app).start().catch((err) => console.error(`harness: MCP control server failed to start: ${err?.message ?? err}`));
  }
}
