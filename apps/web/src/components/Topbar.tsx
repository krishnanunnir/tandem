import { useEffect, useRef, useState } from "react";
import { Icon } from "../icons";
import { act, applyState, newSession, onUi, pcall, renameSession } from "../actions";
import { app, toast } from "../store";
import type { ProjectView } from "../store";
import type { State } from "../types";
import { toggleTheme, useTheme } from "../theme";
import { Popover } from "./common";
import { composer } from "./composerApi";

function titleOf(v: ProjectView) {
  if (v.state?.name) return v.state.name;
  const first = v.items.find((i) => i.kind === "user");
  const t = first && first.kind === "user" ? first.text.replace(/\s+/g, " ").trim() : "";
  return t || "New session";
}

function RewindPopover({ anchor, onClose }: { anchor: HTMLElement; onClose: () => void }) {
  const [points, setPoints] = useState<{ entryId: string; text: string }[] | null>(null);
  useEffect(() => {
    pcall<{ entryId: string; text: string }[]>("session.forkPoints")
      .then(setPoints)
      .catch((e) => (toast(e.message), onClose()));
  }, []);
  return (
    <Popover anchor={anchor} onClose={onClose} width={380} align="right">
      <div className="pop-h">Rewind to an earlier message · creates a branch</div>
      <div className="pop-list">
        {!points && <div className="sb-empty">Loading…</div>}
        {points && !points.length && <div className="sb-empty">Nothing to rewind to yet</div>}
        {points
          ?.slice()
          .reverse()
          .map((p) => (
            <button
              key={p.entryId}
              className="pop-i"
              onClick={async () => {
                onClose();
                if (app.active?.getSnapshot().busy) await pcall("abort").catch(() => {});
                const d = await act<{ text: string }>("session.fork", { entryId: p.entryId }, "Branched · edit the message and send");
                if (d) {
                  composer.set(d.text || p.text);
                  composer.focus();
                }
              }}
            >
              <span className="txt">{p.text}</span>
            </button>
          ))}
      </div>
    </Popover>
  );
}

export function Topbar({ view, onSidebar, onPanel, panelOpen }: { view: ProjectView; onSidebar: () => void; onPanel: () => void; panelOpen: boolean }) {
  const st = view.state;
  const [editing, setEditing] = useState(false);
  const [fork, setFork] = useState<HTMLElement | null>(null);
  const forkBtn = useRef<HTMLButtonElement>(null);
  const { theme } = useTheme();
  const title = titleOf(view);

  useEffect(
    () =>
      onUi((c) => {
        if (c.t === "rename") setEditing(true);
        if (c.t === "rewind" && forkBtn.current) setFork(forkBtn.current);
      }),
    [],
  );

  useEffect(() => {
    document.title = st?.project ? `${st.project} · Tandem` : "Tandem";
  }, [st?.project]);

  return (
    <header className="topbar">
      <button className="icon-btn show-collapsed" onClick={onSidebar} title="Open sidebar (⌘B)" aria-label="Open sidebar">
        <Icon name="panel" />
      </button>
      <button className="icon-btn show-collapsed" onClick={() => newSession()} title="New session" aria-label="New session">
        <Icon name="edit" />
      </button>
      <div className="title-wrap">
        {editing ? (
          <TitleInput
            initial={st?.name ?? (title === "New session" ? "" : title)}
            onDone={(v) => {
              setEditing(false);
              if (v && v !== st?.name) renameSession(v);
            }}
          />
        ) : (
          <button className="title" title="Click to rename" onClick={() => setEditing(true)}>
            {title.length > 90 ? title.slice(0, 90) + "…" : title}
          </button>
        )}
      </div>
      <div className="top-right">
        {st && (
          <span className="chip hide-sm" title={st.cwd}>
            <Icon name="folder" />
            <span>{st.project}</span>
            {st.branch && (
              <>
                <span className="sep" />
                <Icon name="branch" />
                <span className="mono">{st.branch}</span>
              </>
            )}
          </span>
        )}
        <button ref={forkBtn} className="icon-btn" title="Rewind & branch from an earlier message" aria-label="Rewind" onClick={(e) => setFork(e.currentTarget)}>
          <Icon name="fork" />
        </button>
        <button className="icon-btn" title={theme === "dark" ? "Light mode" : "Dark mode"} aria-label="Toggle theme" onClick={toggleTheme}>
          <Icon name={theme === "dark" ? "sun" : "moon"} />
        </button>
        <button className={"icon-btn" + (panelOpen ? " on" : "")} title="Work panel (⌘J)" aria-label="Toggle work panel" aria-pressed={panelOpen} onClick={onPanel}>
          <Icon name="panelRight" />
        </button>
      </div>
      {fork && <RewindPopover anchor={fork} onClose={() => setFork(null)} />}
    </header>
  );
}

export function TitleInput({ initial, onDone, className = "title-input", placeholder = "Name this session" }: { initial: string; onDone: (v: string) => void; className?: string; placeholder?: string }) {
  const [v, setV] = useState(initial);
  const done = useRef(false);
  const finish = (save: boolean) => {
    if (done.current) return;
    done.current = true;
    onDone(save ? v.trim() : "");
  };
  return (
    <input
      className={className}
      maxLength={120}
      autoFocus
      value={v}
      placeholder={placeholder}
      onFocus={(e) => e.currentTarget.select()}
      onChange={(e) => setV(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === "Enter") finish(true);
        if (e.key === "Escape") (e.stopPropagation(), finish(false));
      }}
      onBlur={() => finish(true)}
    />
  );
}

export function Banners({ view }: { view: ProjectView }) {
  const st = view.state;
  if (!st) return null;
  const interrupted = !!st.interrupted && !view.busy;
  // A side session is the user's own, just in a host of its own: no "Child of" strip.
  const child = st.child?.side ? undefined : st.child;
  const parentName = child ? (app.project(child.parentId).getSnapshot().state?.name || "parent session").replace(/^\s*↳\s*/, "") : "";
  // Bypass mode has no banner: the composer's mode pill already shows it in red.
  return (
    <div className="banner-wrap">
      {child && (
        // Standing states, not alerts: one slim line instead of a card each.
        <div className="strip">
          {child && (
            <span className="strip-i" title={`A child session started by “${parentName}”.${child.reportBack ? " Its replies go back to that session’s agent." : ""} You can also talk to it here.`}>
              <Icon name="orchestrate" />
              <span className="strip-t">
                Child of <b>{parentName}</b>
              </span>
              <button className="link" onClick={() => app.activate(child.parentId)}>
                Back
              </button>
              <button className="link" onClick={() => act("children.stop", { id: view.id }, "Child session stopped")}>
                Stop
              </button>
            </span>
          )}
        </div>
      )}
      {interrupted && (
        <div className="banner info">
          <Icon name="pause" />
          <span className="grow">
            <b>This session was interrupted.</b> Tandem stopped before the work finished{typeof st.interrupted === "object" && st.interrupted?.reason ? ` (${st.interrupted.reason})` : ""}.
          </span>
          <button
            className="btn-sm primary"
            onClick={async () => {
              const r = await act<{ status: string }>("session.resume", {}, "Resuming");
              if (r) app.active?.markSending();
            }}
          >
            Resume
          </button>
        </div>
      )}
      {st.trust?.needed && !st.trust.trusted && (
        <div className="banner">
          <Icon name="lock" />
          <span className="grow">
            This project ships pi resources (
            {(st.trust.resources || []).map((r, i) => (
              <span key={r}>
                {i > 0 && ", "}
                <code>{r}</code>
              </span>
            ))}
            ). They were <b>not loaded</b>. Only trust projects you know.
          </span>
          <button
            className="btn-sm"
            onClick={async () => {
              const d = await act<State>("trust.set", { trusted: true }, "Project trusted, resources loaded");
              if (d) applyState(d);
            }}
          >
            Trust &amp; load
          </button>
        </div>
      )}
      {st.modelError && (
        <div className="banner">
          <Icon name="alert" />
          <span className="grow">{st.modelError}</span>
        </div>
      )}
    </div>
  );
}
