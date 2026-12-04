import { useEffect, useMemo, useRef, useState } from "react";
import { Icon } from "../icons";
import { highlight } from "../markdown";
import { diffFor } from "../diff";
import type { ApprovalReq } from "../types";
import { cx } from "../util";
import { DiffView, TOOL_LABEL } from "./Tools";
import { composer } from "./composerApi";
import { layers } from "./common";

type Action = "once" | "session" | "project" | "deny";

export function ApprovalCard({ req, top, onDecide }: { req: ApprovalReq; top: boolean; onDecide: (a: Action, feedback?: string) => void }) {
  const [sel, setSel] = useState(0);
  const a = req.input || {};
  const label = TOOL_LABEL[req.toolName] || req.toolName;
  const diff = useMemo(() => diffFor(req.toolName, a), [req.toolName, a]);
  // start_session offers are the desktop app's card: start it in a new session, or have the agent do it here.
  const offer = req.toolName === "start_session";
  const opts = useMemo(() => {
    if (offer) return [["once", "New session"], ["deny", "Do it here"]] as [Action, string][];
    const o: [Action, string][] = [["once", "Yes"]];
    if (req.rule) {
      o.push(["session", req.rule.key === "tool:edits" ? "Yes, and auto-accept edits for this session" : `Yes, and don't ask again for ${req.rule.label} this session`]);
      if (req.rule.key !== "tool:edits") o.push(["project", `Yes, and always allow ${req.rule.label} in this project`]);
    }
    o.push(["deny", "No, and tell Tandem what to do differently"]);
    return o;
  }, [req.rule, offer]);

  const decide = useRef(onDecide);
  decide.current = (action, fb) => {
    onDecide(action, fb);
    if (action === "deny" && !fb) setTimeout(() => composer.focus(), 0);
  };
  const state = useRef({ sel, opts });
  state.current = { sel, opts };

  useEffect(() => {
    if (!top) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || layers.modals || layers.popovers) return;
      const inComposer = composer.isFocused();
      const other = document.activeElement && /INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName) && !inComposer;
      if (other) return;
      // Never hijack digits or Enter while typing in the composer (even if empty, e.g. starting with "1. Don't...").
      if (inComposer) {
        if (e.key === "Escape" && !composer.get()) {
          e.preventDefault();
          e.stopPropagation();
          return decide.current("deny");
        }
        return;
      }
      const { sel, opts } = state.current;
      const n = Number(e.key);
      if (n >= 1 && n <= opts.length) {
        e.preventDefault();
        return decide.current(opts[n - 1][0]);
      }
      if (e.key === "ArrowDown") {
        e.preventDefault();
        return setSel((s) => (s + 1) % opts.length);
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        return setSel((s) => (s - 1 + opts.length) % opts.length);
      }
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        return decide.current(opts[sel][0]);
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

  const ic = req.toolName === "bash" ? "terminal" : ["read", "ls", "grep", "find"].includes(req.toolName) ? "eye" : "edit";
  return (
    <div className={cx("perm", top && "top")} role="group" aria-label={`Permission request: ${label}`}>
      <div className="perm-head">
        <span className="ic">
          <Icon name={ic} />
        </span>
        <div>
          <div className="t">{req.agent ? `Agent "${req.agent}": ${label}` : label}</div>
          <div className="s">{req.reason}</div>
        </div>
      </div>
      {req.warning && (
        <div className="perm-warn">
          <Icon name="alert" />
          <span>Careful: {req.warning}</span>
        </div>
      )}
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
          <div className="lbl">{a.path || ""}</div>
          <DiffView lines={diff.lines} numbers={diff.lines.some((l) => l.n != null)} />
        </div>
      ) : (
        <div className="perm-preview">
          <pre>{JSON.stringify(a, null, 2)}</pre>
        </div>
      )}
      <div className="perm-q">{offer ? "Start this in a new session?" : "Do you want to proceed?"}</div>
      <div className="perm-opts">
        {opts.map(([k, txt], i) => (
          <button key={k} className={cx("perm-opt", i === 0 && "yes", i === sel && "sel")} onMouseEnter={() => setSel(i)} onClick={() => decide.current(k)}>
            <span className="n">{i + 1}</span>
            {txt}
            {i === 0 ? <span className="hint">Enter</span> : k === "deny" ? <span className="hint">Esc</span> : null}
          </button>
        ))}
      </div>
      <div className="perm-fb">Or type in the message box to decline with instructions.</div>
    </div>
  );
}
