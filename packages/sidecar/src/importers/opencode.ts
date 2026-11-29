/**
 * OpenCode importer.
 *
 * OpenCode keeps its data in `${XDG_DATA_HOME:-~/.local/share}/opencode/`.
 * Older releases store one JSON file per record under `storage/`:
 *
 *   session/<projectID>/<sessionID>.json   {id, title, directory, parentID?, time: {created, updated}}
 *   message/<sessionID>/<messageID>.json   {id, role, time: {created}, modelID?, providerID?, tokens?, cost?, error?}
 *   part/<messageID>/<partID>.json         {id, type: text | reasoning | tool | file | step-start | …}
 *   project/<projectID>.json               {id, worktree}
 *
 * (some early builds nest these as storage/session/{info,message,part}/…).
 * Later releases moved the same records into SQLite (`opencode.db`, tables
 * `session`, `message`, `part` with the record JSON in a `data` column); those
 * are read with node:sqlite when available. Layouts that match neither are
 * skipped. Sub-agent sessions (with a parentID) are not listed.
 */

import fs from "node:fs";
import path from "node:path";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import { dataUrlImage, isAbs, lastModel, listDir, makeUsage, mtime, readJson, toMs, Transcript } from "./common.ts";
import type { ParsedSession } from "./common.ts";

export function opencodeDataDir(home: string, env: NodeJS.ProcessEnv | undefined): string {
  return path.join(env?.XDG_DATA_HOME || path.join(home, ".local", "share"), "opencode");
}

interface RawSession {
  info: any;
  messages: { info: any; parts: any[] }[];
}

export interface OpenCodeRef {
  /** Path reported to clients: the session JSON file, or `<db>#<sessionID>`. */
  path: string;
  id: string;
  load: () => RawSession | undefined;
}

const byTimeThenId = (a: any, b: any) => (toMs(a?.time?.created) ?? 0) - (toMs(b?.time?.created) ?? 0) || String(a?.id ?? "").localeCompare(String(b?.id ?? ""));
const byId = (a: any, b: any) => String(a?.id ?? "").localeCompare(String(b?.id ?? ""));

function readDirJson(dir: string): any[] {
  return listDir(dir)
    .filter((e) => e.isFile() && e.name.endsWith(".json"))
    .map((e) => readJson(path.join(dir, e.name)))
    .filter((v) => v && typeof v === "object");
}

// ------------------------------------------------------------ JSON files

function jsonRefs(storage: string): OpenCodeRef[] {
  const refs: OpenCodeRef[] = [];
  const projects = new Map<string, string>();
  for (const p of readDirJson(path.join(storage, "project"))) if (typeof p.id === "string" && isAbs(p.worktree)) projects.set(p.id, p.worktree);

  const add = (file: string, projectID?: string) => {
    const id = path.basename(file, ".json");
    refs.push({
      path: file,
      id,
      load: () => {
        const info = readJson(file);
        if (!info || typeof info !== "object") return undefined;
        const sid = typeof info.id === "string" ? info.id : id;
        if (!info.directory && projectID && projects.has(projectID)) info.directory = projects.get(projectID);
        const msgDir = [path.join(storage, "message", sid), path.join(storage, "session", "message", sid)].find((d) => fs.existsSync(d));
        if (!msgDir) return { info, messages: [] };
        let total = 0;
        const messages = readDirJson(msgDir).map((m) => {
          const mid = String(m.id ?? "");
          const partDir = [path.join(storage, "part", mid), path.join(storage, "session", "part", sid, mid)].find((d) => fs.existsSync(d));
          const parts = partDir ? readDirJson(partDir) : [];
          total += parts.length;
          return { info: m, parts };
        });
        if (total > 200_000) return undefined;
        return { info, messages };
      },
    });
  };

  const sessionRoot = path.join(storage, "session");
  for (const e of listDir(sessionRoot)) {
    if (!e.isDirectory() || e.name === "message" || e.name === "part") continue;
    for (const f of listDir(path.join(sessionRoot, e.name))) {
      if (f.isFile() && f.name.endsWith(".json")) add(path.join(sessionRoot, e.name, f.name), e.name === "info" ? undefined : e.name);
    }
  }
  return refs;
}

// ---------------------------------------------------------------- SQLite

function sqliteRefs(db: string): OpenCodeRef[] {
  let st: fs.Stats;
  try {
    st = fs.statSync(db);
  } catch {
    return [];
  }
  if (!st.isFile()) return [];
  const sqlite: any = (process as any).getBuiltinModule?.("node:sqlite");
  if (!sqlite?.DatabaseSync) return [];
  const open = () => new sqlite.DatabaseSync(db, { readOnly: true });
  let rows: any[] = [];
  try {
    const conn = open();
    try {
      rows = conn.prepare("SELECT id, parent_id, directory, title, time_created, time_updated FROM session").all();
    } finally {
      conn.close();
    }
  } catch {
    return []; // missing tables or an incompatible schema
  }
  const parse = (s: unknown) => {
    try {
      const v = typeof s === "string" ? JSON.parse(s) : undefined;
      return v && typeof v === "object" ? v : undefined;
    } catch {
      return undefined;
    }
  };
  return rows
    .filter((r) => typeof r.id === "string")
    .map((r) => ({
      path: `${db}#${r.id}`,
      id: r.id,
      load: () => {
        const info = { id: r.id, parentID: r.parent_id ?? undefined, directory: r.directory, title: r.title, time: { created: r.time_created, updated: r.time_updated } };
        try {
          const conn = open();
          try {
            const msgs = conn.prepare("SELECT id, time_created, data FROM message WHERE session_id = ?").all(r.id);
            const parts = conn.prepare("SELECT id, message_id, data FROM part WHERE session_id = ?").all(r.id);
            const partsBy = new Map<string, any[]>();
            for (const p of parts) {
              const v = parse(p.data);
              if (!v) continue;
              const list = partsBy.get(p.message_id) ?? [];
              list.push({ ...v, id: p.id });
              partsBy.set(p.message_id, list);
            }
            const messages = msgs
              .map((m: any) => {
                const v = parse(m.data);
                if (!v) return undefined;
                v.id = m.id;
                v.time ??= { created: m.time_created };
                return { info: v, parts: partsBy.get(m.id) ?? [] };
              })
              .filter(Boolean);
            return { info, messages };
          } finally {
            conn.close();
          }
        } catch {
          return undefined;
        }
      },
    }));
}

/** Every OpenCode session reference (SQLite first, then JSON files not already in the database). */
export function findOpenCodeSessions(dataDir: string): OpenCodeRef[] {
  const fromDb = sqliteRefs(path.join(dataDir, "opencode.db"));
  const seen = new Set(fromDb.map((r) => r.id));
  return [...fromDb, ...jsonRefs(path.join(dataDir, "storage")).filter((r) => !seen.has(r.id))];
}

// ------------------------------------------------------------- convert

function apiFor(provider: unknown): string {
  switch (provider) {
    case "anthropic":
      return "anthropic-messages";
    case "openai":
      return "openai-responses";
    case "google":
      return "google-generative-ai";
    default:
      return "openai-completions";
  }
}

export function convertOpenCode(ref: OpenCodeRef, raw: RawSession | undefined): ParsedSession | undefined {
  if (!raw) return undefined;
  const { info } = raw;
  if (info.parentID) return undefined;
  const messages = [...raw.messages].sort((a, b) => byTimeThenId(a.info, b.info));
  let cwd = isAbs(info.directory) ? info.directory : "";
  const t = new Transcript();
  let last = toMs(info.time?.updated);
  for (const { info: m, parts: unsorted } of messages) {
    const parts = [...unsorted].sort(byId);
    const ts = toMs(m.time?.created);
    if (ts) last = Math.max(last ?? 0, ts);
    if (m.role === "user") {
      const content: (TextContent | ImageContent)[] = [];
      for (const p of parts) {
        if (p.type === "text" && typeof p.text === "string" && !p.synthetic && !p.ignored) content.push({ type: "text", text: p.text });
        else if (p.type === "file") {
          const im = dataUrlImage(p.url);
          if (im) content.push(im);
        }
      }
      t.user(content, ts);
      continue;
    }
    if (m.role !== "assistant") continue;
    if (!cwd && isAbs(m.path?.cwd)) cwd = m.path.cwd;
    const tok = m.tokens ?? {};
    const base = { api: apiFor(m.providerID), model: typeof m.modelID === "string" ? m.modelID : undefined, timestamp: ts };
    let usage: ReturnType<typeof makeUsage> | undefined = makeUsage({ input: tok.input, output: tok.output, cacheRead: tok.cache?.read, cacheWrite: tok.cache?.write, cost: m.cost });
    let step = 0;
    let results: { id: string; text: string; isError: boolean; ts?: number }[] = [];
    const flush = () => {
      for (const r of results) t.toolResult(r.id, r.text, r.isError, r.ts);
      results = [];
    };
    const meta = () => {
      const out = { ...base, key: `${m.id}:${step}`, usage };
      usage = undefined; // tokens are per message: count them once
      return out;
    };
    for (const p of parts) {
      if (p.type === "step-start" && results.length) {
        flush();
        step++;
      } else if (p.type === "text" && typeof p.text === "string" && !p.synthetic) t.assistant([{ type: "text", text: p.text }], meta());
      else if (p.type === "reasoning" && typeof p.text === "string") t.assistant([{ type: "thinking", thinking: p.text }], meta());
      else if (p.type === "tool" && typeof p.callID === "string" && typeof p.tool === "string") {
        const s = p.state ?? {};
        t.toolCall(p.callID, p.tool, s.input ?? {}, meta());
        const end = toMs(s.time?.end);
        if (s.status === "completed") results.push({ id: p.callID, text: typeof s.output === "string" ? s.output : JSON.stringify(s.output ?? ""), isError: false, ts: end });
        else if (s.status === "error") results.push({ id: p.callID, text: String(s.error ?? "error"), isError: true, ts: end });
      }
    }
    flush();
    const err = m.error;
    if (err && err.name !== "MessageAbortedError") t.assistant([], { ...meta(), errorMessage: String(err.data?.message ?? err.name ?? "error") });
  }
  if (!cwd) return undefined;
  const out = t.finish();
  return {
    source: "opencode",
    path: ref.path,
    sourceId: typeof info.id === "string" ? info.id : ref.id,
    cwd,
    title: typeof info.title === "string" && info.title.trim() && !/^New session - /.test(info.title) ? info.title.trim() : undefined,
    model: lastModel(out),
    created: toMs(info.time?.created),
    modified: last ?? (ref.path.includes("#") ? 0 : mtime(ref.path)),
    messages: out,
  };
}
