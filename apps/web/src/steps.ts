/** Pure helpers for transcript steps (no JSX, so tests can import them). */
import type { Item, ToolView } from "./store";

export function bashExit(text?: string | null) {
  const m = /Command exited with code (-?\d+)\s*$/.exec(text || "");
  return m ? +m[1] : null;
}

const VERB: Record<string, [string, string, string]> = {
  bash: ["Ran", "command", "commands"],
  read: ["Read", "file", "files"],
  edit: ["Edited", "file", "files"],
  write: ["Wrote", "file", "files"],
  grep: ["Searched", "time", "times"],
  find: ["Searched", "time", "times"],
  ls: ["Listed", "folder", "folders"],
  Agent: ["Ran", "agent", "agents"],
  subagent: ["Ran", "agent", "agents"],
  html_render: ["Rendered", "visual", "visuals"],
};

const IMAGE_PATH_RE = /\.(png|jpe?g|gif|webp|svg|avif)$/i;

export function isImagePath(p: unknown): p is string {
  return typeof p === "string" && p.length > 0 && !/[\r\n]/.test(p) && IMAGE_PATH_RE.test(p.trim());
}

/** Path of an image read by a completed non-error `read` tool call, or null. */
export function readImagePath(t: ToolView): string | null {
  if (t.name !== "read" || t.state !== "ok" || t.isError) return null;
  const raw = t.args?.path ?? t.args?.file_path ?? t.args?.file;
  return isImagePath(raw) ? raw.trim() : null;
}

/** Distinct image paths opened by `read` across a run of tools, in viewing order. */
export function viewedImagePaths(tools: ToolView[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const t of tools) {
    const p = readImagePath(t);
    if (p && !seen.has(p)) {
      seen.add(p);
      out.push(p);
    }
  }
  return out;
}

export interface HtmlRenderRef {
  id: string;
  title: string;
  height: number;
}

/** Completed `html_render` visuals in a run of tools. */
export function htmlRendersOf(tools: ToolView[]): HtmlRenderRef[] {
  const out: HtmlRenderRef[] = [];
  for (const t of tools) {
    if (t.name !== "html_render" || t.state !== "ok" || t.isError) continue;
    const id = t.details?.htmlRenderId;
    if (typeof id !== "string" || !id) continue;
    const title = typeof t.details?.htmlRenderTitle === "string" && t.details.htmlRenderTitle.trim() ? t.details.htmlRenderTitle.trim() : String(t.args?.title ?? "Visual");
    const h = typeof t.details?.htmlRenderHeight === "number" && Number.isFinite(t.details.htmlRenderHeight) ? t.details.htmlRenderHeight : 360;
    out.push({ id, title, height: h });
  }
  return out;
}

/** "Ran 6 commands, read 2 files" plus failure count and total time, for a collapsed run of steps. */
export function activitySummary(tools: ToolView[]) {
  const counts = new Map<string, number>();
  for (const t of tools) {
    const v = VERB[t.name];
    const k = v ? `${v[0]}|${v[1]}|${v[2]}` : "Used|tool|tools";
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  const parts = [...counts].map(([k, n], i) => {
    const [verb, one, many] = k.split("|");
    return `${i ? verb.toLowerCase() : verb} ${n} ${n === 1 ? one : many}`;
  });
  const failed = tools.filter((t) => t.state === "fail" || t.state === "denied" || (t.name === "bash" && (bashExit(t.text) ?? 0) !== 0)).length;
  return { text: parts.join(", "), failed, ms: tools.reduce((n, t) => n + (t.ms || 0), 0) };
}

export type Step = Extract<Item, { kind: "thinking" | "tools" }>;
export const isStep = (it: Item): it is Step => it.kind === "thinking" || it.kind === "tools";

/**
 * Split items into single rows and runs of thinking/tool steps (nothing else between them).
 * Pass `prev` to preserve unchanged `Step[]` array references so React.memo skips finished turns.
 */
export function blocks(items: Item[], prev?: (Item | Step[])[]): (Item | Step[])[] {
  const out: (Item | Step[])[] = [];
  for (const it of items) {
    const last = out[out.length - 1];
    if (isStep(it) && Array.isArray(last)) last.push(it);
    else out.push(isStep(it) ? [it] : it);
  }
  if (prev?.length) {
    const byFirst = new Map<string, Step[]>();
    for (const b of prev) if (Array.isArray(b) && b.length) byFirst.set(b[0].id, b);
    for (let i = 0; i < out.length; i++) {
      const b = out[i];
      if (!Array.isArray(b) || !b.length) continue;
      const old = byFirst.get(b[0].id);
      if (old && old.length === b.length && old.every((s, k) => s === b[k])) out[i] = old;
    }
  }
  return out;
}
