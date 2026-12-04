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

const TONES = ["indigo", "rose", "sage", "amber", "teal"] as const;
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

function folderTone(key: string): Tone {
  let h = 0;
  for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0;
  return TONES[h % TONES.length];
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
  workingSince,
  onOpen,
  onFlag,
}: {
  row: UnifiedRow;
  workingSince?: number;
  onOpen: (pid: string, path: string) => void;
  onFlag: (pid: string, path: string, f: { pinned?: boolean; archived?: boolean }) => void;
}) {
  const [menu, setMenu] = useState<HTMLElement | null>(null);
  const [editing, setEditing] = useState(false);
  const { pid, project, s, liveName, active, busy, approvals, interrupted, childId, settled } = row;
  const shownTitle = (liveName || s.title || "New session").replace(/^\s*↳\s*/, "");
  const code = folderCode(project.name);
  const tone = folderTone(project.id || project.name);

  return (
    <div
      className={cx("sb-row", "t-wrap", active && "active")}
      onContextMenu={(e) => {
        const more = e.currentTarget.querySelector<HTMLElement>(".row-more");
        if (!more) return;
        e.preventDefault();
        setMenu(more);
      }}
    >
      {editing ? (
        <div className="t-edit-wrap">
          <div className="t-meta">
            <span className={cx("p-tag", tone)}>{code}</span>
            <span className="p-name">{project.name}</span>
          </div>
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
          title={`${project.name} · ${shownTitle}\nDouble-click to rename`}
        >
          <div className="t-meta">
            <span className={cx("p-tag", tone)}>{code}</span>
            <span className="p-name">{project.name}</span>
            {s.pinned && <Icon name="pin" className="t-pin" />}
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

function FoldersPopover({
  anchor,
  projects,
  activeProjectId,
  filterPid,
  onFilter,
  onClose,
}: {
  anchor: HTMLElement;
  projects: Project[];
  activeProjectId: string | null;
  filterPid: string | null;
  onFilter: (pid: string | null) => void;
  onClose: () => void;
}) {
  return (
    <Popover anchor={anchor} onClose={onClose} width={250} align="left" className="menu-pop">
      <div className="pop-h">Folders</div>
      {projects.length > 1 && (
        <button
          className={cx("pop-i", !filterPid && "sel")}
          onClick={() => {
            onFilter(null);
            onClose();
          }}
        >
          {!filterPid ? <Icon name="check" className="ck" /> : <span className="sp" />}
          <span className="txt">All folders</span>
          <span className="sub mono">{projects.length}</span>
        </button>
      )}
      {projects.map((p) => {
        const code = folderCode(p.name);
        const tone = folderTone(p.id || p.name);
        const isFiltered = filterPid === p.id;
        return (
          <div key={p.id} className="pop-folder-row">
            <button
              className={cx("pop-i", (isFiltered || (!filterPid && p.id === activeProjectId && projects.length === 1)) && "sel")}
              title={p.path}
              onClick={() => {
                if (projects.length > 1) onFilter(isFiltered ? null : p.id);
                app.activate(p.id);
                onClose();
              }}
            >
              <span className={cx("p-tag", tone)}>{code}</span>
              <span className="txt">{p.name}</span>
              {p.id === activeProjectId && <span className="sub">active</span>}
            </button>
            <button
              className="icon-btn xs"
              title={`New session in ${p.name}`}
              aria-label={`New session in ${p.name}`}
              onClick={() => {
                onClose();
                void newSession(p.id);
              }}
            >
              <Icon name="plus" />
            </button>
            <button
              className="icon-btn xs"
              title={`Remove ${p.name} from Tandem`}
              aria-label={`Remove ${p.name}`}
              onClick={async () => {
                onClose();
                if (!confirm(`Remove ${p.name} from Tandem? The folder and its sessions are not deleted.`)) return;
                if (filterPid === p.id) onFilter(null);
                const list = await act<Project[]>("projects.remove", { id: p.id });
                if (list) app.setProjects(list);
              }}
            >
              <Icon name="trash" />
            </button>
          </div>
        );
      })}
      <div className="pop-sep" />
      <button
        className="pop-i"
        onClick={() => {
          onClose();
          void openFolder();
        }}
      >
        <Icon name="folderPlus" />
        <span className="txt">Open folder…</span>
        <span className="sub mono">{MOD}O</span>
      </button>
    </Popover>
  );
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
  const [filterPid, setFilterPid] = useState<string | null>(null);
  const [workingOpen, setWorkingOpen] = useState(true);
  const [settledOpen, setSettledOpen] = useState(false);
  const [foldersAnchor, setFoldersAnchor] = useState<HTMLElement | null>(null);
  const [pending, setPending] = useState<{ path: string; from?: string } | null>(null);

  const cur = view.state?.sessionFile;
  if (pending && pending.from !== cur) setPending(null);
  const opening = !!pending && pending.from === cur;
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
    setPending({ path, from: app.active?.getSnapshot().state?.sessionFile });
    openSession(path, pid).then((ok) => !ok && setPending(null), () => setPending(null));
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

  const { activeFeed, workingFeed, settledFeed, startingRow } = useMemo(() => {
    const q = query.trim().toLowerCase();
    const seenPaths = new Set<string>();
    const activeFeed: UnifiedRow[] = [];
    const workingFeed: UnifiedRow[] = [];
    const settledFeed: UnifiedRow[] = [];

    for (const p of trackedProjects) {
      if (filterPid && p.id !== filterPid) continue;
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
        const isCurrent = p.id === projectActive && s.path === activePath;
        const liveName =
          isCurrent && view.state?.name
            ? view.state.name
            : here && ownName
              ? ownName
              : c && c.title && c.title !== "Session"
                ? c.title
                : undefined;

        const busy = c ? !!status[c.id]?.busy || c.status === "busy" : here && ownBusy;
        const approvals = c ? status[c.id]?.approvals ?? 0 : here ? ownApprovals : 0;
        const interrupted = isCurrent ? !!view.state?.interrupted : here ? ownInterrupted : false;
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
          active: isCurrent,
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
    if (!q && !opening && view.firstUserText && projectActive && (!cur || !seenPaths.has(cur))) {
      const proj = projects.find((x) => x.id === projectActive);
      if (proj && (!filterPid || filterPid === proj.id)) {
        startingRow = {
          project: proj,
          title: view.state?.name || shortTitle(view.firstUserText) || "New session",
          busy: view.busy,
        };
      }
    }

    return { activeFeed, workingFeed, settledFeed, startingRow };
  }, [trackedProjects, byProj, filterPid, query, projectActive, ownActive, status, children, activePath, view, opening, cur, projects]);

  const filterProject = filterPid ? projects.find((p) => p.id === filterPid) : null;
  const activeProjectObj = projectActive ? projects.find((p) => p.id === projectActive) : null;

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
          className="icon-btn sm sb-item primary"
          onClick={() => void newSession(filterPid ?? undefined)}
          title={`New session${filterProject ? ` in ${filterProject.name}` : ""} (${MOD}N)`}
          aria-label="New session"
        >
          <Icon name="edit" />
        </button>
      </div>

      {filterProject && (
        <div className="sb-filter-bar">
          <span className={cx("p-tag", folderTone(filterProject.id || filterProject.name))}>{folderCode(filterProject.name)}</span>
          <span className="grow">{filterProject.name}</span>
          <button className="link" onClick={() => setFilterPid(null)}>Show all</button>
        </div>
      )}

      <div className="sb-feed">
        {startingRow && (
          <div className="sb-row t-wrap active">
            <div className="sb-session t-card active">
              <div className="t-meta">
                <span className={cx("p-tag", folderTone(startingRow.project.id || startingRow.project.name))}>
                  {folderCode(startingRow.project.name)}
                </span>
                <span className="p-name">{startingRow.project.name}</span>
                <span className="t-right">
                  {startingRow.busy ? <WorkingTimer since={Date.now()} /> : <span className="t-time mono">now</span>}
                </span>
              </div>
              <div className="t-title st">{startingRow.title}</div>
            </div>
          </div>
        )}
        {activeFeed.map((row) => (
          <ThreadCard
            key={row.s.path}
            row={row}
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
        {projects.length > 0 && !activeFeed.length && !startingRow && !workingFeed.length && (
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
        <div className="grow" />
        {projects.length > 0 && (
          <button
            className={cx("sb-folders-btn", !!foldersAnchor && "on")}
            onClick={(e) => setFoldersAnchor((a) => (a ? null : e.currentTarget))}
            title="Switch or filter folders"
            aria-expanded={!!foldersAnchor}
          >
            <span className="mono">{projects.length === 1 ? activeProjectObj?.name || "1 folder" : `${projects.length} folders`}</span>
            <Icon name="chevdown" className="chev-xs" />
          </button>
        )}
      </div>

      {foldersAnchor && (
        <FoldersPopover
          anchor={foldersAnchor}
          projects={projects}
          activeProjectId={projectActive}
          filterPid={filterPid}
          onFilter={setFilterPid}
          onClose={() => setFoldersAnchor(null)}
        />
      )}
    </aside>
  );
}
