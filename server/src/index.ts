import { readdir, readFile, writeFile, stat, mkdir } from "node:fs/promises";
import { relative, resolve } from "node:path";
import { Workspace, WorkspaceError, exec, grep } from "./workspace";

const PORT = Number(process.env.HARNESS_PORT || 8787);
const HOST = "127.0.0.1";
const MAX_FILE_BYTES = 512 * 1024;
const EXEC_TIMEOUT_MS = 60_000;
const MAX_GREP_MATCHES = 200;

function workspaceRoot(): string {
  const arg = process.argv.indexOf("--workspace");
  if (arg !== -1 && process.argv[arg + 1]) return process.argv[arg + 1];
  return process.env.HARNESS_WORKSPACE || process.cwd();
}

const workspace = new Workspace(workspaceRoot());

const JSON_HEADERS = { "content-type": "application/json" };

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: JSON_HEADERS });
}

function errorResponse(err: unknown): Response {
  if (err instanceof WorkspaceError) {
    return json({ error: err.message }, 400);
  }
  const message = err instanceof Error ? err.message : "Internal error";
  if (message.startsWith("ENOENT")) {
    return json({ error: `Not found: ${message.split("'")[1] ?? message}` }, 404);
  }
  return json({ error: message }, 500);
}

async function readBody<T>(req: Request): Promise<T> {
  try {
    return (await req.json()) as T;
  } catch {
    throw new WorkspaceError("Invalid JSON body");
  }
}

function toRel(abs: string): string {
  const rel = relative(workspace.root, abs);
  return rel.length === 0 ? "." : rel;
}

async function listDir(rel: string): Promise<{ entries: { name: string; type: "file" | "dir" | "other"; size: number }[] }> {
  const abs = await workspace.resolvePath(rel || ".");
  const info = await stat(abs);
  if (!info.isDirectory()) {
    throw new WorkspaceError(`Not a directory: ${rel}`);
  }
  const names = await readdir(abs);
  const entries = await Promise.all(
    names.map(async (name) => {
      const childInfo = await stat(resolve(abs, name)).catch(() => null);
      return {
        name,
        type: childInfo?.isDirectory() ? ("dir" as const) : childInfo?.isFile() ? ("file" as const) : ("other" as const),
        size: childInfo?.size ?? 0,
      };
    })
  );
  entries.sort((a, b) => a.type.localeCompare(b.type) || a.name.localeCompare(b.name));
  return { entries };
}

const routes: Record<string, (req: Request, url: URL) => Promise<Response>> = {
  "GET /api/health": async () =>
    json({ ok: true, workspace: workspace.root, version: "0.1.0" }),

  "GET /api/workspace": async () => {
    const listing = await listDir(".");
    return json({ root: workspace.root, ...listing });
  },

  "GET /api/ls": async (_req, url) => {
    const listing = await listDir(url.searchParams.get("p") || ".");
    return json({ root: workspace.root, ...listing });
  },

  "GET /api/file": async (_req, url) => {
    const rel = url.searchParams.get("p");
    if (!rel) throw new WorkspaceError("Missing p parameter");
    const abs = await workspace.resolvePath(rel);
    const info = await stat(abs);
    if (!info.isFile()) throw new WorkspaceError(`Not a file: ${rel}`);
    if (info.size > MAX_FILE_BYTES) {
      throw new WorkspaceError(`File too large to read (${info.size} bytes): ${rel}`);
    }
    const content = await readFile(abs, "utf8");
    return json({ path: rel, content, size: info.size });
  },

  "PUT /api/file": async (req) => {
    const body = await readBody<{ p: string; content: string }>(req);
    if (!body?.p || typeof body.content !== "string") {
      throw new WorkspaceError("Expected { p, content }");
    }
    const abs = await workspace.resolvePath(body.p);
    await mkdir(resolve(abs, ".."), { recursive: true });
    await writeFile(abs, body.content, "utf8");
    return json({ ok: true, path: body.p, bytes: body.content.length });
  },

  "POST /api/edit": async (req) => {
    const body = await readBody<{ p: string; oldText: string; newText: string; replaceAll?: boolean }>(req);
    if (!body?.p || typeof body.oldText !== "string" || typeof body.newText !== "string") {
      throw new WorkspaceError("Expected { p, oldText, newText }");
    }
    const abs = await workspace.resolvePath(body.p);
    const info = await stat(abs);
    if (!info.isFile()) throw new WorkspaceError(`Not a file: ${body.p}`);
    if (info.size > MAX_FILE_BYTES) {
      throw new WorkspaceError(`File too large to edit (${info.size} bytes): ${body.p}`);
    }
    const content = await readFile(abs, "utf8");
    const count = content.split(body.oldText).length - 1;
    if (count === 0) throw new WorkspaceError(`oldText not found in ${body.p}`);
    if (count > 1 && !body.replaceAll) {
      throw new WorkspaceError(`oldText occurs ${count} times in ${body.p}; provide more context or set replaceAll`);
    }
    const updated = body.replaceAll
      ? content.split(body.oldText).join(body.newText)
      : content.replace(body.oldText, body.newText);
    await writeFile(abs, updated, "utf8");
    return json({ ok: true, path: body.p, replacements: body.replaceAll ? count : 1 });
  },

  "POST /api/exec": async (req) => {
    const body = await readBody<{ command: string; timeoutMs?: number }>(req);
    if (!body?.command || typeof body.command !== "string") {
      throw new WorkspaceError("Expected { command }");
    }
    const result = await exec(body.command, workspace.root, Math.min(body.timeoutMs ?? EXEC_TIMEOUT_MS, 120_000));
    return json({
      code: result.code,
      stdout: result.stdout.slice(0, 100_000),
      stderr: result.stderr.slice(0, 100_000),
      timedOut: result.timedOut,
    });
  },

  "POST /api/grep": async (req) => {
    const body = await readBody<{ pattern: string; glob?: string; p?: string }>(req);
    if (!body?.pattern) throw new WorkspaceError("Expected { pattern }");
    const abs = await workspace.resolvePath(body.p || ".");
    const result = await grep(body.pattern, abs, body.glob, MAX_GREP_MATCHES);
    return json({
      ...result,
      matches: result.matches.map((m) => ({
        ...m,
        path: toRel(m.path),
      })),
    });
  },
};

Bun.serve({
  port: PORT,
  hostname: HOST,
  idleTimeout: 255,
  async fetch(req): Promise<Response> {
    const url = new URL(req.url);
    const key = `${req.method} ${url.pathname}`;
    const handler = routes[key];
    if (handler) {
      try {
        return await handler(req, url);
      } catch (err) {
        return errorResponse(err);
      }
    }
    if (req.method === "GET" && !url.pathname.startsWith("/api/")) {
      const file = await serveStatic(url.pathname);
      if (file) return file;
    }
    return json({ error: `Not found: ${key}` }, 404);
  },
});

const mimeTypes: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".map": "application/json",
  ".wasm": "application/wasm",
};

const APP_DIST = resolve(import.meta.dir, "../../app/dist");

async function serveStatic(pathname: string): Promise<Response | null> {
  let rel = pathname === "/" ? "index.html" : pathname.slice(1);
  const file = Bun.file(resolve(APP_DIST, rel));
  if (await file.exists()) {
    const ext = rel.slice(rel.lastIndexOf("."));
    return new Response(file, {
      headers: { "content-type": mimeTypes[ext] ?? "application/octet-stream" },
    });
  }
  const fallback = Bun.file(resolve(APP_DIST, "index.html"));
  if (await fallback.exists()) {
    return new Response(fallback, { headers: { "content-type": "text/html; charset=utf-8" } });
  }
  return null;
}

console.log(`[harness] workspace: ${workspace.root}`);
console.log(`[harness] server listening on http://${HOST}:${PORT}`);
