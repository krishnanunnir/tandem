/**
 * Codex CLI importer.
 *
 * Rollouts live in `~/.codex/sessions/YYYY/MM/DD/rollout-<time>-<id>.jsonl`
 * (`$CODEX_HOME` when set; archived ones in `archived_sessions/`). Current
 * files wrap every record as `{timestamp, type, payload}`:
 *
 *   session_meta   payload {id, timestamp, cwd, …}
 *   turn_context   payload {cwd, model, …}
 *   response_item  payload = an OpenAI Responses item: message (role
 *                  user/assistant/developer, content [{type: input_text |
 *                  output_text | input_image, …}]), reasoning, function_call
 *                  {name, arguments: JSON string, call_id}, function_call_output
 *                  {call_id, output}, custom_tool_call {name, input, call_id},
 *                  custom_tool_call_output, local_shell_call {call_id, action}…
 *   event_msg      UI events (duplicates of the above, token counts): ignored
 *
 * Older files put a bare meta object on the first line and the response items
 * unwrapped on the following lines; both shapes are accepted and unknown
 * lines are skipped.
 */

import path from "node:path";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import { dataUrlImage, isAbs, lastModel, listDir, mtime, readJsonl, stringify, toMs, Transcript } from "./common.ts";
import type { ParsedSession } from "./common.ts";

export function codexHome(home: string, env: NodeJS.ProcessEnv | undefined): string {
  return env?.CODEX_HOME || path.join(home, ".codex");
}

/** `rollout-*.jsonl` files under sessions/ (nested by date) and archived_sessions/. */
export function findCodexSessions(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, depth: number) => {
    for (const e of listDir(dir)) {
      const p = path.join(dir, e.name);
      if (e.isDirectory() && depth < 4) walk(p, depth + 1);
      else if (e.isFile() && e.name.startsWith("rollout-") && e.name.endsWith(".jsonl")) out.push(p);
    }
  };
  walk(path.join(root, "sessions"), 0);
  walk(path.join(root, "archived_sessions"), 0);
  return out;
}

const RESPONSE_ITEM_TYPES = new Set([
  "message",
  "reasoning",
  "function_call",
  "function_call_output",
  "custom_tool_call",
  "custom_tool_call_output",
  "local_shell_call",
  "web_search_call",
]);

/** Text Codex injects as user messages (instructions, environment, aborted-turn markers…). */
export function isInjected(text: string): boolean {
  const t = text.trim();
  if (/^# AGENTS\.md instructions\b/.test(t)) return true;
  if (/^<environment_context>/.test(t) || /^<user_instructions>/.test(t)) return true;
  // Any message that is a single <snake_case> … </snake_case> wrapper.
  const m = /^<([a-z][a-z0-9_ -]*)>[\s\S]*<\/([a-z][a-z0-9_ -]*)>$/.exec(t);
  return !!m && m[1] === m[2];
}

function outputOf(raw: unknown): { text: string; isError: boolean } {
  let v: any = raw;
  if (v && typeof v === "object" && !Array.isArray(v) && ("content" in v || "success" in v)) {
    const text = Array.isArray(v.content) ? stringify(v.content) : stringify(v.content ?? "");
    return { text, isError: v.success === false };
  }
  if (typeof v === "string") {
    const s = v.trim();
    if (s.startsWith("{")) {
      try {
        const j = JSON.parse(s);
        if (j && typeof j === "object" && "output" in j) {
          const code = j.metadata?.exit_code;
          return { text: stringify(j.output), isError: typeof code === "number" && code !== 0 };
        }
      } catch {
        /* plain text */
      }
    }
    const code = /^Exit code: (-?\d+)/.exec(s);
    return { text: v, isError: !!code && code[1] !== "0" };
  }
  return { text: stringify(v), isError: false };
}

function parseArgs(s: unknown): unknown {
  if (typeof s !== "string") return s ?? {};
  try {
    return JSON.parse(s);
  } catch {
    return { input: s };
  }
}

export function parseCodexSession(file: string): ParsedSession | undefined {
  const lines = readJsonl(file);
  if (!lines?.length) return undefined;
  let cwd = "";
  let id: string | undefined;
  let created: number | undefined;
  let last: number | undefined;
  const t = new Transcript();
  const api = "openai-responses";

  lines.forEach((line, i) => {
    let kind: string;
    let p: any;
    if (typeof line.type === "string" && line.payload && typeof line.payload === "object") {
      kind = line.type;
      p = line.payload;
    } else if (i === 0 && !line.type && (line.id || line.timestamp)) {
      kind = "session_meta";
      p = line;
    } else if (RESPONSE_ITEM_TYPES.has(line.type)) {
      kind = "response_item";
      p = line;
    } else return;
    const ts = toMs(line.timestamp) ?? toMs(p.timestamp);
    if (kind === "session_meta") {
      if (!id && typeof p.id === "string") id = p.id;
      if (!cwd && isAbs(p.cwd)) cwd = p.cwd;
      created ??= toMs(p.timestamp);
      return;
    }
    if (kind === "turn_context") {
      if (typeof p.model === "string") t.setModel(p.model);
      if (!cwd && isAbs(p.cwd)) cwd = p.cwd;
      return;
    }
    if (kind !== "response_item") return;
    if (ts) last = Math.max(last ?? 0, ts);
    const meta = { api, timestamp: ts };
    switch (p.type) {
      case "message": {
        const content = Array.isArray(p.content) ? p.content : typeof p.content === "string" ? [{ type: "input_text", text: p.content }] : [];
        if (p.role === "user") {
          const parts: (TextContent | ImageContent)[] = [];
          for (const c of content) {
            if ((c?.type === "input_text" || c?.type === "text") && typeof c.text === "string") {
              if (isInjected(c.text)) {
                const m = /<cwd>([^<]+)<\/cwd>/.exec(c.text);
                if (!cwd && m && path.isAbsolute(m[1].trim())) cwd = m[1].trim();
              } else parts.push({ type: "text", text: c.text });
            } else if (c?.type === "input_image") {
              const im = dataUrlImage(c.image_url);
              if (im) parts.push(im);
            }
          }
          t.user(parts, ts);
        } else if (p.role === "assistant") {
          const text = content
            .filter((c: any) => (c?.type === "output_text" || c?.type === "text") && typeof c.text === "string")
            .map((c: any) => c.text)
            .join("");
          t.assistant([{ type: "text", text }], meta);
        }
        // developer / system messages are Codex's own instructions: skipped.
        break;
      }
      case "reasoning": {
        const pieces = [...(Array.isArray(p.summary) ? p.summary : []), ...(Array.isArray(p.content) ? p.content : [])]
          .map((s: any) => (typeof s?.text === "string" ? s.text : ""))
          .filter(Boolean);
        if (pieces.length) t.assistant([{ type: "thinking", thinking: pieces.join("\n\n") }], meta);
        break;
      }
      case "function_call":
        if (typeof p.name === "string" && typeof p.call_id === "string") t.toolCall(p.call_id, p.name, parseArgs(p.arguments), meta);
        break;
      case "custom_tool_call":
        if (typeof p.name === "string" && typeof p.call_id === "string") t.toolCall(p.call_id, p.name, { input: p.input ?? "" }, meta);
        break;
      case "local_shell_call": {
        const callId = p.call_id ?? p.id;
        if (typeof callId === "string") t.toolCall(callId, "local_shell", { command: p.action?.command, timeout_ms: p.action?.timeout_ms }, meta);
        break;
      }
      case "function_call_output":
      case "custom_tool_call_output":
        if (typeof p.call_id === "string") {
          const out = outputOf(p.output);
          t.toolResult(p.call_id, out.text, out.isError, ts);
        }
        break;
    }
  });
  if (!cwd) return undefined;
  const messages = t.finish();
  return {
    source: "codex",
    path: file,
    sourceId: id ?? path.basename(file, ".jsonl"),
    cwd,
    model: lastModel(messages),
    created,
    modified: last ?? created ?? mtime(file),
    messages,
  };
}
