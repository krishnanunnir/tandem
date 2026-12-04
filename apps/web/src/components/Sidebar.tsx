import { memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Icon } from "../icons";
import { act, newSession, openSession, openSettings, projectAct, renameSession, ui } from "../actions";
import { app, toast, useApp, useProjectMeta } from "../store";
import type { ProjectView } from "../store";
import type { Project, Section, SessionInfo } from "../types";
import { call, desktop } from "../transport";
import { cx, dayBucket, MOD, shortAgo, shortTitle, storage } from "../util";
import { askText, Popover } from "./common";
import { composer } from "./composerApi";
import { TitleInput } from "./Topbar";
import { newSection, SectionHeader, SESSION_MIME, sessionDrag, Zone } from "./SidebarSections";
import { ApprovalChip, OrbitalSpinner, StatusGlyph } from "./Status";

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

/** Last unfiltered session list per project, so switching projects shows the right list at once instead of the old one or a blank. */
type Lists = { list: SessionInfo[]; sections: Section[]; more: boolean };
const listCache = new Map<string, Lists>();
/** Sessions per page; scrolling to the end of the list asks for the next one. */
const PAGE = 100;

async function fetchLists(pid: string, query?: string, limit = PAGE): Promise<Lists> {
  const [r, secs] = await Promise.all([
    call<{ sessions: SessionInfo[]; more: boolean }>("sessions.list", { projectId: pid, query: query || undefined, limit }),
    call<Section[]>("sections.list", { projectId: pid }).catch(() => []),
  ]);
  return { list: Array.isArray(r?.sessions) ? r.sessions : [], more: !!r?.more, sections: Array.isArray(secs) ? secs : [] };
}

const shallowEq = (a: object, b: object) => {
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => (a as any)[k] === (b as any)[k]);
};
/** Keep the previous objects for entries that did not change, so memoized rows skip re-rendering after a refetch. */
function reuse<T extends object>(prev: T[], next: T[], key: (x: T) => string): T[] {
  const old = new Map(prev.map((x) => [key(x), x]));
  let same = prev.length === next.length;
  const out = next.map((x, i) => {
    const o = old.get(key(x));
    const v = o && shallowEq(o, x) ? o : x;
    if (v !== prev[i]) same = false;
    return v;
  });
  return same ? prev : out;
}

function prefetch(pid: string) {
  if (!listCache.has(pid)) fetchLists(pid).then((l) => !listCache.has(pid) && listCache.set(pid, l), () => {});
}

function ProjectRow({ p, active, status }: { p: Project; active: boolean; status?: { busy: boolean; approvals: number } }) {
  const [menu, setMenu] = useState<HTMLElement | null>(null);
  return (
    <div className={cx("proj", active && "active")} onContextMenu={rowMenu(setMenu)}>
      <button
        className="proj-main"
        onClick={() => {
          app.activate(p.id);
          requestAnimationFrame(() => composer.focus({ soft: true }));
        }}
        title={p.path}
      >
        <span className="proj-ic">{p.name.slice(0, 1).toUpperCase()}</span>
        <span className="proj-name">{p.name}</span>
        {p.pinned && <Icon name="pin" className="pin-ic" />}
        {status?.approvals ? (
          <ApprovalChip count={status.approvals} />
        ) : status?.busy ? (
          <OrbitalSpinner size="sm" label="Working" />
        ) : null}
      </button>
      <button className="row-more" aria-label={`Project actions for ${p.name}`} onClick={(e) => setMenu(e.currentTarget)}>
        <Icon name="more" />
      </button>
      {menu && (
        <Popover anchor={menu} onClose={() => setMenu(null)} width={200} align="right" className="menu-pop">
          <button
            className="pop-i"
            onClick={async () => {
              setMenu(null);
              const list = await act<Project[]>("projects.pin", { id: p.id, pinned: !p.pinned });
              if (list) app.setProjects(list);
            }}
          >
            <Icon name="pin" />
            <span>{p.pinned ? "Unpin" : "Pin to top"}</span>
          </button>
          <button
            className="pop-i danger"
            onClick={async () => {
              setMenu(null);
              if (!confirm(`Remove ${p.name} from Tandem? The folder and its sessions are not deleted.`)) return;
              const list = await act<Project[]>("projects.remove", { id: p.id });
              if (list) app.setProjects(list);
            }}
          >
            <Icon name="trash" />
            <span>Remove from list</span>
          </button>
        </Popover>
      )}
    </div>
  );
}

// Props are primitives or stable references so React.memo skips every row whose content did not change.
const SessionRow = memo(function SessionRow({ s, liveName, active, busy, approvals, interrupted, childId, depth, onChanged, onOpen, sections, drag, limit }: { s: SessionInfo; liveName?: string; active: boolean; busy?: boolean; approvals?: number; interrupted?: boolean; childId?: string; depth: number; onChanged: (l: SessionInfo[]) => void; onOpen: (path: string) => void; sections?: Section[]; drag?: boolean; limit: { current: number } }) {
  const [menu, setMenu] = useState<HTMLElement | null>(null);
  const [editing, setEditing] = useState(false);
  const shownTitle = liveName || s.title;
  const flag = async (f: { pinned?: boolean; archived?: boolean; section?: string | null }) => {
    setMenu(null);
    const list = await projectAct<SessionInfo[]>("session.flags", { path: s.path, limit: limit.current, ...f });
    if (list) onChanged(list);
  };
  return (
    <div className={cx("sb-row", active && "active")} style={depth ? { paddingLeft: depth * 14 } : undefined} onContextMenu={rowMenu(setMenu)} {...(drag && !editing ? sessionDrag(s.path) : {})}>
      {editing ? (
        <TitleInput
          className="sb-rename"
          initial={liveName || s.name || ""}
          placeholder={shownTitle}
          onDone={(v) => {
            setEditing(false);
            if (v && v !== (liveName || s.name || "")) renameSession(v, active ? undefined : s.path);
            requestAnimationFrame(() => composer.focus({ soft: true }));
          }}
        />
      ) : (
      <button
        className={cx("sb-session", active && "active")}
        onClick={(e) => {
          if (e.detail <= 1) onOpen(s.path);
        }}
        onDoubleClick={() => setEditing(true)}
        title={`${shownTitle}\nDouble-click to rename`}
      >
        {depth > 0 && <span className="child-ic">↳</span>}
        <span className="st">{depth > 0 ? shownTitle.replace(/^\s*↳\s*/, "") : shownTitle}</span>
        {approvals ? (
          <span className="sb-st">
            <ApprovalChip count={approvals} />
          </span>
        ) : busy ? (
          <span className="sb-st">
            <OrbitalSpinner size="sm" label="Working" />
          </span>
        ) : interrupted ? (
          <span className="sb-st">
            <StatusGlyph tone="paused" size="sm" title="Interrupted" />
          </span>
        ) : (
          <span className="sb-time" title={childId ? "Open in its own session" : undefined}>
            {shortAgo(s.modified || s.created)}
          </span>
        )}
        {s.snippet && <span className="snip">{s.snippet}</span>}
      </button>
      )}
      <button className="row-more" aria-label="Session actions" onClick={(e) => setMenu(e.currentTarget)}>
        <Icon name="more" />
      </button>
      {menu && (
        <Popover anchor={menu} onClose={() => setMenu(null)} width={200} align="right" className="menu-pop">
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
          <button className="pop-i" onClick={() => flag({ pinned: !s.pinned })}>
            <Icon name="pin" />
            <span>{s.pinned ? "Unpin" : "Pin"}</span>
          </button>
          <button className="pop-i" onClick={() => flag({ archived: !s.archived })}>
            <Icon name="archive" />
            <span>{s.archived ? "Unarchive" : "Archive"}</span>
          </button>
          {sections && (
            <>
              <div className="pop-sep" />
              {sections
                .filter((x) => x.id !== s.section)
                .map((x) => (
                  <button key={x.id} className="pop-i" onClick={() => flag({ section: x.id })}>
                    <Icon name="layers" />
                    <span>Move to {x.name}</span>
                  </button>
                ))}
              {sections.some((x) => x.id === s.section) && (
                <button className="pop-i" onClick={() => flag({ section: null })}>
                  <Icon name="x" />
                  <span>Remove from section</span>
                </button>
              )}
              <button
                className="pop-i"
                onClick={async () => {
                  setMenu(null);
                  const id = (await newSection())?.at(-1)?.id;
                  if (id) flag({ section: id });
                }}
              >
                <Icon name="plus" />
                <span>Move to new section…</span>
              </button>
            </>
          )}
          {childId && (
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
          )}
        </Popover>
      )}
    </div>
  );
});

/** `pid` is the project whose sessions are listed; `view` is the open view, which is a live child session's own view while one is open. */
function Sessions({ pid, view }: { pid: string; view: ProjectView }) {
  // Refetch when the project's list changes, even while a child's view is open (the child's own changes come through `view`).
  const ps = app.project(pid);
  const projVersion = useSyncExternalStore(ps.subscribe, () => ps.getSnapshot().sessionsVersion);
  const [list, setListState] = useState<SessionInfo[]>(() => listCache.get(pid)?.list ?? []);
  const [sections, setSectionsState] = useState<Section[]>(() => listCache.get(pid)?.sections ?? []);
  // False until this project's list has arrived once; hides the empty text and the draft row meanwhile.
  const [ready, setReady] = useState(() => listCache.has(pid));
  const [closed, setClosed] = useState<string[]>(() => storage.get("sidebar.closedSections", []));
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(PAGE);
  // A ref, so a new page does not re-render every memoized row.
  const limitRef = useRef(limit);
  limitRef.current = limit;
  const [more, setMore] = useState(() => listCache.get(pid)?.more ?? false);
  // Optimistic highlight: the clicked row turns active at once, before session.open returns.
  const [pending, setPending] = useState<{ path: string; from?: string } | null>(null);
  const cur = view.state?.sessionFile;
  // session.open landed (or another switch did): the store's sessionFile takes over.
  if (pending && pending.from !== cur) setPending(null);
  const opening = !!pending && pending.from === cur;
  const activePath = opening ? pending!.path : cur;
  const { children, status } = useApp();
  // The project's own session; while a child or side session is open it is not `view`, but its row still shows its state.
  const own = useProjectMeta(pid);

  // Search results are not cached: the cache holds the unfiltered list.
  const fetched = useRef(false);
  const setList = useCallback(
    (next: SessionInfo[]) => {
      const c = listCache.get(pid);
      if (c && !query) listCache.set(pid, { ...c, list: next });
      setListState((prev) => reuse(prev, next, (s) => s.path));
    },
    [pid, query],
  );
  const setSections = useCallback(
    (next: Section[]) => {
      const c = listCache.get(pid);
      if (c) listCache.set(pid, { ...c, sections: next });
      setSectionsState((prev) => reuse(prev, next, (x) => x.id));
    },
    [pid],
  );
  // A pin or move answers with the unfiltered list; during a search keep the results, and sessions_changed refetches them.
  const onFlagged = useCallback((next: SessionInfo[]) => !query && setList(next), [query, setList]);
  const onOpen = useCallback((path: string) => {
    setPending({ path, from: app.active?.getSnapshot().state?.sessionFile });
    openSession(path).then((ok) => !ok && setPending(null), () => setPending(null));
  }, []);

  useEffect(() => {
    if (!pid) return;
    let cancelled = false;
    const q = query.trim();
    // An uncached project loads at once; refreshes after sessions_changed are coalesced, and they no longer re-render unchanged rows.
    const t = setTimeout(
      async () => {
        try {
          const l = await fetchLists(pid, q, limit);
          if (cancelled) return;
          if (!q) listCache.set(pid, l);
          setSections(l.sections);
          setList(l.list);
          setMore(l.more);
        } catch {
          if (!cancelled && !listCache.has(pid)) setList([]);
        }
        if (!cancelled) setReady(true);
      },
      q ? 200 : fetched.current ? 120 : 0,
    );
    fetched.current = true;
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [pid, query, limit, projVersion, view.sessionsVersion]);
  // Load the next page when the end of the list scrolls into view. A search goes further back only on a click.
  const sentinel = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const el = sentinel.current;
    if (!el || !more || query) return;
    const io = new IntersectionObserver((e) => e[0]?.isIntersecting && setLimit((l) => l + PAGE));
    io.observe(el);
    return () => io.disconnect();
  }, [more, list, query]);

  const { rows, pinRows, secRows } = useMemo(() => {
    // Subagent transcripts belong to their parent's Agents panel, like Claude; only child sessions get sidebar rows.
    const visible = list.filter((s) => s.messages > 0 && (s.kind !== "agent" || s.path === activePath));
    // Archived sessions live in Settings → Archived; only the open one stays visible here.
    const shown = visible.filter((s) => !s.archived || s.path === activePath);
    const byPath = new Map(shown.map((s) => [s.path, s]));
    const children = new Map<string, SessionInfo[]>();
    const roots: SessionInfo[] = [];
    for (const s of shown) {
      if (s.parent && byPath.has(s.parent) && s.parent !== s.path) {
        const arr = children.get(s.parent) ?? [];
        arr.push(s);
        children.set(s.parent, arr);
      } else roots.push(s);
    }
    type Row = { kind: "h"; label: string } | { kind: "s"; s: SessionInfo; depth: number };
    const rows: Row[] = [];
    // Children render under their parent, so they move with it.
    const walk = (s: SessionInfo, depth: number, seen: Set<string>, out = rows) => {
      if (seen.has(s.path)) return;
      seen.add(s.path);
      out.push({ kind: "s", s, depth });
      for (const c of children.get(s.path) ?? []) walk(c, Math.min(depth + 1, 3), seen, out);
    };
    const seen = new Set<string>();
    const pinRows: Row[] = [];
    if (!query) for (const s of roots) if (s.pinned) walk(s, 0, seen, pinRows);
    const secRows = new Map<string, Row[]>(sections.map((x) => [x.id, []]));
    for (const s of roots) if (!query && !s.pinned && !s.archived && s.section && secRows.has(s.section)) walk(s, 0, seen, secRows.get(s.section));
    let last = "";
    for (const s of roots) {
      if (seen.has(s.path) || (s.pinned && !query)) continue;
      const b = query ? "Results" : s.archived ? "Archived" : dayBucket(s.modified || s.created || 0);
      if (b !== last) rows.push({ kind: "h", label: b }), (last = b);
      walk(s, 0, seen);
    }
    return { rows, pinRows, secRows };
  }, [list, sections, activePath, query]);

  const toggle = (id: string) =>
    setClosed((c) => {
      const next = c.includes(id) ? c.filter((x) => x !== id) : [...c, id];
      storage.set("sidebar.closedSections", next);
      return next;
    });
  const renderRow = (r: (typeof rows)[number]) => {
    if (r.kind === "h")
      return (
        <div key={"h" + r.label} className="sb-group">
          {r.label}
        </div>
      );
    const c = children.find((x) => x.sessionFile === r.s.path);
    const here = !c && r.s.path === own.state?.sessionFile;
    // Overlay live in-memory name immediately so auto-naming & renames show with zero latency.
    const liveName =
      r.s.path === cur && view.state?.name
        ? view.state.name
        : here && own.state?.name
          ? own.state.name
          : c && c.title && c.title !== "Session"
            ? c.title
            : undefined;
    const isInterrupted = r.s.path === cur ? !!view.state?.interrupted : here ? !!own.state?.interrupted : false;
    return (
      <SessionRow
        key={r.s.path}
        s={r.s}
        liveName={liveName}
        active={r.s.path === activePath}
        busy={c ? !!status[c.id]?.busy || c.status === "busy" : here && own.busy}
        approvals={c ? status[c.id]?.approvals ?? 0 : here ? own.approvals.length : 0}
        interrupted={isInterrupted}
        childId={c?.id}
        depth={r.depth}
        onChanged={onFlagged}
        onOpen={onOpen}
        sections={r.depth ? undefined : sections}
        drag={!r.depth && !query}
        limit={limitRef}
      />
    );
  };
  const zone = { sections, onMoved: onFlagged, onSections: setSections, limit };
  // While a session is dragged, show the Pinned drop zone even when nothing is pinned yet.
  const [dragging, setDragging] = useState(false);
  useEffect(() => {
    const start = (e: DragEvent) => e.dataTransfer?.types.includes(SESSION_MIME) && setDragging(true);
    const end = () => setDragging(false);
    window.addEventListener("dragstart", start);
    window.addEventListener("dragend", end);
    window.addEventListener("drop", end);
    return () => {
      window.removeEventListener("dragstart", start);
      window.removeEventListener("dragend", end);
      window.removeEventListener("drop", end);
    };
  }, []);

  // Like Claude Code, a new session only appears once the first message is sent. pi writes its file after the
  // first reply, so until then show a crisp 4-5 word title for it.
  const starting =
    ready && !query && !opening && view.firstUserText && !list.some((s) => s.path === cur)
      ? view.state?.name || shortTitle(view.firstUserText) || "New session"
      : "";

  return (
    <>
      <div className="sb-search">
        <Icon name="search" />
        <input
          value={query}
          onChange={(e) => (setQuery(e.target.value), setLimit(PAGE))}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              if (query) (setQuery(""), setLimit(PAGE));
              else (e.currentTarget.blur(), composer.focus());
            }
          }}
          placeholder="Search sessions"
          autoComplete="off"
          spellCheck={false}
          aria-label="Search sessions"
        />
        {query && (
          <button className="clear" onClick={() => (setQuery(""), setLimit(PAGE))} aria-label="Clear search">
            <Icon name="x" />
          </button>
        )}
      </div>
      <div className="sb-sessions">
        {!query && (pinRows.length > 0 || dragging) && (
          <Zone section={null} pinned {...zone}>
            <div className="sb-group">Pinned</div>
            {pinRows.length ? pinRows.map(renderRow) : <div className="sb-drop-hint">Drag here to pin</div>}
          </Zone>
        )}
        {!query &&
          sections.map((sec) => {
            const r = secRows.get(sec.id) ?? [];
            const open = !closed.includes(sec.id);
            return (
              <Zone key={sec.id} section={sec} {...zone}>
                <SectionHeader sec={sec} sections={sections} count={r.filter((x) => x.kind === "s" && !x.depth).length} open={open} onToggle={() => toggle(sec.id)} onSections={setSections} />
                {open && (r.length ? r.map(renderRow) : <div className="sb-drop-hint">Drag sessions here</div>)}
              </Zone>
            );
          })}
        <Zone section={null} className={cx("dates", sections.length > 0 && !query && "has-sections")} {...zone}>
          {starting && (
            <div className="sb-row active">
              <div className="sb-session active">
                <span className="st">{starting}</span>
                {view.busy && (
                  <span className="sb-st">
                    <OrbitalSpinner size="sm" label="Working" />
                  </span>
                )}
              </div>
            </div>
          )}
          {rows.length === 0 && !pinRows.length && !starting && (!sections.length || query) && ready && <div className="sb-empty">{query ? (more ? `No matches in the ${limit} newest sessions` : "No matching sessions") : "Your sessions will appear here"}</div>}
          {rows.map(renderRow)}
          {more && ready && (
            <button ref={sentinel} className="sb-item subtle" onClick={() => setLimit((l) => l + PAGE)}>
              {query ? "Search older sessions" : "Show more"}
            </button>
          )}
        </Zone>
      </div>
    </>
  );
}

/** Right-click a row to open the same menu as its "…" button. */
const rowMenu = (open: (el: HTMLElement) => void) => (e: React.MouseEvent<HTMLElement>) => {
  const more = e.currentTarget.querySelector<HTMLElement>(".row-more");
  if (!more) return;
  e.preventDefault();
  open(more);
};

const SB_DEFAULT = 272;
const sbClamp = (w: number) => Math.round(Math.min(480, Math.max(200, w)));

export function Sidebar({ view, onCollapse }: { view: ProjectView; onCollapse: () => void }) {
  // Resizable: the width is written straight to the CSS variable while dragging (no re-render per move), saved on release.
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
  // A project's dot and badge cover its live child sessions too.
  const projStatus = (id: string) => {
    const all = [status[id], ...children.filter((c) => c.parentId === id).map((c) => status[c.id])].filter(Boolean);
    return all.length ? { busy: all.some((s) => s!.busy), approvals: all.reduce((n, s) => n + s!.approvals, 0) } : undefined;
  };
  const [projOpen, setProjOpen] = useState(true);
  // Warm only the top few projects after initial paint instead of bursting 2*N RPCs on startup.
  useEffect(() => {
    const t = setTimeout(() => {
      projects.slice(0, 3).forEach((p) => {
        if (p.id !== projectActive) prefetch(p.id);
      });
    }, 350);
    return () => clearTimeout(t);
  }, [projects, projectActive]);
  return (
    <aside className="sidebar" ref={aside} style={{ "--sidebar-w": width + "px" } as React.CSSProperties} aria-label="Projects and sessions">
      <div className="sb-resize" onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={onUp} onDoubleClick={() => (setWidth(SB_DEFAULT), storage.set("sidebarWidth", SB_DEFAULT))} title="Drag to resize" />
      <div className="sb-top">
        <div className="brand">
          <span className="mark-tile">
            <Icon name="spark" className="spark" />
          </span>
          Tandem
        </div>
        <div className="grow" />
        <button className="icon-btn" onClick={() => ui({ t: "palette" })} title={`Command palette (${MOD}K)`} aria-label="Command palette">
          <Icon name="command" />
        </button>
        <button className="icon-btn" onClick={onCollapse} title={`Close sidebar (${MOD}B)`} aria-label="Close sidebar">
          <Icon name="panel" />
        </button>
      </div>
      <div className="sb-actions">
        <button className="sb-item primary" onClick={() => newSession()}>
          <span className="plus">
            <Icon name="plus" />
          </span>
          New session<span className="kbd">{MOD}⇧O</span>
        </button>
      </div>
      <div className="sb-scroll">
        <div className="sb-section">
          <button className="sb-sec-h" onClick={() => setProjOpen((o) => !o)} aria-expanded={projOpen}>
            <Icon name="chev" className={cx("chev", projOpen && "open")} />
            Projects
          </button>
          <button className="icon-btn sm" title="Open folder…" aria-label="Open folder" onClick={openFolder}>
            <Icon name="folderPlus" />
          </button>
        </div>
        {projOpen && (
          <div className="proj-list">
            {projects.map((p) => (
              <ProjectRow key={p.id} p={p} active={p.id === projectActive} status={projStatus(p.id)} />
            ))}
            {projects.length === 0 && (
              <button className="sb-item subtle" onClick={openFolder}>
                <Icon name="folderPlus" /> Open a project folder…
              </button>
            )}
          </div>
        )}
        <div className="sb-section">
          <span className="sb-sec-h static">Sessions</span>
          {view.id && (
            <button className="icon-btn sm" title="New section" aria-label="New section" onClick={newSection}>
              <Icon name="plus" />
            </button>
          )}
        </div>
        {/* Keyed by project (a child session's parent, so opening a child doesn't remount and blank the list): each one starts from
            its cached list, and a late reply for the previous project can't land in this one. */}
        {projectActive && <Sessions key={projectActive} pid={projectActive} view={view} />}
      </div>
      <div className="sb-foot">
        <button className="foot-btn" onClick={() => openSettings()} title={`Settings (${MOD},)`}>
          <Icon name="settings" /> Settings <span className="kbd">{MOD},</span>
        </button>
      </div>
    </aside>
  );
}

