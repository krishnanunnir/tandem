/**
 * Shared pieces for the session importers: the normalised conversation shape
 * every source is parsed into, and a small transcript builder that emits pi
 * messages (user / assistant / toolResult) with the ordering pi expects.
 *
 * Importers only ever read the source tools' files.
 */

import fs from "node:fs";
import path from "node:path";
import type { AssistantMessage, ImageContent, TextContent, ToolCall, ToolResultMessage, Usage, UserMessage } from "@earendil-works/pi-ai";

export type SourceKind = "claude-code" | "codex" | "opencode";

export type PiMessage = UserMessage | AssistantMessage | ToolResultMessage;

/** A source session parsed into pi messages. */
export interface ParsedSession {
  source: SourceKind;
  /** Source location (file path; for OpenCode SQLite `<db>#<sessionID>`). */
  path: string;
  /** The source tool's own session id, when it has one. */
  sourceId?: string;
  cwd: string;
  /** Source title / summary, if the source stores one. */
  title?: string;
  model?: string;
  created?: number;
  modified: number;
  messages: PiMessage[];
}

/** Source files larger than this are skipped. */
export const MAX_SOURCE_BYTES = 50 * 1024 * 1024;
/** Tool outputs (and other giant text) are truncated to about this many characters. */
export const MAX_TEXT = 60_000;

export function clip(s: string, n = MAX_TEXT): string {
  return s.length > n ? s.slice(0, n) + `\n… [truncated ${s.length - n} characters on import]` : s;
}

/** Parse a timestamp (ISO string, seconds or milliseconds) into epoch milliseconds. */
export function toMs(v: unknown, fallback?: number): number | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return v < 1e11 ? Math.round(v * 1000) : Math.round(v);
  if (typeof v === "string" && v) {
    const t = Date.parse(v);
    if (!Number.isNaN(t)) return t;
    if (/^\d+(\.\d+)?$/.test(v)) return toMs(Number(v), fallback);
  }
  return fallback;
}

export function emptyUsage(): Usage {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);

export function makeUsage(u: { input?: unknown; output?: unknown; cacheRead?: unknown; cacheWrite?: unknown; cost?: unknown }): Usage {
  const usage = emptyUsage();
  usage.input = num(u.input);
  usage.output = num(u.output);
  usage.cacheRead = num(u.cacheRead);
  usage.cacheWrite = num(u.cacheWrite);
  usage.totalTokens = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
  usage.cost.total = num(u.cost);
  return usage;
}

/** Stringify any tool output shape (string, content blocks, objects) into text. */
export function stringify(v: unknown): string {
  if (v === undefined || v === null) return "";
  if (typeof v === "string") return v;
  if (Array.isArray(v)) {
    return v
      .map((b: any) => (typeof b === "string" ? b : b?.type === "text" || b?.type === "input_text" || b?.type === "output_text" ? String(b.text ?? "") : b?.type === "image" || b?.type === "input_image" ? "[image]" : JSON.stringify(b)))
      .filter(Boolean)
      .join("\n");
  }
  try {
    return JSON.stringify(v, null, 2);
  } catch {
    return String(v);
  }
}

// ------------------------------------------------------------------ tools

const PI_TOOL: Record<string, string> = {
  read: "read",
  write: "write",
  edit: "edit",
  multiedit: "edit",
  bash: "bash",
  shell: "bash",
  shell_command: "bash",
  local_shell: "bash",
  exec_command: "bash",
  grep: "grep",
  glob: "find",
  ls: "ls",
  list: "ls",
};

const pick = (o: any, ...keys: string[]) => {
  for (const k of keys) if (o?.[k] !== undefined && o[k] !== null) return o[k];
  return undefined;
};

/** Join an argv array into a shell command line, unwrapping `bash -lc "…"`. */
export function argvToCommand(v: unknown): string {
  if (typeof v === "string") return v;
  if (!Array.isArray(v)) return "";
  const argv = v.map(String);
  if (argv.length >= 3 && /(^|\/)(ba|z)?sh$/.test(argv[0]) && /^-l?c$/.test(argv[1])) return argv.slice(2).join(" ");
  return argv.map((a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`)).join(" ");
}

/**
 * Map a source tool call onto pi's built-in tools where the meaning is
 * obvious (Read→read, Bash/shell→bash, Glob→find…), translating arguments to
 * pi's schemas. Anything else keeps its name and arguments.
 */
export function mapTool(name: string, args: unknown): { name: string; arguments: Record<string, any> } {
  const a: any = args && typeof args === "object" && !Array.isArray(args) ? args : args === undefined ? {} : { input: args };
  const target = PI_TOOL[name.toLowerCase()];
  if (!target) return { name, arguments: a };
  const filePath = pick(a, "file_path", "filePath", "path", "notebook_path");
  const clean = (o: Record<string, any>) => {
    for (const k of Object.keys(o)) if (o[k] === undefined) delete o[k];
    return o;
  };
  switch (target) {
    case "read":
      return { name: "read", arguments: clean({ path: filePath, offset: pick(a, "offset"), limit: pick(a, "limit") }) };
    case "write":
      return { name: "write", arguments: clean({ path: filePath, content: pick(a, "content") }) };
    case "edit": {
      const list = Array.isArray(a.edits) ? a.edits : [a];
      const edits = list
        .map((e: any) => ({ oldText: pick(e, "old_string", "oldString", "oldText"), newText: pick(e, "new_string", "newString", "newText") }))
        .filter((e: any) => typeof e.oldText === "string" && typeof e.newText === "string");
      return edits.length ? { name: "edit", arguments: { path: filePath, edits } } : { name, arguments: a };
    }
    case "bash": {
      const command = argvToCommand(pick(a, "command", "cmd"));
      if (!command) return { name, arguments: a };
      const ms = pick(a, "timeout_ms", "timeout");
      // Claude Code / OpenCode / Codex give timeouts in milliseconds; pi takes seconds.
      const timeout = typeof ms === "number" && ms > 0 ? Math.max(1, Math.round(ms / 1000)) : undefined;
      return { name: "bash", arguments: clean({ command, timeout }) };
    }
    case "grep":
      return {
        name: "grep",
        arguments: clean({
          pattern: pick(a, "pattern"),
          path: pick(a, "path"),
          glob: pick(a, "glob", "include"),
          ignoreCase: a["-i"] === true ? true : undefined,
          context: pick(a, "-C", "context"),
          limit: pick(a, "head_limit", "limit"),
        }),
      };
    case "find":
      return { name: "find", arguments: clean({ pattern: pick(a, "pattern"), path: pick(a, "path") }) };
    case "ls":
      return { name: "ls", arguments: clean({ path: filePath }) };
  }
  return { name, arguments: a };
}

// ------------------------------------------------------------- transcript

export interface AssistantMeta {
  api: string;
  model?: string;
  usage?: Usage;
  timestamp?: number;
  /** Source message id: assistant chunks with the same key form one message. */
  key?: string;
  errorMessage?: string;
}

type AssistantBlock = TextContent | { type: "thinking"; thinking: string } | ToolCall;

/**
 * Builds a pi message list. Consecutive assistant chunks are merged into one
 * assistant message; tool results follow the assistant message that made the
 * call; results for unknown calls are dropped.
 */
export class Transcript {
  readonly messages: PiMessage[] = [];
  private keys = new Map<AssistantMessage, string | undefined>();
  private calls = new Map<string, { name: string; owner: AssistantMessage }>();
  private answered = new Set<string>();
  private lastTs = 0;
  private fallbackModel: string | undefined;

  constructor(fallbackModel?: string) {
    this.fallbackModel = fallbackModel;
  }

  setModel(model: string | undefined) {
    if (model) this.fallbackModel = model;
  }

  private ts(t?: number) {
    const v = t ?? this.lastTs;
    if (v) this.lastTs = Math.max(this.lastTs, v);
    return v || Date.now();
  }

  user(content: string | (TextContent | ImageContent)[], timestamp?: number) {
    const parts = typeof content === "string" ? (content.trim() ? [{ type: "text" as const, text: clip(content) }] : []) : content.filter((b) => b.type === "image" || b.text.trim());
    if (!parts.length) return;
    const onlyText = parts.every((b) => b.type === "text");
    this.messages.push({
      role: "user",
      content: onlyText ? parts.map((b) => (b as TextContent).text).join("\n\n") : parts,
      timestamp: this.ts(timestamp),
    });
  }

  private lastAssistant(key?: string): AssistantMessage | undefined {
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const m = this.messages[i];
      if (m.role === "assistant") {
        // Directly after an assistant message: always continue it.
        if (i === this.messages.length - 1) return m;
        // Separated only by tool results: continue it when it is the same source message.
        return key !== undefined && this.keys.get(m) === key ? m : undefined;
      }
      if (m.role !== "toolResult") return undefined;
    }
    return undefined;
  }

  assistant(blocks: AssistantBlock[], meta: AssistantMeta) {
    const kept: AssistantBlock[] = [];
    for (const b of blocks) {
      if (b.type === "text" && b.text.trim()) kept.push({ type: "text", text: b.text });
      else if (b.type === "thinking" && b.thinking.trim()) kept.push({ type: "thinking", thinking: b.thinking });
      else if (b.type === "toolCall" && b.id && !this.calls.has(b.id)) kept.push(b);
    }
    if (!kept.length && !meta.errorMessage) return;
    let msg = this.lastAssistant(meta.key);
    if (!msg) {
      msg = {
        role: "assistant",
        content: [],
        api: meta.api,
        provider: "imported",
        model: meta.model || this.fallbackModel || "unknown",
        usage: meta.usage ?? emptyUsage(),
        stopReason: "stop",
        timestamp: this.ts(meta.timestamp),
      };
      this.keys.set(msg, meta.key);
      this.messages.push(msg);
    } else if (meta.usage && meta.key !== undefined && this.keys.get(msg) !== meta.key) {
      // A different source message merged in: add its usage.
      const u = msg.usage;
      u.input += meta.usage.input;
      u.output += meta.usage.output;
      u.cacheRead += meta.usage.cacheRead;
      u.cacheWrite += meta.usage.cacheWrite;
      u.totalTokens += meta.usage.totalTokens;
      u.cost.total += meta.usage.cost.total;
      this.keys.set(msg, meta.key);
    }
    if (meta.errorMessage) msg.errorMessage = clip(meta.errorMessage, 4000);
    for (const b of kept) {
      msg.content.push(b as any);
      if (b.type === "toolCall") this.calls.set(b.id, { name: b.name, owner: msg });
    }
  }

  /** Add a tool call (already mapped to pi's naming). */
  toolCall(id: string, sourceName: string, args: unknown, meta: AssistantMeta) {
    const mapped = mapTool(sourceName, args);
    this.assistant([{ type: "toolCall", id, name: mapped.name, arguments: mapped.arguments }], meta);
  }

  hasCall(id: string) {
    return this.calls.has(id);
  }

  toolResult(callId: string, content: string | (TextContent | ImageContent)[], isError: boolean, timestamp?: number) {
    const call = this.calls.get(callId);
    if (!call || this.answered.has(callId)) return;
    this.answered.add(callId);
    const parts: (TextContent | ImageContent)[] = typeof content === "string" ? [{ type: "text", text: clip(content) }] : content.map((b) => (b.type === "text" ? { type: "text", text: clip(b.text) } : b));
    this.messages.push({
      role: "toolResult",
      toolCallId: callId,
      toolName: call.name,
      content: parts.length ? parts : [{ type: "text", text: "" }],
      isError,
      timestamp: this.ts(timestamp),
    });
  }

  /** Final pass: stop reasons, and drop assistant messages with nothing a model could replay. */
  finish(): PiMessage[] {
    const out: PiMessage[] = [];
    for (const m of this.messages) {
      if (m.role === "assistant") {
        const visible = m.content.some((b) => b.type === "text" || b.type === "toolCall");
        if (!visible && !m.errorMessage) continue;
        m.stopReason = m.content.some((b) => b.type === "toolCall") ? "toolUse" : m.errorMessage && !visible ? "error" : "stop";
      }
      out.push(m);
    }
    return out;
  }
}

/** First user text in a message list, for titles. */
export function firstUserText(messages: PiMessage[]): string {
  for (const m of messages) {
    if (m.role !== "user") continue;
    const t = typeof m.content === "string" ? m.content : m.content.map((b) => (b.type === "text" ? b.text : "")).join(" ");
    if (t.trim()) return t;
  }
  return "";
}

export function lastModel(messages: PiMessage[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === "assistant" && m.model !== "unknown") return m.model;
  }
  return undefined;
}

export function oneLine(s: string, n = 80): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n - 1).trimEnd() + "…" : t;
}

// ---------------------------------------------------------------- files

export function readJson(file: string): any {
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > MAX_SOURCE_BYTES) return undefined;
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

/** Parse a JSONL file, skipping malformed lines. Undefined when missing or too large. */
export function readJsonl(file: string): any[] | undefined {
  let text: string;
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > MAX_SOURCE_BYTES) return undefined;
    text = fs.readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
  const out: any[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const v = JSON.parse(line);
      if (v && typeof v === "object") out.push(v);
    } catch {
      /* skip partial or corrupt lines */
    }
  }
  return out;
}

export function listDir(dir: string): fs.Dirent[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

export function mtime(file: string): number {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

/** Decode a data URL into an image block, if it is a supported image. */
export function dataUrlImage(url: unknown): ImageContent | undefined {
  if (typeof url !== "string") return undefined;
  const m = /^data:(image\/(?:png|jpeg|gif|webp));base64,(.+)$/s.exec(url);
  return m ? { type: "image", mimeType: m[1], data: m[2] } : undefined;
}

export const isAbs = (p: unknown): p is string => typeof p === "string" && path.isAbsolute(p);
