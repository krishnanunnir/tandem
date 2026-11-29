import { memo, useEffect, useMemo, useState } from "react";
import { Icon } from "../icons";
import { diffFor } from "../diff";
import type { DiffLine } from "../diff";
import type { ToolView } from "../store";
import { cx, fmtDuration } from "../util";
import { CopyButton } from "./common";

export const TOOL_LABEL: Record<string, string> = { read: "Read", write: "Write", edit: "Update", bash: "Bash", grep: "Search", find: "Find", ls: "List", subagent: "Agent" };
const DENIED = /declined|denied|plan mode/i;

export function toolSummary(name: string, a: any = {}) {
  if (name === "bash") return a.command || "";
  if (name === "grep") return `"${a.pattern || ""}"` + (a.path && a.path !== "." ? ` in ${a.path}` : "") + (a.glob ? ` (${a.glob})` : "");
  if (name === "find") return (a.pattern || "") + (a.path && a.path !== "." ? ` in ${a.path}` : "");
  if (name === "read") return (a.path || "") + (a.offset || a.limit ? ` · lines ${a.offset || 1}–${a.limit ? (a.offset || 1) + a.limit - 1 : "end"}` : "");
  if (name === "ls") return a.path || ".";
  if (name === "subagent") return a.title || a.task || (Array.isArray(a.tasks) ? `${a.tasks.length} parallel tasks` : "");
  if (a.path) return a.path;
  const s = JSON.stringify(a);
  return s === "{}" ? "" : s.length > 160 ? s.slice(0, 160) + "…" : s;
}
export function bashExit(text?: string | null) {
  const m = /Command exited with code (-?\d+)\s*$/.exec(text || "");
  return m ? +m[1] : null;
}
export function bashOutput(text?: string | null) {
  return String(text || "").replace(/\n*Command exited with code -?\d+\s*$/, "");
}
function outputSummary(t: ToolView) {
  if (t.isError || t.text == null) return "";
  const text = t.text;
  const lines = text ? text.split("\n").filter(Boolean).length : 0;
  if (t.name === "read") return `${lines} lines`;
  if (t.name === "ls") return `${lines} entries`;
  if (t.name === "find") return /no files found/i.test(text) ? "no files" : `${lines} files`;
  if (t.name === "grep") return /no matches/i.test(text) ? "no matches" : `${lines} matches`;
  return "";
}

export function DiffView({ lines, numbers = true }: { lines: DiffLine[]; numbers?: boolean }) {
  return (
    <div className="diff">
      <div className="diff-pad" />
      {lines.map((l, i) =>
        l.t === "gap" ? (
          <div key={i} className="ln gap">
            <span className="g">⋯</span>
            {numbers && <span className="nr" />}
            <span className="c">{l.skipped ? `${l.skipped} unchanged line${l.skipped > 1 ? "s" : ""}` : ""}</span>
          </div>
        ) : (
          <div key={i} className={`ln ${l.t}`}>
            <span className="g">{l.t === "add" ? "+" : l.t === "del" ? "−" : " "}</span>
            {numbers && <span className="nr">{l.n ?? ""}</span>}
            <span className="c">{l.s || " "}</span>
          </div>
        ),
      )}
      <div className="diff-pad" />
    </div>
  );
}

function Peek({ t }: { t: ToolView }) {
  const src = t.name === "bash" ? bashOutput(t.text ?? t.partial ?? "") : t.isError && !DENIED.test(t.text || "") ? t.text || "" : t.state === "running" && t.partial ? t.partial : "";
  if (!src) return null;
  const lines = src.split("\n").filter((l) => l.trim());
  if (!lines.length) return null;
  const tail = t.state === "running";
  const pick = tail ? lines.slice(-3) : lines.slice(0, 3);
  const shown = pick.map((l) => (l.length > 160 ? l.slice(0, 160) + "…" : l)).join("\n");
  const n = lines.length - 3;
  const more = n > 0 ? <span className="more">{tail ? `${n} earlier line${n > 1 ? "s" : ""}` : `+${n} more line${n > 1 ? "s" : ""}`}</span> : null;
  return (
    <div className={cx("tool-peek", t.isError && "err")}>
      <span className="elbow">⎿</span>
      <pre>
        {tail && more && (
          <>
            {more}
            {"\n"}
          </>
        )}
        {shown}
        {!tail && more && (
          <>
            {"\n"}
            {more}
          </>
        )}
      </pre>
    </div>
  );
}

export const ToolRow = memo(function ToolRow({ t }: { t: ToolView }) {
  const [open, setOpen] = useState(!!t.autoOpen);
  useEffect(() => {
    if (t.autoOpen) setOpen(true);
  }, [t.autoOpen]);
  const diff = useMemo(() => diffFor(t.name, t.args, t.details), [t.name, t.args, t.details]);
  const label = TOOL_LABEL[t.name] || t.name;
  const exit = t.name === "bash" ? bashExit(t.text) : null;
  const summary = toolSummary(t.name, t.args);
  const out = t.name === "bash" ? bashOutput(t.text ?? t.partial) : t.text ?? t.partial;
  const hasOut = !!out;
  const hasBody = !!(diff || hasOut);
  const meta: React.ReactNode[] = [];
  if (t.state === "waiting") meta.push(<span key="w" className="badge wait">Awaiting approval</span>);
  else if (t.state === "running") meta.push(<span key="r">Running…</span>);
  else {
    if (diff && !t.isError) {
      if (diff.add) meta.push(<span key="a" className="badge add">+{diff.add}</span>);
      if (diff.del) meta.push(<span key="d" className="badge del">−{diff.del}</span>);
    }
    if (exit) meta.push(<span key="x" className="badge err">exit {exit}</span>);
    else if (t.isError) meta.push(<span key="e" className="badge err">{DENIED.test(t.text || "") ? "Denied" : "Error"}</span>);
    const sum = outputSummary(t);
    if (sum) meta.push(<span key="s">{sum}</span>);
    if (t.ms) meta.push(<span key="m">{fmtDuration(t.ms)}</span>);
  }
  return (
    <div className={cx("tool", t.state, open && "open")}>
      <span className="dot" />
      <button className="tool-head" disabled={!hasBody} onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        <span className="tool-name">{label}</span>
        <span className="tool-arg" title={summary}>
          {summary}
        </span>
        <span className="tool-meta">
          {meta}
          {hasBody && <Icon name="chev" className="chev" />}
        </span>
      </button>
      {!open && <Peek t={t} />}
      <div className="tool-body">
        <div>
          {open && diff && (
            <div className="tool-out">
              <DiffView lines={diff.lines} numbers={diff.lines.some((l) => l.n != null)} />
            </div>
          )}
          {open && hasOut && !(diff && !t.isError) && (
            <div className={cx("tool-out", t.isError && "err")}>
              <div className="lbl">
                <span>{t.name === "bash" && exit != null ? `exit ${exit}` : t.state === "running" ? "live output" : "output"}</span>
                <CopyButton text={out || ""} />
              </div>
              <pre>{out}</pre>
            </div>
          )}
        </div>
      </div>
    </div>
  );
});
