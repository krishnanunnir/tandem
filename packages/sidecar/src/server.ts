/**
 * HTTP transport: serves the web frontend, `POST /api/call` for commands and
 * `GET /api/stream` (Server-Sent Events) for events.
 *
 * Safety:
 *  - binds to 127.0.0.1 only
 *  - rejects foreign Host headers (DNS rebinding)
 *  - every API call needs the per-launch token (embedded only in pages this
 *    origin serves)
 */

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import { ApiError, dispatch } from "./api.ts";
import type { App } from "./app.ts";
import { HTML_RENDER_CSP, readHtmlRender } from "./features/html_render.ts";
import type { WireEvent } from "./host.ts";
import { pushWireEvent } from "./rpc.ts";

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

export interface ServerOptions {
  port: number;
  token?: string;
  version?: string;
  webDir?: string;
}

export function createServer(app: App, opts: ServerOptions) {
  const token = opts.token ?? randomBytes(24).toString("base64url");
  const tokenBuf = Buffer.from(token);
  const webDir = opts.webDir ?? defaultWebDir();
  let pageCache: Buffer | undefined;

  const clients = new Set<http.ServerResponse>();
  let queue: WireEvent[] = [];
  let timer: NodeJS.Timeout | null = null;
  const flush = () => {
    timer = null;
    if (!queue.length) return;
    const payload = `data: ${JSON.stringify(queue)}\n\n`;
    queue = [];
    for (const res of clients) {
      if (res.writableEnded || res.destroyed) clients.delete(res);
      else res.write(payload);
    }
  };
  // Coalesce token deltas into one write per frame; everything else goes out on the next tick.
  const unsubscribe = app.subscribe((ev) => {
    if (!clients.size) return;
    pushWireEvent(queue, ev);
    if (!timer) timer = setTimeout(flush, ev.t === "delta" || ev.t === "tool_update" ? 16 : 0);
  });

  const isLoopbackHost = (h?: string) => {
    if (!h) return false;
    const name = h.replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
    return name === "127.0.0.1" || name === "localhost" || name === "::1";
  };
  const authed = (req: http.IncomingMessage, url: URL) => {
    const raw = String(req.headers["x-harness-token"] ?? url.searchParams.get("token") ?? "");
    const given = Buffer.from(raw);
    return given.length === tokenBuf.length && timingSafeEqual(given, tokenBuf);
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
      // Past the limit, keep draining instead of destroying the socket, so the client still gets the 413.
      req.on("data", (c: Buffer) => {
        size += c.length;
        if (size <= MAX_BODY) chunks.push(c);
      });
      req.on("end", () => {
        if (size > MAX_BODY) return reject(new ApiError("too_large", "request body too large"));
        try {
          resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {});
        } catch {
          reject(new ApiError("bad_request", "invalid JSON"));
        }
      });
      req.on("error", reject);
    });

  const CSP = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

  const servePage = (res: http.ServerResponse) => {
    let page = process.env.HARNESS_DEV ? undefined : pageCache;
    if (!webDir) return send(res, 200, NOT_BUILT, "text/html; charset=utf-8", { "Content-Security-Policy": CSP });
    if (!page) {
      const html = fs.readFileSync(path.join(webDir, "index.html"), "utf8")
        .replaceAll("__HARNESS_TOKEN__", token)
        .replaceAll("__HARNESS_VERSION__", opts.version ?? "");
      page = Buffer.from(html);
      pageCache = page;
    }
    return send(res, 200, page, "text/html; charset=utf-8", { "Content-Security-Policy": CSP, "X-Frame-Options": "DENY" });
  };

  const serveStatic = (res: http.ServerResponse, pathname: string) => {
    if (!webDir) return false;
    let rel: string;
    try {
      rel = decodeURIComponent(pathname).replace(/^\/+/, "");
    } catch {
      return false; // malformed %-escape: fall back to the page
    }
    const file = path.resolve(webDir, rel);
    if (!file.startsWith(path.resolve(webDir) + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return false;
    const type = TYPES[path.extname(file)] ?? "application/octet-stream";
    const immutable = /\/assets\//.test(pathname);
    send(res, 200, fs.readFileSync(file), type, immutable ? { "Cache-Control": "public, max-age=31536000, immutable" } : {});
    return true;
  };

  const server = http.createServer(async (req, res) => {
    try {
      if (!isLoopbackHost(req.headers.host)) return send(res, 403, { error: "forbidden host" });
      const url = new URL(req.url ?? "/", "http://127.0.0.1");

      if ((req.method === "GET" || req.method === "HEAD") && !url.pathname.startsWith("/api/")) {
        if (url.pathname === "/" || url.pathname === "/index.html") return servePage(res);
        if (serveStatic(res, url.pathname)) return;
        return servePage(res); // SPA fallback
      }

      if (!authed(req, url)) return send(res, 401, { error: "unauthorized" });

      if (req.method === "GET" && url.pathname.startsWith("/api/html-render/")) {
        const id = decodeURIComponent(url.pathname.slice("/api/html-render/".length));
        const html = readHtmlRender(id);
        return send(res, 200, html, "text/html; charset=utf-8", { "Content-Security-Policy": HTML_RENDER_CSP });
      }

      if (req.method === "GET" && url.pathname === "/api/stream") {
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive", "X-Accel-Buffering": "no" });
        res.write(`retry: 1000\ndata: ${JSON.stringify([{ t: "hello", projects: app.projects() }])}\n\n`);
        clients.add(res);
        const ping = setInterval(() => {
          if (res.writableEnded || res.destroyed) {
            clearInterval(ping);
            clients.delete(res);
          } else res.write(": ping\n\n");
        }, 20_000);
        ping.unref?.();
        req.on("close", () => {
          clearInterval(ping);
          clients.delete(res);
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/call") {
        if (!String(req.headers["content-type"] ?? "").startsWith("application/json")) return send(res, 415, { error: "expected application/json" });
        const body = await readJson(req);
        if (!body || typeof body !== "object" || Array.isArray(body)) throw new ApiError("bad_request", "body must be a JSON object");
        const result = await dispatch(app, String(body.method ?? ""), body.params ?? {});
        return send(res, 200, { result: result ?? null });
      }
      return send(res, 404, { error: "not found" });
    } catch (err: any) {
      const code = err instanceof ApiError ? ({ not_found: 404, too_large: 413, forbidden: 403, conflict: 409, exists: 409 } as Record<string, number>)[err.code] ?? 400 : 500;
      return send(res, code, { error: String(err?.message ?? err), code: err?.code });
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
        if (timer) clearTimeout(timer);
        timer = null;
        queue = [];
        unsubscribe();
        for (const c of clients) c.end();
        clients.clear();
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}
