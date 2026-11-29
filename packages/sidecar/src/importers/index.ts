/**
 * Session import: find local Claude Code, Codex and OpenCode sessions and
 * convert them into pi sessions (written through pi's SessionManager, so they
 * open and continue in pi and Harness like any other session).
 *
 * Each imported pi session starts with a `custom` entry of type
 * `harness.import` naming the source; scanning reads those back so a source
 * that was already imported is flagged and not imported twice.
 *
 * Registers the `import.scan` and `import.run` API methods.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getAgentDir, SessionManager } from "@earendil-works/pi-coding-agent";
import { ApiError, registerMethod } from "../api.ts";
import type { Params } from "../api.ts";
import type { App } from "../app.ts";
import { claudeProjectsDir, findClaudeSessions, parseClaudeSession } from "./claude-code.ts";
import { codexHome, findCodexSessions, parseCodexSession } from "./codex.ts";
import { firstUserText, listDir, oneLine } from "./common.ts";
import type { ParsedSession, SourceKind } from "./common.ts";
import { convertOpenCode, findOpenCodeSessions, opencodeDataDir } from "./opencode.ts";

export type { ParsedSession, SourceKind } from "./common.ts";

export const IMPORT_ENTRY_TYPE = "harness.import";
export const SOURCES: SourceKind[] = ["claude-code", "codex", "opencode"];

export interface ExternalSession {
  source: SourceKind;
  path: string;
  cwd: string;
  title: string;
  modified: number;
  messages: number;
  imported: boolean;
  /** Path of the pi session it was imported into, when `imported`. */
  importedAs?: string;
}

export interface ScanOptions {
  /** Home directory to look in. When given, CLAUDE_CONFIG_DIR / CODEX_HOME / XDG_DATA_HOME are ignored. */
  home?: string;
  /** Only sessions whose cwd is this folder. */
  cwd?: string;
  /** Extra pi session folder to check for earlier imports (besides pi's default sessions folder). */
  sessionDir?: string;
}

export interface ImportOptions {
  cwd: string;
  sessionDir?: string;
  home?: string;
  /** Import again even if this source was imported before. */
  force?: boolean;
}

// ------------------------------------------------------------- discovery

interface Candidate {
  source: SourceKind;
  path: string;
  stamp: string;
  parse: () => ParsedSession | undefined;
}

function stampOf(...files: string[]): string {
  return files
    .map((f) => {
      try {
        const st = fs.statSync(f);
        return `${st.size}:${st.mtimeMs}`;
      } catch {
        return "-";
      }
    })
    .join("|");
}

function candidates(home?: string): Candidate[] {
  const env = home ? undefined : process.env;
  const h = home ?? (process.env.HOME || os.homedir()); // os.homedir() ignores HOME on Windows
  const out: Candidate[] = [];
  for (const f of findClaudeSessions(claudeProjectsDir(h, env))) out.push({ source: "claude-code", path: f, stamp: stampOf(f), parse: () => parseClaudeSession(f) });
  for (const f of findCodexSessions(codexHome(h, env))) out.push({ source: "codex", path: f, stamp: stampOf(f), parse: () => parseCodexSession(f) });
  const oc = opencodeDataDir(h, env);
  const db = path.join(oc, "opencode.db");
  for (const ref of findOpenCodeSessions(oc)) {
    const stamp = ref.path.startsWith(db + "#") ? stampOf(db, db + "-wal") : stampOf(ref.path);
    out.push({ source: "opencode", path: ref.path, stamp, parse: () => convertOpenCode(ref, ref.load()) });
  }
  return out;
}

/** Parsed sessions, cached by source path and file size/mtime. */
const cache = new Map<string, { stamp: string; parsed: ParsedSession | undefined }>();

function parsedSessions(home?: string): ParsedSession[] {
  const out: ParsedSession[] = [];
  for (const c of candidates(home)) {
    const key = `${c.source}:${c.path}`;
    let hit = cache.get(key);
    if (!hit || hit.stamp !== c.stamp) {
      let parsed: ParsedSession | undefined;
      try {
        parsed = c.parse();
      } catch {
        parsed = undefined; // an unreadable or unexpected source is skipped, never fatal
      }
      hit = { stamp: c.stamp, parsed };
      cache.set(key, hit);
    }
    if (hit.parsed?.messages.length) out.push(hit.parsed);
  }
  return out;
}

const sourceKey = (source: string, p: string) => `${source}\u0000${p}`;

/** Sources already imported into pi sessions: source key → pi session file. */
export function importedSources(sessionDir?: string): Map<string, string> {
  const found = new Map<string, string>();
  const dirs = new Set<string>();
  const root = path.join(getAgentDir(), "sessions");
  for (const e of listDir(root)) if (e.isDirectory()) dirs.add(path.join(root, e.name));
  if (sessionDir) dirs.add(path.resolve(sessionDir));
  for (const dir of dirs) {
    for (const f of listDir(dir)) {
      if (!f.isFile() || !f.name.endsWith(".jsonl")) continue;
      const file = path.join(dir, f.name);
      const meta = readImportEntry(file);
      if (meta && !found.has(sourceKey(meta.source, meta.sourcePath))) found.set(sourceKey(meta.source, meta.sourcePath), file);
    }
  }
  return found;
}

/** The `harness.import` entry near the top of a pi session file, if any (reads at most 64 KB). */
function readImportEntry(file: string): { source: string; sourcePath: string } | undefined {
  let head = "";
  try {
    const fd = fs.openSync(file, "r");
    try {
      const buf = Buffer.alloc(64 * 1024);
      head = buf.toString("utf8", 0, fs.readSync(fd, buf, 0, buf.length, 0));
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return undefined;
  }
  const lines = head.split("\n").slice(0, 6);
  for (const line of lines) {
    if (!line.includes(IMPORT_ENTRY_TYPE)) continue;
    try {
      const e = JSON.parse(line);
      if (e?.type === "custom" && e.customType === IMPORT_ENTRY_TYPE && typeof e.data?.source === "string" && typeof e.data?.sourcePath === "string") return e.data;
    } catch {
      /* partial line */
    }
  }
  return undefined;
}

function samePath(a: string, b: string): boolean {
  const norm = (p: string) => {
    let r = path.resolve(p);
    try {
      r = fs.realpathSync(r);
    } catch {
      /* keep */
    }
    return process.platform === "win32" || process.platform === "darwin" ? r.toLowerCase() : r;
  };
  return norm(a) === norm(b);
}

const titleOf = (s: ParsedSession) => oneLine(s.title || firstUserText(s.messages) || "Untitled", 100);

/** Local sessions of the other agents, newest first. */
export async function scanExternalSessions(opts: ScanOptions = {}): Promise<ExternalSession[]> {
  const imported = importedSources(opts.sessionDir);
  return parsedSessions(opts.home)
    .filter((s) => !opts.cwd || samePath(s.cwd, opts.cwd))
    .map((s) => {
      const importedAs = imported.get(sourceKey(s.source, s.path));
      return {
        source: s.source,
        path: s.path,
        cwd: s.cwd,
        title: titleOf(s),
        modified: s.modified,
        messages: s.messages.filter((m) => m.role === "user" || m.role === "assistant").length,
        imported: !!importedAs,
        ...(importedAs ? { importedAs } : {}),
      };
    })
    .sort((a, b) => b.modified - a.modified);
}

// ---------------------------------------------------------------- import

/**
 * Convert one external session into a pi session for `cwd`. Only sources that
 * a scan finds are accepted. Already-imported sources are skipped (the
 * earlier pi session is returned with `skipped: true`) unless `force`.
 */
export async function importExternalSession(item: { source: string; path: string }, opts: ImportOptions): Promise<{ path: string; title: string; skipped?: boolean }> {
  const parsed = parsedSessions(opts.home).find((s) => s.source === item.source && s.path === item.path);
  if (!parsed) throw new Error(`no importable ${item.source} session at ${item.path}`);
  const name = `Imported · ${titleOf(parsed)}`;
  if (!opts.force) {
    const existing = importedSources(opts.sessionDir).get(sourceKey(parsed.source, parsed.path));
    if (existing && fs.existsSync(existing)) return { path: existing, title: name, skipped: true };
  }
  const sm = SessionManager.create(path.resolve(opts.cwd), opts.sessionDir);
  sm.appendCustomEntry(IMPORT_ENTRY_TYPE, {
    source: parsed.source,
    sourcePath: parsed.path,
    sourceId: parsed.sourceId,
    sourceCwd: parsed.cwd,
    sourceTitle: parsed.title,
    sourceModel: parsed.model,
    sourceCreated: parsed.created,
    sourceModified: parsed.modified,
    importedAt: Date.now(),
  });
  sm.appendSessionInfo(name);
  for (const m of parsed.messages) sm.appendMessage(m);
  const file = sm.getSessionFile();
  if (!file || !fs.existsSync(file)) throw new Error("import produced no session file");
  return { path: file, title: name };
}

// ------------------------------------------------------------------- API

const MAX_ITEMS = 500;

function projectFor(app: App, projectId: unknown) {
  if (projectId === undefined || projectId === null) return undefined;
  if (typeof projectId !== "string" || projectId.length > 64) throw new ApiError("bad_request", "projectId must be a string");
  const rec = app.store.data.projects.find((p) => p.id === projectId);
  if (!rec) throw new ApiError("not_found", `unknown project ${projectId}`);
  return rec;
}

function register() {
  registerMethod("import.scan", async (p: Params, app: App) => {
    const project = projectFor(app, p.projectId);
    const list = await scanExternalSessions();
    if (!project) return list;
    return list
      .map((s) => ({ ...s, matchesProject: samePath(s.cwd, project.path) }))
      .sort((a, b) => Number(b.matchesProject) - Number(a.matchesProject) || b.modified - a.modified);
  });

  registerMethod("import.run", async (p: Params, app: App) => {
    const project = projectFor(app, p.projectId) ?? app.projects()[0];
    if (!project) throw new ApiError("bad_request", "no project open");
    if (!Array.isArray(p.items) || !p.items.length) throw new ApiError("bad_request", "items must be a non-empty array");
    if (p.items.length > MAX_ITEMS) throw new ApiError("bad_request", "too many items");
    const items = p.items.map((it: any) => {
      if (!it || !SOURCES.includes(it.source) || typeof it.path !== "string" || it.path.length > 8192) throw new ApiError("bad_request", "each item needs a source and a path");
      return { source: it.source as SourceKind, path: it.path as string };
    });
    const imported: { path: string; title: string; skipped?: boolean }[] = [];
    const failed: { source: string; path: string; error: string }[] = [];
    for (const it of items) {
      try {
        imported.push(await importExternalSession(it, { cwd: project.path }));
      } catch (err: any) {
        failed.push({ ...it, error: String(err?.message ?? err) });
      }
    }
    if (imported.some((r) => !r.skipped)) app.emit({ t: "sessions_changed", p: project.id });
    if (!imported.length && failed.length) throw new ApiError("import_failed", failed[0].error);
    return { imported, ...(failed.length ? { failed } : {}) };
  });
}

// api.ts imports this module for its side effect. When that import starts the
// cycle, api.ts has not finished evaluating yet, so registration waits a tick.
try {
  register();
} catch {
  queueMicrotask(register);
}
