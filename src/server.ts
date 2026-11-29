/**
 * Loopback HTTP server: serves the single-page UI, a JSON command API and a
 * Server-Sent Events stream of agent events.
 *
 * Safety:
 *  - binds to 127.0.0.1 only
 *  - rejects requests whose Host header is not the loopback address
 *    (blocks DNS-rebinding attacks from web pages)
 *  - every API call needs a per-launch random token, which is only embedded
 *    in the page served from this origin (blocks cross-site requests)
 */

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import { MODES } from "./guard.ts";
import type { Mode } from "./guard.ts";
import type { Host, WireEvent } from "./host.ts";

const WEB_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "web");
const MAX_BODY = 1 << 20;

export interface ServerOptions {
  port: number;
  token?: string;
  version?: string;
}

export function createServer(host: Host, opts: ServerOptions) {
  const token = opts.token ?? randomBytes(24).toString("base64url");
  const tokenBuf = Buffer.from(token);
  let page: Buffer | null = null;
  const loadPage = () => {
    const html = fs.readFileSync(path.join(WEB_DIR, "index.html"), "utf8")
      .replace("__HARNESS_TOKEN__", token)
      .replace("__HARNESS_VERSION__", opts.version ?? "");
    return Buffer.from(html);
  };

  const clients = new Set<http.ServerResponse>();
  let queue: WireEvent[] = [];
  let timer: NodeJS.Timeout | null = null;
  const flush = () => {
    timer = null;
    if (!queue.length) return;
    const payload = `data: ${JSON.stringify(queue)}\n\n`;
    queue = [];
    for (const res of clients) res.write(payload);
  };
  // Coalesce bursts (token deltas) into one write per frame.
  host.subscribe((ev) => {
    if (!clients.size) return;
    queue.push(ev);
    if (!timer) timer = setTimeout(flush, ev.t === "delta" || ev.t === "tool_update" ? 16 : 0);
  });

  const allowedHost = (h?: string) => {
    if (!h) return false;
    const name = h.replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
    return name === "127.0.0.1" || name === "localhost" || name === "::1";
  };
  const authed = (req: http.IncomingMessage, url: URL) => {
    const given = Buffer.from(String(req.headers["x-harness-token"] ?? url.searchParams.get("token") ?? ""));
    return given.length === tokenBuf.length && timingSafeEqual(given, tokenBuf);
  };

  const send = (res: http.ServerResponse, code: number, body: unknown, type = "application/json; charset=utf-8") => {
    const data = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
    res.writeHead(code, {
      "Content-Type": type,
      "Content-Length": data.length,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    });
    res.end(data);
  };

  const readJson = (req: http.IncomingMessage): Promise<any> =>
    new Promise((resolve, reject) => {
      let size = 0;
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => {
        size += c.length;
        if (size > MAX_BODY) {
          reject(new Error("request body too large"));
          req.destroy();
        } else chunks.push(c);
      });
      req.on("end", () => {
        try {
          resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {});
        } catch {
          reject(new Error("invalid JSON"));
        }
      });
      req.on("error", reject);
    });

  const str = (v: unknown, name: string, max = 200_000) => {
    if (typeof v !== "string") throw new Error(`${name} must be a string`);
    if (v.length > max) throw new Error(`${name} is too long`);
    return v;
  };

  const routes: Record<string, (b: any, url: URL) => Promise<unknown> | unknown> = {
    "GET /api/state": () => host.state(),
    "GET /api/snapshot": () => host.snapshot(),
    "GET /api/sessions": () => host.listSessions(),
    "GET /api/models": () => host.listModels(),
    "GET /api/forks": () => host.forkPoints(),
    "GET /api/files": (_b, url) => host.files(url.searchParams.get("q") ?? "", 40),
    "POST /api/prompt": async (b) => {
      const text = str(b.text, "text").trim();
      if (!text) throw new Error("text required");
      return { status: await host.prompt(text, b.as === "steer" ? "steer" : b.as === "followUp" ? "followUp" : undefined) };
    },
    "POST /api/abort": async () => ({ restored: await host.abort() }),
    "POST /api/approve": (b) => ({
      ok: host.approve(str(b.id, "id", 100), {
        allow: !!b.allow,
        remember: b.remember === "session" || b.remember === "project" ? b.remember : undefined,
        feedback: typeof b.feedback === "string" ? b.feedback.slice(0, 4000) : undefined,
      }),
    }),
    "POST /api/mode": (b) => {
      if (!MODES.includes(b.mode)) throw new Error("unknown mode");
      host.setMode(b.mode as Mode);
      return host.state();
    },
    "POST /api/session/new": async () => (await host.newSession(), host.state()),
    "POST /api/session/open": async (b) => (await host.openSession(str(b.path, "path", 4096)), host.state()),
    "POST /api/session/rename": (b) => (host.rename(str(b.name, "name", 500)), host.state()),
    "POST /api/session/fork": async (b) => ({ text: await host.fork(str(b.entryId, "entryId", 200)) }),
    "POST /api/compact": async (b) => (await host.compact(typeof b.instructions === "string" ? b.instructions.slice(0, 4000) : undefined), host.state()),
    "POST /api/model": async (b) => (await host.setModel(str(b.provider, "provider", 200), str(b.id, "id", 300)), host.state()),
    "POST /api/thinking": (b) => (host.setThinking(str(b.level, "level", 40)), host.state()),
    "POST /api/key": async (b) => (await host.setApiKey(str(b.provider, "provider", 200), str(b.key, "key", 8000).trim()), host.listModels()),
    "POST /api/key/remove": async (b) => (await host.removeApiKey(str(b.provider, "provider", 200)), host.listModels()),
    "POST /api/trust": async (b) => (await host.setTrust(!!b.trusted), host.state()),
    "POST /api/rule/remove": (b) => (host.guard.removeRule(str(b.key, "key", 2000)), host.state()),
  };

  const server = http.createServer(async (req, res) => {
    try {
      if (!allowedHost(req.headers.host)) return send(res, 403, { error: "forbidden host" });
      const url = new URL(req.url ?? "/", "http://127.0.0.1");

      if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
        if (!page || process.env.HARNESS_DEV) page = loadPage();
        res.setHeader(
          "Content-Security-Policy",
          "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
        );
        res.setHeader("X-Frame-Options", "DENY");
        return send(res, 200, page, "text/html; charset=utf-8");
      }
      if (url.pathname.startsWith("/api/") && !authed(req, url)) return send(res, 401, { error: "unauthorized" });

      if (req.method === "GET" && url.pathname === "/api/stream") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-store",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        });
        res.write(`retry: 1000\ndata: ${JSON.stringify([{ t: "reset", snapshot: host.snapshot() }])}\n\n`);
        clients.add(res);
        const ping = setInterval(() => res.write(": ping\n\n"), 20_000);
        req.on("close", () => {
          clearInterval(ping);
          clients.delete(res);
        });
        return;
      }

      const handler = routes[`${req.method} ${url.pathname}`];
      if (!handler) return send(res, 404, { error: "not found" });
      if (req.method === "POST") {
        const ct = String(req.headers["content-type"] ?? "");
        if (!ct.startsWith("application/json")) return send(res, 415, { error: "expected application/json" });
      }
      const body = req.method === "POST" ? await readJson(req) : {};
      const out = await handler(body, url);
      return send(res, 200, out ?? { ok: true });
    } catch (err: any) {
      return send(res, 400, { error: String(err?.message ?? err) });
    }
  });

  return {
    server,
    token,
    listen: () =>
      new Promise<number>((resolve, reject) => {
        server.once("error", reject);
        server.listen(opts.port, "127.0.0.1", () => resolve((server.address() as any).port));
      }),
    close: () =>
      new Promise<void>((resolve) => {
        for (const c of clients) c.end();
        server.close(() => resolve());
      }),
  };
}
