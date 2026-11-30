import { memo, useEffect, useMemo, useState } from "react";
import { Icon } from "../icons";
import { act, newSession, openSession, openSettings, renameSession, ui } from "../actions";
import { app, toast, useApp } from "../store";
import type { ProjectView } from "../store";
import type { Project, Section, SessionInfo } from "../types";
import { call, desktop } from "../transport";
import { cx, dayBucket, storage } from "../util";
import { Popover } from "./common";
import { newSection, SectionHeader, sessionDrag, Zone } from "./SidebarSections";

export async function openFolder() {
  let path: string | null = null;
  if (desktop?.pickFolder) path = await desktop.pickFolder().catch(() => null);
  else path = prompt("Open a project folder (absolute path on the machine running Tandem):", "");
  if (!path?.trim()) return;
  try {
    const rec = await call<Project>("projects.open", { path: path.trim() });
    await app.refreshProjects();
    if (rec?.id) app.activate(rec.id);
  } catch (e: any) {
    toast(e.message);
  }
}

function ProjectRow({ p, active, status }: { p: Project; active: boolean; status?: { busy: boolean; approvals: number } }) {
  const [menu, setMenu] = useState<HTMLElement | null>(null);
  return (
    <div className={cx("proj", active && "active")}>
      <button className="proj-main" onClick={() => app.activate(p.id)} title={p.path}>
        <span className="proj-ic">{p.name.slice(0, 1).toUpperCase()}</span>
        <span className="proj-name">{p.name}</span>
        {p.pinned && <Icon name="pin" className="pin-ic" />}
        {status?.approvals ? (
          <span className="badge-count" title={`${status.approvals} waiting for approval`}>
            {status.approvals}
          </span>
        ) : status?.busy ? (
          <span className="busy-dot" title="Working" />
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

const SessionRow = memo(function SessionRow({ s, active, depth, onChanged, sections, drag }: { s: SessionInfo; active: boolean; depth: number; onChanged: (l: SessionInfo[]) => void; sections?: Section[]; drag?: boolean }) {
  const [menu, setMenu] = useState<HTMLElement | null>(null);
  const flag = async (f: { pinned?: boolean; archived?: boolean; section?: string | null }) => {
    setMenu(null);
    const list = await act<SessionInfo[]>("session.flags", { path: s.path, ...f });
    if (list) onChanged(list);
  };
  return (
    <div className={cx("sb-row", active && "active")} style={depth ? { paddingLeft: depth * 14 } : undefined} {...(drag ? sessionDrag(s.path) : {})}>
      <button className={cx("sb-session", active && "active")} onClick={() => openSession(s.path)} title={s.title}>
        {depth > 0 && <span className="child-ic">↳</span>}
        <span className="st">{depth > 0 ? s.title.replace(/^\s*↳\s*/, "") : s.title}</span>
        {s.snippet && <span className="snip">{s.snippet}</span>}
      </button>
      <button className="row-more" aria-label="Session actions" onClick={(e) => setMenu(e.currentTarget)}>
        <Icon name="more" />
      </button>
      {menu && (
        <Popover anchor={menu} onClose={() => setMenu(null)} width={200} align="right" className="menu-pop">
          <button
            className="pop-i"
            onClick={async () => {
              setMenu(null);
              const name = prompt("Rename session", s.name || s.title);
              if (!name?.trim()) return;
              await renameSession(name.trim(), active ? undefined : s.path);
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
        </Popover>
      )}
    </div>
  );
});

function Sessions({ view }: { view: ProjectView }) {
  const [list, setList] = useState<SessionInfo[]>([]);
  const [sections, setSections] = useState<Section[]>([]);
  const [closed, setClosed] = useState<string[]>(() => storage.get("sidebar.closedSections", []));
  const [query, setQuery] = useState("");
  const [showArchived, setShowArchived] = useState(false);
  const [loading, setLoading] = useState(false);
  const pid = view.id;
  const cur = view.state?.sessionFile;

  useEffect(() => {
    if (!pid) return;
    let cancelled = false;
    const t = setTimeout(
      async () => {
        setLoading(true);
        try {
          const [r, secs] = await Promise.all([
            call<SessionInfo[]>("sessions.list", { projectId: pid, query: query.trim() || undefined }),
            call<Section[]>("sections.list", { projectId: pid }).catch(() => []),
          ]);
          if (!cancelled) {
            setList(Array.isArray(r) ? r : []);
            setSections(Array.isArray(secs) ? secs : []);
          }
        } catch {
          if (!cancelled) setList([]);
        }
        if (!cancelled) setLoading(false);
      },
      query ? 200 : 120,
    );
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [pid, query, view.sessionsVersion, cur]);

  const { rows, secRows, archivedCount } = useMemo(() => {
    const visible = list.filter((s) => s.messages > 0 || s.path === cur);
    const archivedCount = visible.filter((s) => s.archived).length;
    const shown = visible.filter((s) => showArchived || !s.archived || s.path === cur);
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
    const pinned = roots.filter((s) => s.pinned);
    if (pinned.length && !query) {
      rows.push({ kind: "h", label: "Pinned" });
      for (const s of pinned) walk(s, 0, seen);
    }
    const secRows = new Map<string, Row[]>(sections.map((x) => [x.id, []]));
    for (const s of roots) if (!query && !s.pinned && !s.archived && s.section && secRows.has(s.section)) walk(s, 0, seen, secRows.get(s.section));
    let last = "";
    for (const s of roots) {
      if (seen.has(s.path) || (s.pinned && !query)) continue;
      const b = query ? "Results" : s.archived ? "Archived" : dayBucket(s.modified || s.created || 0);
      if (b !== last) rows.push({ kind: "h", label: b }), (last = b);
      walk(s, 0, seen);
    }
    return { rows, secRows, archivedCount };
  }, [list, sections, cur, showArchived, query]);

  const toggle = (id: string) =>
    setClosed((c) => {
      const next = c.includes(id) ? c.filter((x) => x !== id) : [...c, id];
      storage.set("sidebar.closedSections", next);
      return next;
    });
  const renderRow = (r: (typeof rows)[number]) =>
    r.kind === "h" ? (
      <div key={"h" + r.label} className="sb-group">
        {r.label}
      </div>
    ) : (
      <SessionRow key={r.s.path} s={r.s} active={r.s.path === cur} depth={r.depth} onChanged={setList} sections={r.depth ? undefined : sections} drag={!r.depth && !query} />
    );
  const zone = { sections, onMoved: setList, onSections: setSections };

  return (
    <>
      <div className="sb-search">
        <Icon name="search" />
        <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search sessions" autoComplete="off" spellCheck={false} aria-label="Search sessions" />
        {query && (
          <button className="clear" onClick={() => setQuery("")} aria-label="Clear search">
            <Icon name="x" />
          </button>
        )}
      </div>
      <div className="sb-sessions">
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
          {rows.length === 0 && (!sections.length || query) && <div className="sb-empty">{loading ? "Loading…" : query ? "No matching sessions" : "Your sessions will appear here"}</div>}
          {rows.map(renderRow)}
        </Zone>
        {archivedCount > 0 && !query && (
          <button className="sb-toggle" onClick={() => setShowArchived((a) => !a)}>
            <Icon name="archive" />
            {showArchived ? "Hide archived" : `Show archived (${archivedCount})`}
          </button>
        )}
      </div>
    </>
  );
}

export function Sidebar({ view, onCollapse }: { view: ProjectView; onCollapse: () => void }) {
  const { projects, activeId, status } = useApp();
  const st = view.state;
  const [projOpen, setProjOpen] = useState(true);
  return (
    <aside className="sidebar" aria-label="Projects and sessions">
      <div className="sb-top">
        <div className="brand">
          <span className="mark-tile">
            <Icon name="spark" className="spark" />
          </span>
          Tandem
        </div>
        <div className="grow" />
        <button className="icon-btn" onClick={() => ui({ t: "palette" })} title="Command palette (⌘K)" aria-label="Command palette">
          <Icon name="search" />
        </button>
        <button className="icon-btn" onClick={onCollapse} title="Close sidebar (⌘B)" aria-label="Close sidebar">
          <Icon name="panel" />
        </button>
      </div>
      <div className="sb-actions">
        <button className="sb-item primary" onClick={() => newSession()}>
          <span className="plus">
            <Icon name="plus" />
          </span>
          New session<span className="kbd">⌘⇧O</span>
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
            {projects.length === 0 && <div className="sb-empty">No projects yet</div>}
            {projects.map((p) => (
              <ProjectRow key={p.id} p={p} active={p.id === activeId} status={status[p.id]} />
            ))}
            <button className="sb-item subtle" onClick={openFolder}>
              <Icon name="folderPlus" /> Open folder…
            </button>
          </div>
        )}
        <div className="sb-section">
          <span className="sb-sec-h static">Sessions{st?.project ? <span className="faint"> · {st.project}</span> : null}</span>
          {view.id && (
            <button className="icon-btn sm" title="New section" aria-label="New section" onClick={newSection}>
              <Icon name="plus" />
            </button>
          )}
        </div>
        {view.id && <Sessions view={view} />}
      </div>
      <div className="sb-foot">
        <button className="foot-btn" onClick={() => openSettings()} title="Settings (⌘,)">
          <Icon name="settings" /> Settings <span className="kbd">⌘,</span>
        </button>
      </div>
    </aside>
  );
}

