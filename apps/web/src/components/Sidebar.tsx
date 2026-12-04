import { memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Icon } from "../icons";
import { act, newSession, openSession, openSettings, projectAct, renameSession, ui } from "../actions";
import { app, toast, useApp, useProjectMeta } from "../store";
import type { ProjectView } from "../store";
import type { Project, SessionInfo } from "../types";
import { call, desktop } from "../transport";
import { cx, MOD, shortAgo, shortTitle, storage } from "../util";
import { askText, Popover } from "./common";
import { composer } from "./composerApi";
import { TitleInput } from "./Topbar";
import { StatusGlyph } from "./Status";

export async function openFolder() {
  let path: string | null = null;
  if (desktop?.pickFolder) path = await desktop.pickFolder().catch(() => null);
  else path = await askText("Open a project folder (absolute path on the machine running Tandem)", "", 1024);
  if (!path?.trim()) return;
  try {
    const rec = await call<Project>("projects.open", { path: path.trim() });
    await app.refreshProjects();
    if (rec?.id) app.activate(rec.id);
  } catch (e: any) {
    toast(e.message);
  }
}

type ProjSessions = { list: SessionInfo[]; archived: SessionInfo[] };
const cache = new Map<string, ProjSessions>();
const PAGE = 80;

async function fetchProjectSessions(pid: string, query?: string): Promise<ProjSessions> {
  const [page, arch] = await Promise.all([
    call<{ sessions: SessionInfo[]; more: boolean }>("sessions.list", { projectId: pid, query: query || undefined, limit: PAGE }),
    query
      ? Promise.resolve<SessionInfo[]>([])
      : call<SessionInfo[]>("sessions.list", { projectId: pid, archived: true }).catch(() => []),
  ]);
  const list = Array.isArray(page?.sessions) ? page.sessions : [];
  const archived = Array.isArray(arch) ? arch : [];
  return { list, archived };
}

const TONES = ["indigo", "rose", "emerald", "amber", "teal", "violet", "coral", "sky"] as const;
type Tone = (typeof TONES)[number];

/** Deterministic 2-letter folder monogram ("Harness" -> "HS", "my-project" -> "MP", "nova" -> "NA"). */
function folderCode(name: string): string {
  const clean = name.trim();
  if (!clean) return "PR";
  const words = clean.split(/[\s._-]+/).filter(Boolean);
  if (words.length >= 2) return (words[0][0] + words[1][0]).toUpperCase();
  if (clean.length === 1) return clean.toUpperCase();
  return (clean[0] + clean[clean.length - 1]).toUpperCase();
}

function hashKey(key: string): number {
  let h = 0;
  for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0;
  return h;
}

function folderTone(key: string): Tone {
  return TONES[hashKey(key) % TONES.length];
}

/** Assign collision-free tones across open projects so distinct repos never share a color (up to 8). */
function assignProjectTones(projects: Project[]): Map<string, Tone | "scratch"> {
  const map = new Map<string, Tone | "scratch">();
  const used = new Set<Tone>();
  const sorted = [...projects].sort((a, b) => a.id.localeCompare(b.id));
  for (const p of sorted) {
    if (p.scratch) {
      map.set(p.id, "scratch");
      continue;
    }
    const start = hashKey(p.id || p.name) % TONES.length;
    let chosen: Tone = TONES[start];
    for (let step = 0; step < TONES.length; step++) {
      const candidate = TONES[(start + step) % TONES.length];
      if (!used.has(candidate)) {
        chosen = candidate;
        used.add(candidate);
        break;
      }
    }
    map.set(p.id, chosen);
  }
  return map;
}

function fmtRelTime(ts?: number): string {
  if (!ts) return "";
  if (Date.now() - ts < 60_000) return "now";
  return shortAgo(ts);
}

/** Live ticking seconds label ("Working 14s") for an active session. */
function WorkingTimer({ since }: { since: number }) {
  const [secs, setSecs] = useState(() => Math.max(0, Math.floor((Date.now() - since) / 1000)));
  useEffect(() => {
    const id = setInterval(() => setSecs(Math.max(0, Math.floor((Date.now() - since) / 1000))), 1000);
    return () => clearInterval(id);
  }, [since]);
  return (
    <span className="live-run">
      <svg className="dash-ring" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeDasharray="4 3.5" aria-hidden="true">
        <circle cx="12" cy="12" r="9" />
      </svg>
      <span className="mono">{secs > 0 ? `Working ${secs}s` : "Working"}</span>
    </span>
  );
}

interface UnifiedRow {
  pid: string;
  project: Project;
  s: SessionInfo;
  liveName?: string;
  active: boolean;
  busy: boolean;
  approvals: number;
  interrupted: boolean;
  childId?: string;
  settled: boolean;
}

const ThreadCard = memo(function ThreadCard({
  row,
  tone,
  workingSince,
  showPin = true,
  onOpen,
  onFlag,
}: {
  row: UnifiedRow;
  tone: Tone | "scratch";
  workingSince?: number;
  showPin?: boolean;
  onOpen: (pid: string, path: string) => void;
  onFlag: (pid: string, path: string, f: { pinned?: boolean; archived?: boolean }) => void;
}) {
  const [menu, setMenu] = useState<HTMLElement | null>(null);
  const [editing, setEditing] = useState(false);
  const { pid, project, s, liveName, active, busy, approvals, interrupted, childId, settled } = row;
  const shownTitle = (liveName || s.title || "New session").replace(/^\s*↳\s*/, "");
  const code = folderCode(project.name);
  const label = project.scratch ? "No folder" : project.name;
  const badge = (
    <span className="p-chip">
      <span className="p-tag">{project.scratch ? <Icon name="spark" className="p-tag-ic" /> : code}</span>
      <span className="p-name">{label}</span>
    </span>
  );

  return (
    <div
      className={cx("sb-row", "t-wrap", `pt-${tone}`, active && "active")}
      onContextMenu={(e) => {
        const more = e.currentTarget.querySelector<HTMLElement>(".row-more");
        if (!more) return;
        e.preventDefault();
        setMenu(more);
      }}
    >
      {editing ? (
        <div className="t-edit-wrap">
          <div className="t-meta">{badge}</div>
          <TitleInput
            className="sb-rename"
            initial={liveName || s.name || ""}
            placeholder={shownTitle}
            onDone={(v) => {
              setEditing(false);
              if (v && v !== (liveName || s.name || "")) renameSession(v, active ? undefined : s.path, pid);
              requestAnimationFrame(() => composer.focus({ soft: true }));
            }}
          />
        </div>
      ) : (
        <button
          className={cx("sb-session", "t-card", active && "active")}
          onClick={(e) => {
            if (e.detail <= 1) onOpen(pid, s.path);
          }}
          onDoubleClick={() => setEditing(true)}
          title={`${label} · ${shownTitle}\nDouble-click to rename`}
        >
          <div className="t-meta">
            {badge}
            {showPin && s.pinned && <Icon name="pin" className="t-pin" />}
            <span className="t-right">
              {approvals > 0 ? (
                <span className="ap-pill">Approval{approvals > 1 ? ` · ${approvals}` : ""}</span>
              ) : busy ? (
                <WorkingTimer since={workingSince ?? Date.now()} />
              ) : interrupted ? (
                <StatusGlyph tone="paused" size="sm" title="Interrupted" />
              ) : (
                <span className="t-time mono">{fmtRelTime(s.modified || s.created)}</span>
              )}
            </span>
          </div>
          <div className="t-title st">{shownTitle}</div>
          {s.snippet && <span className="snip">{s.snippet}</span>}
        </button>
      )}
      {!editing && (
        <div className="t-acts">
          {!busy && (
            <button
              className="t-act"
              title={settled ? "Reopen thread" : "Settle thread"}
              aria-label={settled ? "Reopen thread" : "Settle thread"}
              onClick={(e) => {
                e.stopPropagation();
                onFlag(pid, s.path, { archived: !settled });
              }}
            >
              <Icon name={settled ? "undo" : "check"} />
            </button>
          )}
          <button className="t-act row-more" aria-label="Session actions" onClick={(e) => (e.stopPropagation(), setMenu(e.currentTarget))}>
            <Icon name="more" />
          </button>
        </div>
      )}
      {menu && (
        <Popover anchor={menu} onClose={() => setMenu(null)} width={196} align="right" className="menu-pop">
          <button
            className="pop-i"
            onClick={() => {
              setMenu(null);
              setEditing(true);
            }}
          >
            <Icon name="edit" />
            <span>Rename</span>
          </button>
          <button
            className="pop-i"
            onClick={() => {
              setMenu(null);
              onFlag(pid, s.path, { pinned: !s.pinned });
            }}
          >
            <Icon name="pin" />
            <span>{s.pinned ? "Unpin" : "Pin"}</span>
          </button>
          <button
            className="pop-i"
            onClick={() => {
              setMenu(null);
              onFlag(pid, s.path, { archived: !settled });
            }}
          >
            <Icon name={settled ? "undo" : "check"} />
            <span>{settled ? "Reopen" : "Settle"}</span>
          </button>
          {childId && (
            <>
              <div className="pop-sep" />
              <button
                className="pop-i danger"
                onClick={() => {
                  setMenu(null);
                  act("children.stop", { id: childId }, "Session stopped");
                }}
              >
                <Icon name="stop" />
                <span>Stop session</span>
              </button>
            </>
          )}
        </Popover>
      )}
    </div>
  );
});

/** Subscribes to one project's session list and pushes updates up to the unified feed. */
function ProjectDataLoader({
  pid,
  query,
  activeViewVersion,
  onData,
}: {
  pid: string;
  query: string;
  activeViewVersion: number;
  onData: (pid: string, data: ProjSessions) => void;
}) {
  const ps = app.project(pid);
  const projVersion = useSyncExternalStore(ps.subscribe, () => ps.getSnapshot().sessionsVersion);
  const fetched = useRef(false);

  useEffect(() => {
    let cancelled = false;
    const q = query.trim();
    const t = setTimeout(
      async () => {
        try {
          const data = await fetchProjectSessions(pid, q);
          if (cancelled) return;
          if (!q) cache.set(pid, data);
          onData(pid, data);
        } catch {
          if (!cancelled && !cache.has(pid)) onData(pid, { list: [], archived: [] });
        }
      },
      q ? 180 : fetched.current ? 120 : 0,
    );
    fetched.current = true;
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [pid, query, projVersion, activeViewVersion, onData]);

  return null;
}

const SB_DEFAULT = 276;
const sbClamp = (w: number) => Math.round(Math.min(480, Math.max(220, w)));

export function Sidebar({ view, onCollapse }: { view: ProjectView; onCollapse: () => void }) {
  const [width, setWidth] = useState(() => sbClamp(storage.get("sidebarWidth", SB_DEFAULT)));
  const aside = useRef<HTMLElement>(null);
  const drag = useRef<{ x: number; w: number; cur: number } | null>(null);
  const onDown = (e: React.PointerEvent) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { x: e.clientX, w: width, cur: width };
    document.body.classList.add("resizing");
  };
  const onMove = (e: React.PointerEvent) => {
    if (!drag.current) return;
    drag.current.cur = sbClamp(drag.current.w + e.clientX - drag.current.x);
    aside.current?.style.setProperty("--sidebar-w", drag.current.cur + "px");
  };
  const onUp = () => {
    if (!drag.current) return;
    const w = drag.current.cur;
    drag.current = null;
    document.body.classList.remove("resizing");
    setWidth(w);
    storage.set("sidebarWidth", w);
  };

  const { projects, activeId, status, children } = useApp();
  const projectActive = app.projectOf(activeId);
  const ownActive = useProjectMeta(projectActive);
  const [query, setQuery] = useState("");
  const [projectFilter, setProjectFilter] = useState<string | null>(null);
  const [workingOpen, setWorkingOpen] = useState(true);
  const [settledOpen, setSettledOpen] = useState(false);
  const [pending, setPending] = useState<{ pid: string; path: string } | null>(null);

  const cur = view.state?.sessionFile;
  const opening = !!pending && !(projectActive === pending.pid && cur === pending.path);
  useEffect(() => {
    if (pending && projectActive === pending.pid && cur === pending.path) setPending(null);
  }, [pending, projectActive, cur]);
  const activePath = opening ? pending!.path : cur;

  // Store loaded session data per project.
  const [byProj, setByProj] = useState<Record<string, ProjSessions>>(() => {
    const init: Record<string, ProjSessions> = {};
    for (const [k, v] of cache) init[k] = v;
    return init;
  });

  const onProjData = useCallback((pid: string, data: ProjSessions) => {
    setByProj((prev) => ({ ...prev, [pid]: data }));
  }, []);

  // Track start timestamps for busy sessions so "Working 26s" ticks smoothly.
  const workingSinceRef = useRef<Map<string, number>>(new Map());

  const onOpen = useCallback((pid: string, path: string) => {
    const curPid = app.projectOf(app.v.activeId);
    const curFile = app.active?.getSnapshot().state?.sessionFile;
    if (curPid === pid && curFile === path) {
      requestAnimationFrame(() => composer.focus({ soft: true }));
      return;
    }
    setPending({ pid, path });
    openSession(path, pid).then(
      (ok) => !ok && setPending((p) => (p?.path === path ? null : p)),
      () => setPending((p) => (p?.path === path ? null : p)),
    );
  }, []);

  const onFlag = useCallback(async (pid: string, path: string, f: { pinned?: boolean; archived?: boolean }) => {
    const updated = await projectAct<SessionInfo[]>(
      "session.flags",
      { path, limit: PAGE, ...f },
      f.archived === true ? "Settled" : f.archived === false ? "Reopened" : undefined,
      pid,
    );
    if (updated) {
      app.project(pid).bumpSessions();
      const fresh = await fetchProjectSessions(pid, query.trim()).catch(() => null);
      if (fresh) {
        if (!query.trim()) cache.set(pid, fresh);
        setByProj((prev) => ({ ...prev, [pid]: fresh }));
      }
    }
  }, [query]);

  const trackedProjects = useMemo(() => projects.slice(0, 12), [projects]);
  const projectTones = useMemo(() => assignProjectTones(trackedProjects), [trackedProjects]);
  const toneOf = useCallback((p: Project) => projectTones.get(p.id) ?? folderTone(p.id || p.name), [projectTones]);

  // Projects that currently have at least one session in the feed (for the quick project filter strip).
  const filterProjects = useMemo(() => {
    return trackedProjects.filter((p) => {
      const data = byProj[p.id];
      if (!data) return false;
      return data.list.some((s) => s.messages > 0) || data.archived.some((s) => s.messages > 0);
    });
  }, [trackedProjects, byProj]);

  useEffect(() => {
    if (projectFilter && !filterProjects.some((p) => p.id === projectFilter)) setProjectFilter(null);
  }, [projectFilter, filterProjects]);

  const { pinnedFeed, recentFeed, workingFeed, settledFeed, startingRow } = useMemo(() => {
    const q = query.trim().toLowerCase();
    const seenPaths = new Set<string>();
    const activeFeed: UnifiedRow[] = [];
    const workingFeed: UnifiedRow[] = [];
    const settledFeed: UnifiedRow[] = [];

    for (const p of trackedProjects) {
      if (projectFilter && p.id !== projectFilter) continue;
      const data = byProj[p.id];
      if (!data) continue;
      const psSnap = app.project(p.id).getSnapshot();
      const ownSessionFile = p.id === projectActive ? ownActive.state?.sessionFile : psSnap.state?.sessionFile;
      const ownName = p.id === projectActive ? ownActive.state?.name : psSnap.state?.name;
      const ownBusy = p.id === projectActive ? ownActive.busy : !!status[p.id]?.busy || psSnap.busy;
      const ownApprovals = p.id === projectActive ? ownActive.approvals.length : status[p.id]?.approvals ?? psSnap.approvals.length;
      const ownInterrupted = p.id === projectActive ? !!ownActive.state?.interrupted : !!psSnap.state?.interrupted;

      const combined = [...data.list, ...data.archived];
      for (const s of combined) {
        if (seenPaths.has(s.path)) continue;
        if (s.messages <= 0) continue;
        if (s.kind === "agent" && s.path !== activePath) continue;
        seenPaths.add(s.path);

        const c = children.find((x) => x.sessionFile === s.path);
        const here = !c && s.path === ownSessionFile;
        // Only overlay live `view.state` onto the session that is actually loaded — never onto an optimistically
        // clicked `pending` target, otherwise the outgoing session's title briefly flashes on the clicked card.
        const isLoadedCurrent = p.id === projectActive && s.path === cur;
        const isHighlighted = opening ? p.id === pending!.pid && s.path === pending!.path : isLoadedCurrent;
        const liveName =
          isLoadedCurrent && view.state?.name
            ? view.state.name
            : here && ownName
              ? ownName
              : c && c.title && c.title !== "Session"
                ? c.title
                : undefined;

        const busy = c ? !!status[c.id]?.busy || c.status === "busy" : here && ownBusy;
        const approvals = c ? status[c.id]?.approvals ?? 0 : here ? ownApprovals : 0;
        const interrupted = isLoadedCurrent ? !!view.state?.interrupted : here ? ownInterrupted : false;
        const settled = !!s.archived;

        if (q) {
          const hay = `${p.name} ${liveName || s.title} ${s.snippet || ""}`.toLowerCase();
          if (!hay.includes(q)) continue;
        }

        const row: UnifiedRow = {
          pid: p.id,
          project: p,
          s,
          liveName,
          active: isHighlighted,
          busy,
          approvals,
          interrupted,
          childId: c?.id,
          settled,
        };

        if (busy || approvals > 0) {
          if (!workingSinceRef.current.has(s.path)) workingSinceRef.current.set(s.path, Date.now());
          workingFeed.push(row);
        } else {
          workingSinceRef.current.delete(s.path);
          if (settled && !q) settledFeed.push(row);
          else activeFeed.push(row);
        }
      }
    }

    const byRecency = (a: UnifiedRow, b: UnifiedRow) =>
      Number(!!b.s.pinned) - Number(!!a.s.pinned) ||
      (b.s.modified || b.s.created || 0) - (a.s.modified || a.s.created || 0);

    activeFeed.sort(byRecency);
    workingFeed.sort((a, b) => b.approvals - a.approvals || (b.s.modified || 0) - (a.s.modified || 0));
    settledFeed.sort((a, b) => (b.s.modified || b.s.created || 0) - (a.s.modified || a.s.created || 0));

    // Draft row for a brand-new session before its transcript file lands on disk.
    let startingRow: { project: Project; title: string; busy: boolean } | null = null;
    if (!q && !opening && view.firstUserText && projectActive && (!projectFilter || projectFilter === projectActive) && (!cur || !seenPaths.has(cur))) {
      const proj = projects.find((x) => x.id === projectActive);
      if (proj) {
        startingRow = {
          project: proj,
          title: view.state?.name || shortTitle(view.firstUserText) || "New session",
          busy: view.busy,
        };
      }
    }

    const pinnedFeed = activeFeed.filter((r) => r.s.pinned);
    const recentFeed = activeFeed.filter((r) => !r.s.pinned);

    return { pinnedFeed, recentFeed, workingFeed, settledFeed, startingRow };
  }, [trackedProjects, byProj, query, projectFilter, projectActive, ownActive, status, children, activePath, view, opening, pending, cur, projects]);

  const hasActive = pinnedFeed.length > 0 || recentFeed.length > 0;
  const isNewSession = view.loaded && !view.hasItems && !view.busy && !startingRow && !opening;

  return (
    <aside className="sidebar" ref={aside} style={{ "--sidebar-w": width + "px" } as React.CSSProperties} aria-label="Threads">
      {trackedProjects.map((p) => (
        <ProjectDataLoader
          key={p.id}
          pid={p.id}
          query={query}
          activeViewVersion={p.id === projectActive ? view.sessionsVersion : 0}
          onData={onProjData}
        />
      ))}
      <div
        className="sb-resize"
        onPointerDown={onDown}
        onPointerMove={onMove}
        onPointerUp={onUp}
        onPointerCancel={onUp}
        onDoubleClick={() => (setWidth(SB_DEFAULT), storage.set("sidebarWidth", SB_DEFAULT))}
        title="Drag to resize"
      />
      <div className="sb-top">
        <div className="sb-srch-inline">
          <Icon name="search" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                if (query) setQuery("");
                else (e.currentTarget.blur(), composer.focus());
              }
            }}
            placeholder="Search"
            autoComplete="off"
            spellCheck={false}
            aria-label="Search threads"
          />
          {query && (
            <button className="clear" onClick={() => setQuery("")} aria-label="Clear search">
              <Icon name="x" />
            </button>
          )}
        </div>
        <button className="icon-btn sm" onClick={onCollapse} title={`Close sidebar (${MOD}B)`} aria-label="Close sidebar">
          <Icon name="panel" />
        </button>
        <button
          className={cx("icon-btn sm sb-item primary", isNewSession && "is-on")}
          onClick={() => void newSession()}
          title={`New session (${MOD}N)`}
          aria-label="New session"
          aria-pressed={isNewSession}
        >
          <Icon name="edit" />
        </button>
      </div>

      {filterProjects.length > 1 && (
        <div className="sb-pbar" role="tablist" aria-label="Filter by project">
          <button
            role="tab"
            aria-selected={!projectFilter}
            className={cx("sb-ppill", !projectFilter && "on")}
            onClick={() => setProjectFilter(null)}
          >
            All
          </button>
          {filterProjects.map((p) => {
            const tone = toneOf(p);
            const on = projectFilter === p.id;
            return (
              <button
                key={p.id}
                role="tab"
                aria-selected={on}
                className={cx("sb-ppill", `pt-${tone}`, on && "on")}
                title={p.path}
                onClick={() => setProjectFilter(on ? null : p.id)}
              >
                <span className="sb-pdot" aria-hidden="true" />
                <span className="sb-pname">{p.name}</span>
              </button>
            );
          })}
        </div>
      )}

      <div className="sb-feed">
        {pinnedFeed.length > 0 && (
          <>
            <div className="sb-sec-hd">
              <Icon name="pin" />
              <span>Pinned</span>
              <span className="sb-sec-cnt mono">{pinnedFeed.length}</span>
            </div>
            {pinnedFeed.map((row) => (
              <ThreadCard
                key={row.s.path}
                row={row}
                tone={toneOf(row.project)}
                workingSince={workingSinceRef.current.get(row.s.path)}
                showPin={false}
                onOpen={onOpen}
                onFlag={onFlag}
              />
            ))}
            {(recentFeed.length > 0 || startingRow) && (
              <>
                <div className="sb-feed-div" />
                <div className="sb-sec-hd">
                  <span>Recent</span>
                </div>
              </>
            )}
          </>
        )}
        {startingRow && (
          <div className={cx("sb-row", "t-wrap", `pt-${toneOf(startingRow.project)}`, "active")}>
            <div className="sb-session t-card active">
              <div className="t-meta">
                <span className="p-chip">
                  <span className="p-tag">{startingRow.project.scratch ? <Icon name="spark" className="p-tag-ic" /> : folderCode(startingRow.project.name)}</span>
                  <span className="p-name">{startingRow.project.scratch ? "No folder" : startingRow.project.name}</span>
                </span>
                <span className="t-right">
                  {startingRow.busy ? <WorkingTimer since={Date.now()} /> : <span className="t-time mono">now</span>}
                </span>
              </div>
              <div className="t-title st">{startingRow.title}</div>
            </div>
          </div>
        )}
        {recentFeed.map((row) => (
          <ThreadCard
            key={row.s.path}
            row={row}
            tone={toneOf(row.project)}
            workingSince={workingSinceRef.current.get(row.s.path)}
            onOpen={onOpen}
            onFlag={onFlag}
          />
        ))}
        {projects.length === 0 && (
          <div className="sb-empty-card">
            <p>No folders open yet.</p>
            <button className="btn-sm" onClick={openFolder}>
              <Icon name="folderPlus" /> Open folder…
            </button>
          </div>
        )}
        {projects.length > 0 && !hasActive && !startingRow && !workingFeed.length && (
          <div className="sb-empty">
            {query ? "No matching threads" : settledFeed.length ? "All caught up" : "Your threads will appear here"}
          </div>
        )}
      </div>

      {(workingFeed.length > 0 || settledFeed.length > 0) && (
        <div className="sb-drawers">
          {workingFeed.length > 0 && (
            <div className="sb-drawer">
              <button className={cx("drawer-hd", workingOpen && "open")} onClick={() => setWorkingOpen((o) => !o)} aria-expanded={workingOpen}>
                <span>Working</span>
                <span className="drawer-cnt mono">{workingFeed.length}</span>
                <Icon name="chev" className="drawer-chev" />
              </button>
              {workingOpen && (
                <div className="drawer-list">
                  {workingFeed.map((row) => (
                    <ThreadCard
                      key={row.s.path}
                      row={row}
                      tone={toneOf(row.project)}
                      workingSince={workingSinceRef.current.get(row.s.path)}
                      onOpen={onOpen}
                      onFlag={onFlag}
                    />
                  ))}
                </div>
              )}
            </div>
          )}

          {settledFeed.length > 0 && (
            <div className="sb-drawer">
              <button className={cx("drawer-hd", settledOpen && "open")} onClick={() => setSettledOpen((o) => !o)} aria-expanded={settledOpen}>
                <span>Settled</span>
                <span className="drawer-cnt mono">{settledFeed.length}</span>
                <Icon name="chev" className="drawer-chev" />
              </button>
              {settledOpen && (
                <div className="drawer-list settled">
                  {settledFeed.map((row) => (
                    <ThreadCard
                      key={row.s.path}
                      row={row}
                      tone={toneOf(row.project)}
                      onOpen={onOpen}
                      onFlag={onFlag}
                    />
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      <div className="sb-foot">
        <button className="icon-btn sm" onClick={() => openSettings()} title={`Settings (${MOD},)`} aria-label="Settings">
          <Icon name="settings" />
        </button>
        <button className="icon-btn sm" onClick={openFolder} title={`Open project folder (${MOD}O)`} aria-label="Open folder">
          <Icon name="folderPlus" />
        </button>
        <button className="icon-btn sm" onClick={() => ui({ t: "palette" })} title={`Command palette (${MOD}K)`} aria-label="Command palette">
          <Icon name="command" />
        </button>
      </div>
    </aside>
  );
}
