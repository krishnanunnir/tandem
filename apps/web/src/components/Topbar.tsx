import { useEffect, useMemo, useRef, useState } from "react";
import { Icon } from "../icons";
import { act, applyState, newSession, onUi, pcall, renameSession } from "../actions";
import { app, toast } from "../store";
import type { ProjectView } from "../store";
import type { State } from "../types";
import { toggleTheme, useTheme } from "../theme";
import { cx, MOD, shortTitle } from "../util";
import { Popover } from "./common";
import { composer } from "./composerApi";

interface BranchInfo {
  name: string;
  current: boolean;
  remote?: boolean;
  upstream?: string;
  updated?: number;
  subject?: string;
}

interface PrInfo {
  number: number;
  title: string;
  branch: string;
  base: string;
  author?: string;
  isDraft?: boolean;
  url?: string;
}

type BranchItem =
  | { kind: "pr"; key: string; pr: PrInfo }
  | { kind: "branch"; key: string; branch: BranchInfo }
  | { kind: "create"; key: string; name: string };

const VALID_NEW_BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;

function BranchPopover({ anchor, currentBranch, onClose }: { anchor: HTMLElement; currentBranch: string; onClose: () => void }) {
  const [data, setData] = useState<{ current: string; dirty: boolean; branches: BranchInfo[] } | null>(null);
  const [prs, setPrs] = useState<PrInfo[] | null>(null);
  const [q, setQ] = useState("");
  const [sel, setSel] = useState(0);
  const [switching, setSwitching] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const listEl = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let off = false;
    pcall<{ repo: boolean; current: string; dirty: boolean; branches: BranchInfo[] }>("git.branches")
      .then((r) => !off && setData(r ? { current: r.current, dirty: r.dirty, branches: r.branches ?? [] } : { current: currentBranch, dirty: false, branches: [] }))
      .catch((e) => !off && (toast(e.message), onClose()));
    pcall<{ prs: PrInfo[] }>("git.prs")
      .then((r) => !off && setPrs(Array.isArray(r?.prs) ? r.prs : []))
      .catch(() => !off && setPrs([]));
    setTimeout(() => input.current?.focus(), 0);
    return () => {
      off = true;
    };
  }, [currentBranch]);

  const current = data?.current || currentBranch;
  const trimmed = q.trim();
  const needle = trimmed.toLowerCase();

  const items = useMemo<BranchItem[]>(() => {
    const out: BranchItem[] = [];
    const prList = (prs ?? []).filter(
      (p) => !needle || `#${p.number} ${p.title} ${p.branch} ${p.author ?? ""}`.toLowerCase().includes(needle),
    );
    for (const pr of prList) out.push({ kind: "pr", key: `pr:${pr.number}`, pr });

    const branches = (data?.branches ?? []).filter((b) => !needle || b.name.toLowerCase().includes(needle) || (b.subject ?? "").toLowerCase().includes(needle));
    for (const b of branches) out.push({ kind: "branch", key: `br:${b.name}`, branch: b });

    const exact = (data?.branches ?? []).some((b) => b.name === trimmed);
    if (trimmed && !exact && VALID_NEW_BRANCH.test(trimmed) && !trimmed.includes("..") && !trimmed.endsWith("/") && !trimmed.endsWith(".lock")) {
      out.push({ kind: "create", key: `new:${trimmed}`, name: trimmed });
    }
    return out;
  }, [prs, data?.branches, needle, trimmed]);

  useEffect(() => {
    setSel((s) => (items.length ? Math.min(s, items.length - 1) : 0));
  }, [items.length]);

  useEffect(() => {
    listEl.current?.querySelector(".sel")?.scrollIntoView({ block: "nearest" });
  }, [sel]);

  const pick = async (item?: BranchItem) => {
    if (!item || switching) return;
    if (item.kind === "branch" && item.branch.current) return onClose();
    setSwitching(item.key);
    try {
      const params =
        item.kind === "pr"
          ? { pr: item.pr.number }
          : item.kind === "create"
            ? { branch: item.name, create: true }
            : { branch: item.branch.name, remote: !!item.branch.remote };
      const res = await pcall<{ branch: string; state?: State }>("git.checkout", params);
      if (res?.state) applyState(res.state);
      const label =
        item.kind === "pr"
          ? `Checked out PR #${item.pr.number} (${res?.branch || item.pr.branch})`
          : item.kind === "create"
            ? `Created branch ${res?.branch || item.name}`
            : `Switched to ${res?.branch || item.branch.name}`;
      toast(label);
      onClose();
    } catch (e: any) {
      toast(e.message || "Couldn't switch branch");
      setSwitching(null);
    }
  };

  let lastGroup = "";
  const groupOf = (it: BranchItem) =>
    it.kind === "pr" ? "Pull requests" : it.kind === "create" ? "New branch" : it.branch.remote ? "Remote branches" : "Branches";

  return (
    <Popover anchor={anchor} onClose={onClose} width={400} align="left" className="pop-branch">
      <div className="pop-search">
        <input
          ref={input}
          placeholder="Filter branches, PRs, or create new…"
          spellCheck={false}
          value={q}
          disabled={!!switching}
          onChange={(e) => (setQ(e.target.value), setSel(0))}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") (e.preventDefault(), setSel((s) => (items.length ? (s + 1) % items.length : 0)));
            if (e.key === "ArrowUp") (e.preventDefault(), setSel((s) => (items.length ? (s - 1 + items.length) % items.length : 0)));
            if (e.key === "Enter") (e.preventDefault(), void pick(items[sel]));
          }}
        />
      </div>
      {data?.dirty && <div className="pop-warn">Working tree has uncommitted changes</div>}
      <div className="pop-list" ref={listEl}>
        {!data && <div className="sb-empty">Loading branches…</div>}
        {data && prs === null && <div className="pop-h">Pull requests <span>Loading…</span></div>}
        {data && !items.length && <div className="sb-empty">{trimmed ? `No branch or PR matches “${trimmed}”` : "No branches found"}</div>}
        {items.map((it, i) => {
          const g = groupOf(it);
          const head = g !== lastGroup ? <div className="pop-h" key={"h:" + g}>{g}</div> : null;
          lastGroup = g;
          const busyRow = switching === it.key;
          if (it.kind === "pr") {
            const cur = it.pr.branch === current;
            return [
              head,
              <button
                key={it.key}
                className={cx("pop-i", i === sel && "sel")}
                disabled={!!switching}
                onMouseEnter={() => setSel(i)}
                onClick={() => void pick(it)}
                title={`#${it.pr.number} ${it.pr.title} (${it.pr.branch} → ${it.pr.base})`}
              >
                {cur ? <Icon name="check" className="ck" /> : <Icon name="branch" className="ck muted-ic" />}
                <span className="pr-num mono">#{it.pr.number}</span>
                <span className="txt">{it.pr.title || it.pr.branch}</span>
                <span className="sub mono">{busyRow ? "Switching…" : it.pr.isDraft ? `draft · ${it.pr.branch}` : it.pr.branch}</span>
              </button>,
            ];
          }
          if (it.kind === "create") {
            return [
              head,
              <button
                key={it.key}
                className={cx("pop-i", i === sel && "sel")}
                disabled={!!switching}
                onMouseEnter={() => setSel(i)}
                onClick={() => void pick(it)}
              >
                <Icon name="plus" className="ck" />
                <span className="txt">Create branch <span className="mono">{it.name}</span></span>
                <span className="sub">{busyRow ? "Creating…" : `from ${current}`}</span>
              </button>,
            ];
          }
          const b = it.branch;
          return [
            head,
            <button
              key={it.key}
              className={cx("pop-i", i === sel && "sel")}
              disabled={!!switching}
              onMouseEnter={() => setSel(i)}
              onClick={() => void pick(it)}
              title={b.subject ? `${b.name} — ${b.subject}` : b.name}
            >
              {b.current ? <Icon name="check" className="ck" /> : <span className="sp" />}
              <span className="txt mono">{b.name}</span>
              <span className="sub">{busyRow ? "Switching…" : b.current ? "current" : b.subject ?? ""}</span>
            </button>,
          ];
        })}
      </div>
    </Popover>
  );
}

function titleOf(v: ProjectView) {
  if (v.state?.name) return v.state.name;
  return shortTitle(v.firstUserText) || "New session";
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
  const [branchAnchor, setBranchAnchor] = useState<HTMLElement | null>(null);
  const [dirtyCount, setDirtyCount] = useState<number>(0);
  const forkBtn = useRef<HTMLButtonElement>(null);
  const branchBtn = useRef<HTMLButtonElement>(null);
  const { theme } = useTheme();
  const title = titleOf(view);

  useEffect(
    () =>
      onUi((c) => {
        if (c.t === "rename") setEditing(true);
        if (c.t === "rewind" && forkBtn.current) setFork(forkBtn.current);
        if (c.t === "branch" && branchBtn.current) setBranchAnchor(branchBtn.current);
      }),
    [],
  );

  useEffect(() => {
    document.title = st?.project ? `${st.project} · Tandem` : "Tandem";
  }, [st?.project]);

  // Lightweight dirty-file count for the topbar Changes trigger.
  useEffect(() => {
    if (!view.id || !st?.branch || st?.scratch) {
      setDirtyCount(0);
      return;
    }
    if (view.busy) return;
    let off = false;
    const t = setTimeout(() => {
      pcall<{ repo?: boolean; files?: unknown[]; staged?: unknown[]; unstaged?: unknown[]; untracked?: unknown[] }>("git.status")
        .then((r) => {
          if (off || !r) return;
          if (Array.isArray(r.files)) {
            setDirtyCount(r.files.length);
          } else {
            const n = (r.staged?.length ?? 0) + (r.unstaged?.length ?? 0) + (r.untracked?.length ?? 0);
            setDirtyCount(n);
          }
        })
        .catch(() => !off && setDirtyCount(0));
    }, 180);
    return () => {
      off = true;
      clearTimeout(t);
    };
  }, [view.id, st?.branch, view.busy, view.sessionsVersion]);

  return (
    <header className="topbar">
      <button className="icon-btn show-collapsed" onClick={onSidebar} title={`Open sidebar (${MOD}B)`} aria-label="Open sidebar">
        <Icon name="panel" />
      </button>
      <button className="icon-btn show-collapsed" onClick={() => newSession()} title={`New session (${MOD}⇧O)`} aria-label="New session">
        <Icon name="edit" />
      </button>
      <div className="title-wrap">
        {editing ? (
          <TitleInput
            initial={st?.name ?? ""}
            placeholder={title}
            onDone={(v) => {
              setEditing(false);
              if (v && v !== (st?.name ?? "")) renameSession(v);
              requestAnimationFrame(() => composer.focus({ soft: true }));
            }}
          />
        ) : (
          <button className="title" title="Click to rename" onClick={() => setEditing(true)}>
            {title.length > 60 ? title.slice(0, 60) + "…" : title}
          </button>
        )}
        {st?.branch && (
          <>
            <span className="top-sep hide-sm" aria-hidden="true">/</span>
            <button
              ref={branchBtn}
              className={cx("chip-branch hide-sm", !!branchAnchor && "on")}
              title={`${st.project} · Switch branch or PR`}
              aria-label={`Branch ${st.branch} · switch branch or PR`}
              aria-expanded={!!branchAnchor}
              onClick={(e) => setBranchAnchor((a) => (a ? null : e.currentTarget))}
            >
              <Icon name="branch" />
              <span className="mono">{st.branch}</span>
              <Icon name="chevdown" className="chip-chev" />
            </button>
          </>
        )}
      </div>
      <div className="top-right">
        <button
          className={cx("top-changes", panelOpen && "on")}
          title={`Work panel (${MOD}J)`}
          aria-label="Toggle work panel"
          aria-pressed={panelOpen}
          onClick={onPanel}
        >
          <Icon name="panelRight" />
          <span className="hide-sm">Changes</span>
          {dirtyCount > 0 && <span className="cnt mono">{dirtyCount > 99 ? "99+" : dirtyCount}</span>}
        </button>
        <button ref={forkBtn} className="icon-btn" title="Rewind & branch from an earlier message" aria-label="Rewind" onClick={(e) => setFork((f) => (f ? null : e.currentTarget))}>
          <Icon name="fork" />
        </button>
        <button className="icon-btn" title={theme === "dark" ? "Light mode" : "Dark mode"} aria-label="Toggle theme" onClick={toggleTheme}>
          <Icon name={theme === "dark" ? "sun" : "moon"} />
        </button>
      </div>
      {fork && <RewindPopover anchor={fork} onClose={() => setFork(null)} />}
      {branchAnchor && st?.branch && <BranchPopover anchor={branchAnchor} currentBranch={st.branch} onClose={() => setBranchAnchor(null)} />}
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
