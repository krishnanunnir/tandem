/**
 * Static file resolution for the `app://harness/` protocol (no Electron
 * imports, so it is unit-testable). Path-traversal safe: a request can only
 * resolve to a regular file under `root`, after following symlinks.
 */

import fs from "node:fs";
import path from "node:path";

export const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".wasm": "application/wasm",
  ".txt": "text/plain; charset=utf-8",
  ".webmanifest": "application/manifest+json",
};

/** Strict CSP for the React renderer. */
export function contentSecurityPolicy() {
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "media-src 'self' data: blob:",
    "connect-src 'self'",
    "worker-src 'self' blob:",
    "object-src 'none'",
    "frame-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");
}

/** Isolated CSP for sandboxed inline HTML render iframes (`sandbox="allow-scripts allow-forms"`). */
export function htmlRenderCsp() {
  return [
    "default-src 'none'",
    "script-src 'unsafe-inline'",
    "style-src 'unsafe-inline'",
    "img-src data: https:",
    "font-src data: https:",
    "media-src data:",
    "connect-src 'none'",
    "object-src 'none'",
    "frame-ancestors 'self'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");
}

export type Resolved =
  | { kind: "file"; file: string; type: string; immutable: boolean }
  | { kind: "index"; file: string; type: string }
  | { kind: "forbidden" }
  | { kind: "not_found" };

function isFile(p: string) {
  return fs.statSync(p, { throwIfNoEntry: false })?.isFile() ?? false;
}

const realRootCache = new Map<string, string>();
function cachedRealRoot(root: string): string {
  let r = realRootCache.get(root);
  if (!r) {
    r = fs.realpathSync(root);
    realRootCache.set(root, r);
  }
  return r;
}

/**
 * Map a URL pathname (already stripped of origin/query) to a file under `root`.
 * Extension-less paths that don't exist fall back to index.html (SPA routes).
 */
export function resolveStatic(root: string, pathname: string): Resolved {
  let rel: string;
  try {
    rel = decodeURIComponent(pathname);
  } catch {
    return { kind: "forbidden" };
  }
  if (rel.includes("\0")) return { kind: "forbidden" };
  rel = rel.replace(/\\/g, "/").replace(/^\/+/, "");
  const realRoot = cachedRealRoot(root);
  const index = path.join(realRoot, "index.html");
  if (rel === "" || rel === "index.html") return { kind: "index", file: index, type: TYPES[".html"] };

  const candidate = path.resolve(realRoot, rel);
  if (candidate !== realRoot && !candidate.startsWith(realRoot + path.sep)) return { kind: "forbidden" };
  if (isFile(candidate)) {
    const real = fs.realpathSync(candidate);
    if (!real.startsWith(realRoot + path.sep)) return { kind: "forbidden" };
    if (real === index) return { kind: "index", file: index, type: TYPES[".html"] };
    const type = TYPES[path.extname(real).toLowerCase()] ?? "application/octet-stream";
    return { kind: "file", file: real, type, immutable: /(^|\/)assets\//.test(rel) };
  }
  if (!path.extname(rel)) return { kind: "index", file: index, type: TYPES[".html"] };
  return { kind: "not_found" };
}

/** index.html with the server-side placeholders filled in (no token: IPC needs none). */
export function renderIndex(file: string, version: string) {
  return fs.readFileSync(file, "utf8").replaceAll("__HARNESS_TOKEN__", "").replaceAll("__HARNESS_VERSION__", version);
}
