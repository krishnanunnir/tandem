import { memo, useEffect, useMemo, useState } from "react";
import { Icon } from "../icons";
import { diffFor } from "../diff";
import type { DiffLine } from "../diff";
import type { ToolView } from "../store";
import { app, useApp } from "../store";
import { openSession } from "../actions";
import { bashExit, readImagePath } from "../steps";
export { activitySummary, bashExit } from "../steps";
import { cx, fmtDuration } from "../util";
import { CopyButton } from "./common";
import { StatusGlyph, StatusPill } from "./Status";
import type { StatusTone } from "./Status";
import { ReadImagePreview } from "./ViewedImages";

function toolTone(state: ToolView["state"]): StatusTone {
  if (state === "running") return "running";
  if (state === "waiting") return "warn";
  if (state === "ok") return "ok";
  if (state === "fail" || state === "denied") return "err";
  return "idle";
}

export const TOOL_LABEL: Record<string, string> = { read: "Read", write: "Write", edit: "Update", bash: "Bash", grep: "Search", find: "Find", ls: "List", Agent: "Agent", SendMessage: "Message", TaskStop: "Stop agent", start_session: "New session", list_sessions: "Sessions", stop_session: "Stop session", html_render: "Render", ask_user: "Asked",
  // Names in transcripts from before the Claude Code tool names.
  subagent: "Agent", session_start: "New session", session_send: "Message session", session_status: "Session status", session_stop: "Stop session" };
const childTitle = (id: unknown) => app.v.children.find((c) => c.id === id)?.title ?? String(id ?? "");
const DENIED = /declined|denied|plan mode/i;

export function toolSummary(name: string, a: any = {}) {
  // The model's short description of the command (as in Claude Code), else the command itself.
  if (name === "bash") return a.description || a.command || "";
  if (name === "grep") return `"${a.pattern || ""}"` + (a.path && a.path !== "." ? ` in ${a.path}` : "") + (a.glob ? ` (${a.glob})` : "");
  if (name === "find") return (a.pattern || "") + (a.path && a.path !== "." ? ` in ${a.path}` : "");
  if (name === "read") return (a.path || "") + (a.offset || a.limit ? ` · lines ${a.offset || 1}–${a.limit ? (a.offset || 1) + a.limit - 1 : "end"}` : "");
  if (name === "ls") return a.path || ".";
  if (name === "html_render") return a.title || "HTML visual";
  if (name === "ask_user") {
    const qs = Array.isArray(a.questions) ? a.questions : [];
    if (qs.length === 1 && qs[0]?.text) return String(qs[0].text);
    if (qs.length > 1) return `${qs.length} questions`;
    return "";
  }
  if (name === "start_session" || name === "session_start") return a.title || "";
  if (name === "SendMessage") return `${childTitle(a.to)}: ${a.summary || a.message || ""}`;
  if (name === "TaskStop") return String(a.task_id || "");
  if (name === "list_sessions") return a.session_id ? childTitle(a.session_id) : "all";
  if (name === "stop_session") return childTitle(a.session_id);
  if (name === "session_send") return `${childTitle(a.id)}: ${a.text || ""}`;
  if (name === "session_status") return a.id ? childTitle(a.id) : "all";
  if (name === "session_stop") return childTitle(a.id);
  if (name === "Agent" || name === "subagent") return [a.subagent_type && a.subagent_type !== "general-purpose" ? a.subagent_type : "", a.description || a.title || a.task || (Array.isArray(a.tasks) ? `${a.tasks.length} parallel tasks` : "")].filter(Boolean).join(": ");
  if (a.path) return a.path;
  const s = JSON.stringify(a);
  return s === "{}" ? "" : s.length > 160 ? s.slice(0, 160) + "…" : s;
}
export function bashOutput(text?: string | null) {
  return String(text || "").replace(/\n*Command exited with code -?\d+\s*$/, "");
}
function outputSummary(t: ToolView) {
  if (t.isError || t.text == null) return "";
  if (readImagePath(t)) return "image";
  if (t.name === "html_render") return "";
  if (t.name === "ask_user") {
    if (t.details?.cancelled) return "cancelled";
    const n = Number(t.details?.count ?? 0);
    return n === 1 ? "1 answer" : n > 1 ? `${n} answers` : "";
  }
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
  const imgPath = readImagePath(t);
  const out = t.name === "bash" ? bashOutput(t.text ?? t.partial) : t.text ?? t.partial;
  const hasOut = !!out;
  // With a description as the title, the command itself shows when the row is opened.
  const cmd = t.name === "bash" && t.args?.description && t.args?.command ? String(t.args.command) : "";
  const hasBody = !!(diff || hasOut || cmd || imgPath);
  const tone = toolTone(t.state);
  const meta: React.ReactNode[] = [];
  if (t.state === "waiting") meta.push(<StatusPill key="w" tone="warn" icon="dot">Needs approval</StatusPill>);
  else if (t.state === "running") meta.push(<StatusPill key="r" tone="running">Running</StatusPill>);
  else {
    if (diff && !t.isError) {
      if (diff.add) meta.push(<span key="a" className="badge add">+{diff.add}</span>);
      if (diff.del) meta.push(<span key="d" className="badge del">−{diff.del}</span>);
    }
    if (exit) meta.push(<StatusPill key="x" tone="err" icon="glyph" mono>Exit {exit}</StatusPill>);
    else if (t.isError) meta.push(<StatusPill key="e" tone="err" icon="glyph">{DENIED.test(t.text || "") ? "Denied" : "Error"}</StatusPill>);
    const sum = outputSummary(t);
    if (sum) meta.push(<span key="s">{sum}</span>);
    if (t.ms) meta.push(<span key="m">{fmtDuration(t.ms)}</span>);
  }
  const isEdit = t.name === "edit" || t.name === "write";
  return (
    <div className={cx("tool", t.state, isEdit && "is-edit", open && "open")}>
      <span className="tool-node">
        <StatusGlyph tone={tone} pulse={tone === "warn"} />
      </span>
      <button className="tool-head" disabled={!hasBody} onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        <span className="tool-name">{label}</span>
        <span className={cx("tool-arg", cmd && "prose")} title={cmd || summary}>
          {summary}
        </span>
        <span className="tool-meta">
          {meta}
          {hasBody && <Icon name="chev" className="chev" />}
        </span>
      </button>
      {(t.name === "start_session" || t.name === "session_start") && t.details?.id && !t.isError ? <ChildLink id={t.details.id} file={t.details.sessionFile} /> : !open && <Peek t={t} />}
      <div className="tool-body">
        <div>
          {open && cmd && (
            <div className={cx("cmd-surface", t.isError && "err")}>
              <div className="cmd-surf-head">
                <span className="cmd-surf-prompt" aria-hidden="true">$</span>
                <code className="cmd-surf-cmd">{cmd}</code>
                <span className="cmd-surf-meta">
                  {exit != null ? (
                    <span className={cx("cmd-surf-exit", exit !== 0 && "err")}>exit {exit}</span>
                  ) : t.state === "running" ? (
                    <span className="cmd-surf-exit">running…</span>
                  ) : null}
                  <CopyButton text={cmd} label={false} className="icon-btn xs cmd-surf-copy" title="Copy command" />
                </span>
              </div>
              {hasOut && (
                <div className="cmd-surf-body">
                  <pre className="cmd-surf-out">{out}</pre>
                  <CopyButton text={out || ""} label={false} className="icon-btn xs cmd-surf-copy cmd-surf-out-copy" title="Copy output" />
                </div>
              )}
            </div>
          )}
          {open && diff && (
            <div className="tool-out">
              <DiffView lines={diff.lines} numbers={diff.lines.some((l) => l.n != null)} />
            </div>
          )}
          {open && imgPath && <ReadImagePreview path={imgPath} />}
          {open && t.name === "ask_user" && t.details?.answersJson && (() => {
            try {
              const qa = JSON.parse(String(t.details.answersJson)) as { question: string; answer: string }[];
              if (Array.isArray(qa) && qa.length) {
                return (
                  <div className="qa-summary">
                    {qa.map((item, i) => (
                      <div className="qa-row" key={i}>
                        <div className="qa-q">{item.question}</div>
                        <div className="qa-a">{item.answer || <span className="muted">(no answer)</span>}</div>
                      </div>
                    ))}
                  </div>
                );
              }
            } catch {
              /* fall through to plain output */
            }
            return null;
          })()}
          {open && hasOut && !cmd && !(diff && !t.isError) && !imgPath && !(t.name === "ask_user" && t.details?.answersJson) && (
            <div className={cx("tool-out", t.isError && "err")}>
              <div className="lbl">
                <span>{t.state === "running" ? "live output" : "output"}</span>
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

const EXPLORE_TOOLS = new Set(["read", "grep", "find", "ls"]);

/** Split a turn's tools into runs, so consecutive shell commands or read-only explorations collapse into one line. */
export function toolRuns(tools: ToolView[]): ToolView[][] {
  const runs: ToolView[][] = [];
  for (const t of tools) {
    const last = runs[runs.length - 1];
    if (last && t.name === "bash" && last[0].name === "bash") {
      last.push(t);
    } else if (
      last &&
      EXPLORE_TOOLS.has(t.name) &&
      EXPLORE_TOOLS.has(last[0].name) &&
      t.state !== "waiting" &&
      !t.isError &&
      !last.some((x) => x.state === "waiting" || x.isError)
    ) {
      last.push(t);
    } else {
      runs.push([t]);
    }
  }
  return runs;
}

export const isExploreRun = (run: ToolView[]) =>
  run.length > 1 && run.every((t) => EXPLORE_TOOLS.has(t.name) && t.state !== "waiting" && !t.isError);

/** "Explored 4 files · 2 searches": consecutive read-only steps collapsed into one calm pill. */
export const ExploreGroup = memo(function ExploreGroup({ tools }: { tools: ToolView[] }) {
  const [open, setOpen] = useState(false);
  const running = tools.some((t) => t.state === "running");
  const ms = tools.reduce((n, t) => n + (t.ms || 0), 0);
  const files = tools.filter((t) => t.name === "read").length;
  const searches = tools.filter((t) => t.name === "grep" || t.name === "find").length;
  const lists = tools.filter((t) => t.name === "ls").length;
  const parts: string[] = [];
  if (files) parts.push(`${files} file${files > 1 ? "s" : ""}`);
  if (searches) parts.push(`${searches} search${searches > 1 ? "es" : ""}`);
  if (lists) parts.push(`${lists} folder${lists > 1 ? "s" : ""}`);
  const summary = `${running ? "Exploring" : "Explored"} ${parts.join(" · ") || `${tools.length} steps`}`;
  const tone: StatusTone = running ? "running" : "ok";
  return (
    <div className={cx("tool explore-group", running ? "running" : "ok", open && "open")}>
      <span className="tool-node">
        <StatusGlyph tone={tone} />
      </span>
      <button className="tool-head explore-pill" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        <span className="tool-name">{summary}</span>
        <span className="tool-meta">
          {!running && ms > 0 && <span>{fmtDuration(ms)}</span>}
          <Icon name="chev" className="chev" />
        </span>
      </button>
      {open && (
        <div className="cmd-group-body">
          {tools.map((t) => (
            <ToolRow key={t.id} t={t} />
          ))}
        </div>
      )}
    </div>
  );
});

/** "Ran N commands": consecutive bash calls as one row that expands to each command. */
export const CommandGroup = memo(function CommandGroup({ tools }: { tools: ToolView[] }) {
  const [open, setOpen] = useState(false);
  const running = tools.some((t) => t.state === "running");
  const failed = tools.filter((t) => t.state === "fail" || t.state === "denied" || (bashExit(t.text) ?? 0) !== 0).length;
  const ms = tools.reduce((n, t) => n + (t.ms || 0), 0);
  const n = tools.length;
  const last = toolSummary("bash", tools[n - 1].args);
  const tone: StatusTone = running ? "running" : failed ? "err" : "ok";
  return (
    <div className={cx("tool cmd-group", running ? "running" : failed ? "fail" : "ok", open && "open")}>
      <span className="tool-node">
        <StatusGlyph tone={tone} />
      </span>
      <button className="tool-head" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        <span className="tool-name">
          {running ? "Running" : "Ran"} {n} command{n > 1 ? "s" : ""}
        </span>
        <span className="tool-arg" title={last}>
          {!open && last}
        </span>
        <span className="tool-meta">
          {failed > 0 && <StatusPill tone="err" icon="glyph">{failed} failed</StatusPill>}
          {!running && ms > 0 && <span>{fmtDuration(ms)}</span>}
          <Icon name="chev" className="chev" />
        </span>
      </button>
      {open && (
        <div className="cmd-group-body">
          {tools.map((t) => (
            <ToolRow key={t.id} t={t} />
          ))}
        </div>
      )}
    </div>
  );
});

/** Under a "New session" row: the child session's live status and a way to open it. Subagents have no such link; they live in this transcript. */
function ChildLink({ id, file }: { id: string; file?: string }) {
  const { children, status } = useApp();
  const c = children.find((x) => x.id === id);
  const st = status[id];
  const label = !c ? "Stopped" : st?.approvals ? "Needs approval" : st?.busy ? "Working" : "Idle";
  const tone: StatusTone = !c ? "paused" : st?.approvals ? "warn" : st?.busy ? "running" : "ok";
  const target = c?.sessionFile ?? file;
  return (
    <div className="tool-peek child-link">
      <span className="elbow">⎿</span>
      <StatusPill tone={tone} icon="dot">{label}</StatusPill>
      <span className="faint">Child session · in the sidebar</span>
      {(c || target) && (
        <button className="link" onClick={() => (c ? app.activate(c.id) : openSession(target!))}>
          Open
        </button>
      )}
    </div>
  );
}

