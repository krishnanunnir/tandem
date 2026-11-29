/**
 * HTTP transport: serves the web frontend, `POST /api/call` for commands and
 * `GET /api/stream` (Server-Sent Events) for events.
 *
 * Safety:
 *  - binds to 127.0.0.1 unless the LAN Web UI is explicitly enabled
 *  - rejects foreign Host headers (DNS rebinding) for loopback access
 *  - every API call needs the per-launch token (embedded only in pages this
 *    origin serves) or, over the LAN, a device token obtained by pairing
 */

import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import { ApiError, dispatch } from "./api.ts";
import type { App } from "./app.ts";
import type { WireEvent } from "./host.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..", "..");
const MAX_BODY = 32 << 20; // images can be large

/** The built React frontend (apps/web/dist), or HARNESS_WEB_DIR. */
export function defaultWebDir(): string | undefined {
  const candidates = [process.env.HARNESS_WEB_DIR, path.join(REPO, "apps", "web", "dist")];
  return candidates.find((d) => d && fs.existsSync(path.join(d, "index.html")));
}

const NOT_BUILT = `<!doctype html><meta charset="utf-8"><title>Tandem</title>
<body style="font:15px/1.6 system-ui;max-width:560px;margin:15vh auto;padding:0 20px;color:#3d3d3a">
<h1 style="font:400 28px Georgia,serif">The Tandem UI isn't built yet</h1>
<p>Run <code>npm run build:web</code> in the repository, then reload this page.</p></body>`;

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".webmanifest": "application/manifest+json",
};

/** A paired LAN device, as the server sees it. */
export interface DevicePrincipal {
  id: string;
  name: string;
  /** The owner allowed this device to answer Bash / Write / Edit approvals (allow once or deny). */
  approvals: boolean;
}

export interface ServerOptions {
  port: number;
  token?: string;
  version?: string;
  webDir?: string;
  /** Listen address; "127.0.0.1" (default) or "0.0.0.0" for the LAN Web UI. */
  bind?: string;
  /** Validates LAN device tokens (see lan.ts); returns the device, or null. */
  deviceAuth?: (token: string) => DevicePrincipal | null;
  /** Throws if a paired device may not make this call (see lan.ts). */
  authorizeDevice?: (device: DevicePrincipal, method: string, params: Record<string, unknown>) => Promise<void> | void;
  /** Exchanges a pairing code for a device token (see lan.ts). */
  pair?: (code: string, name: string) => string | null;
}

export function createServer(app: App, opts: ServerOptions) {
  const token = opts.token ?? randomBytes(24).toString("base64url");
  const tokenBuf = Buffer.from(token);
  const webDir = opts.webDir ?? defaultWebDir();
  const pageCache = new Map<string, Buffer>();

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
  // Coalesce token deltas into one write per frame; everything else goes out on the next tick.
  const unsubscribe = app.subscribe((ev) => {
    if (!clients.size) return;
    queue.push(ev);
    if (!timer) timer = setTimeout(flush, ev.t === "delta" || ev.t === "tool_update" ? 16 : 0);
  });

  const isLoopbackHost = (h?: string) => {
    if (!h) return false;
    const name = h.replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
    return name === "127.0.0.1" || name === "localhost" || name === "::1";
  };
  const lanAddresses = () => new Set(Object.values(os.networkInterfaces()).flat().filter(Boolean).map((a: any) => a.address));
  const allowedHost = (h?: string) => {
    if (isLoopbackHost(h)) return true;
    if (opts.bind !== "0.0.0.0" || !h) return false;
    return lanAddresses().has(h.replace(/:\d+$/, "").replace(/^\[|\]$/g, ""));
  };
  /** "owner" for the app's own token, the device for a paired device, null otherwise. */
  const principal = (req: http.IncomingMessage, url: URL): "owner" | DevicePrincipal | null => {
    const raw = String(req.headers["x-harness-token"] ?? url.searchParams.get("token") ?? "");
    const given = Buffer.from(raw);
    if (given.length === tokenBuf.length && timingSafeEqual(given, tokenBuf)) return "owner";
    return opts.deviceAuth?.(raw) ?? null;
  };

  const send = (res: http.ServerResponse, code: number, body: unknown, type = "application/json; charset=utf-8", extra: Record<string, string> = {}) => {
    const data = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
    res.writeHead(code, {
      "Content-Type": type,
      "Content-Length": data.length,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      ...extra,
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
          reject(new ApiError("too_large", "request body too large"));
          req.destroy();
        } else chunks.push(c);
      });
      req.on("end", () => {
        try {
          resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {});
        } catch {
          reject(new ApiError("bad_request", "invalid JSON"));
        }
      });
      req.on("error", reject);
    });

  const CSP = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

  const servePage = (res: http.ServerResponse, lanClient: boolean) => {
    const key = lanClient ? "lan" : "local";
    let page = process.env.HARNESS_DEV ? undefined : pageCache.get(key);
    if (!webDir) return send(res, 200, NOT_BUILT, "text/html; charset=utf-8", { "Content-Security-Policy": CSP });
    if (!page) {
      const html = fs.readFileSync(path.join(webDir, "index.html"), "utf8")
        // LAN browsers get no token: they must pair first.
        .replaceAll("__HARNESS_TOKEN__", lanClient ? "" : token)
        .replaceAll("__HARNESS_VERSION__", opts.version ?? "");
      page = Buffer.from(html);
      pageCache.set(key, page);
    }
    return send(res, 200, page, "text/html; charset=utf-8", { "Content-Security-Policy": CSP, "X-Frame-Options": "DENY" });
  };

  const serveStatic = (res: http.ServerResponse, pathname: string) => {
    if (!webDir) return false;
    const rel = decodeURIComponent(pathname).replace(/^\/+/, "");
    const file = path.resolve(webDir, rel);
    if (!file.startsWith(path.resolve(webDir) + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return false;
    const type = TYPES[path.extname(file)] ?? "application/octet-stream";
    const immutable = /\/assets\//.test(pathname);
    send(res, 200, fs.readFileSync(file), type, immutable ? { "Cache-Control": "public, max-age=31536000, immutable" } : {});
    return true;
  };

  const server = http.createServer(async (req, res) => {
    try {
      if (!allowedHost(req.headers.host)) return send(res, 403, { error: "forbidden host" });
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const lanClient = !isLoopbackHost(req.headers.host);

      if (req.method === "GET" && !url.pathname.startsWith("/api/")) {
        if (url.pathname === "/" || url.pathname === "/index.html") return servePage(res, lanClient);
        if (serveStatic(res, url.pathname)) return;
        return servePage(res, lanClient); // SPA fallback
      }

      if (req.method === "POST" && url.pathname === "/api/pair") {
        if (!opts.pair) return send(res, 404, { error: "pairing disabled" });
        const body = await readJson(req);
        const device = opts.pair(String(body.code ?? ""), String(body.name ?? "browser").slice(0, 60));
        return device ? send(res, 200, { token: device }) : send(res, 401, { error: "invalid or expired code" });
      }

      const who = principal(req, url);
      if (!who) return send(res, 401, { error: "unauthorized" });

      if (req.method === "GET" && url.pathname === "/api/stream") {
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive", "X-Accel-Buffering": "no" });
        res.write(`retry: 1000\ndata: ${JSON.stringify([{ t: "hello", projects: app.projects() }])}\n\n`);
        clients.add(res);
        const ping = setInterval(() => res.write(": ping\n\n"), 20_000);
        req.on("close", () => {
          clearInterval(ping);
          clients.delete(res);
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/call") {
        if (!String(req.headers["content-type"] ?? "").startsWith("application/json")) return send(res, 415, { error: "expected application/json" });
        const body = await readJson(req);
        const method = String(body.method ?? "");
        const params = body.params && typeof body.params === "object" ? body.params : {};
        if (who !== "owner") {
          // Paired devices get a narrower API than the desktop (see lan.ts).
          if (!opts.authorizeDevice) return send(res, 403, { error: "not available to paired devices", code: "forbidden" });
          await opts.authorizeDevice(who, method, params);
        }
        const result = await dispatch(app, method, params);
        return send(res, 200, { result: result ?? null });
      }
      return send(res, 404, { error: "not found" });
    } catch (err: any) {
      const code = err instanceof ApiError ? (err.code === "not_found" ? 404 : err.code === "too_large" ? 413 : err.code === "forbidden" ? 403 : 400) : 400;
      return send(res, code, { error: String(err?.message ?? err), code: err?.code });
    }
  });

  return {
    server,
    token,
    listen: () =>
      new Promise<number>((resolve, reject) => {
        server.once("error", reject);
        server.listen(opts.port, opts.bind ?? "127.0.0.1", () => resolve((server.address() as any).port));
      }),
    close: () =>
      new Promise<void>((resolve) => {
        unsubscribe();
        for (const c of clients) c.end();
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}
