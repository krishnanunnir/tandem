import { useEffect, useMemo, useRef, useState } from "react";
import { Icon } from "../icons";
import { highlight } from "../markdown";
import { diffFor } from "../diff";
import type { ApprovalReq } from "../types";
import { cx } from "../util";
import { DiffView, TOOL_LABEL } from "./Tools";
import { composer } from "./composerApi";
import { layers, Popover } from "./common";

type Action = "once" | "session" | "project" | "deny";

export function ApprovalCard({ req, top, onDecide }: { req: ApprovalReq; top: boolean; onDecide: (a: Action, feedback?: string) => void }) {
  const [moreAnchor, setMoreAnchor] = useState<HTMLElement | null>(null);
  const a = req.input || {};
  const label = TOOL_LABEL[req.toolName] || req.toolName;
  const diff = useMemo(() => diffFor(req.toolName, a), [req.toolName, a]);
  const offer = req.toolName === "start_session";
  const danger = !!req.warning;

  const rememberOpts = useMemo(() => {
    if (offer || !req.rule || danger) return [] as [Action, string][];
    const o: [Action, string][] = [
      ["session", req.rule.key === "tool:edits" ? "Auto-accept edits for this session" : `Allow ${req.rule.label} for this session`],
    ];
    if (req.rule.key !== "tool:edits") {
      o.push(["project", `Always allow ${req.rule.label} in this project`]);
    }
    return o;
  }, [req.rule, offer, danger]);

  // Flat list preserves 1..N digit shortcuts for power users.
  const keyOpts = useMemo<[Action, string][]>(() => {
    const o: [Action, string][] = [["once", "Allow"]];
    for (const r of rememberOpts) o.push(r);
    o.push(["deny", "Decline"]);
    return o;
  }, [rememberOpts]);

  const decide = useRef(onDecide);
  decide.current = (action, fb) => {
    setMoreAnchor(null);
    onDecide(action, fb);
    if (action === "deny" && !fb) setTimeout(() => composer.focus(), 0);
  };
  const keyOptsRef = useRef(keyOpts);
  keyOptsRef.current = keyOpts;

  useEffect(() => {
    if (!top) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || layers.modals || layers.popovers) return;
      const inComposer = composer.isFocused();
      const other = document.activeElement && /INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName) && !inComposer;
      if (other) return;
      if (inComposer) {
        if (e.key === "Escape" && !composer.get()) {
          e.preventDefault();
          e.stopPropagation();
          return decide.current("deny");
        }
        return;
      }
      const opts = keyOptsRef.current;
      const n = Number(e.key);
      if (n >= 1 && n <= opts.length) {
        e.preventDefault();
        return decide.current(opts[n - 1][0]);
      }
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        return decide.current("once");
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        return decide.current("deny");
      }
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [top]);

  const ic = danger ? "alert" : req.toolName === "bash" ? "terminal" : ["read", "ls", "grep", "find"].includes(req.toolName) ? "eye" : "edit";
  const primaryLabel = offer
    ? "New session"
    : danger
      ? "Run once"
      : req.toolName === "bash"
        ? "Run command"
        : diff
          ? "Allow edit"
          : "Allow";
  const heading = req.agent
    ? `Agent "${req.agent}": ${label}`
    : diff && a.path
      ? `${label} `
      : label;

  return (
    <div className={cx("perm", top && "top", danger && "danger")} role="group" aria-label={`Permission request: ${label}`}>
      <div className="perm-head">
        <span className="ic">
          <Icon name={ic} />
        </span>
        <div className="perm-title-col">
          <div className="t">
            {heading}
            {!req.agent && diff && a.path && <span className="mono perm-path">{String(a.path)}</span>}
          </div>
          <div className="s">
            {danger ? `Careful: ${req.warning}` : req.reason}
            {!danger && diff && (diff.add > 0 || diff.del > 0) && (
              <span className="perm-delta mono">
                {" · "}
                {diff.add > 0 && <span className="add">+{diff.add}</span>}
                {diff.add > 0 && diff.del > 0 && " "}
                {diff.del > 0 && <span className="del">−{diff.del}</span>}
              </span>
            )}
          </div>
        </div>
        {danger && <span className="perm-tag mono">No saved rule</span>}
      </div>

      {req.toolName === "bash" ? (
        <div className="perm-preview">
          <div className="lbl">$ bash</div>
          <pre dangerouslySetInnerHTML={{ __html: highlight(String(a.command || ""), "bash") }} />
        </div>
      ) : offer ? (
        <div className="perm-preview">
          <div className="lbl">{String(a.title || "New session")}</div>
          <pre>{String(a.prompt || "")}</pre>
        </div>
      ) : diff ? (
        <div className="perm-preview">
          <DiffView lines={diff.lines} numbers={diff.lines.some((l) => l.n != null)} />
        </div>
      ) : (
        <div className="perm-preview">
          <pre>{JSON.stringify(a, null, 2)}</pre>
        </div>
      )}

      <div className="perm-bar">
        <div className="perm-left">
          <button className="perm-btn ghost" onClick={() => decide.current("deny")}>
            {offer ? "Do it here" : "Decline"}
            <span className="k mono">Esc</span>
          </button>
          {!offer && <span className="perm-hint hide-sm">or type feedback below</span>}
        </div>
        <div className="perm-right">
          {rememberOpts.length > 0 && (
            <button
              className={cx("perm-btn sec", !!moreAnchor && "on")}
              aria-haspopup="menu"
              aria-expanded={!!moreAnchor}
              onClick={(e) => setMoreAnchor((cur) => (cur ? null : e.currentTarget))}
            >
              <span>Always allow</span>
              <Icon name="chevdown" className="chev-sm" />
            </button>
          )}
          <button className={cx("perm-btn pri", danger && "danger")} onClick={() => decide.current("once")}>
            <span>{primaryLabel}</span>
            <span className="k mono">↵</span>
          </button>
        </div>
      </div>

      {moreAnchor && rememberOpts.length > 0 && (
        <Popover anchor={moreAnchor} onClose={() => setMoreAnchor(null)} width={310} align="right" className="menu-pop">
          {rememberOpts.map(([k, txt], idx) => (
            <button key={k} className="pop-i" onClick={() => decide.current(k)}>
              <Icon name={k === "project" ? "folder" : "check"} />
              <span className="txt">{txt}</span>
              <span className="sub mono">{idx + 2}</span>
            </button>
          ))}
        </Popover>
      )}
    </div>
  );
}
