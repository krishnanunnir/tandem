/** User sections in the sidebar: headers, drop zones and drag and drop (native HTML5). */
import { useState } from "react";
import type { DragEvent, ReactNode } from "react";
import { Icon } from "../icons";
import { projectAct } from "../actions";
import type { Section, SessionInfo } from "../types";
import { cx } from "../util";
import { askConfirm, askText, Popover } from "./common";
import { TitleInput } from "./Topbar";

export const SESSION_MIME = "application/x-tandem-session";
const SECTION_MIME = "application/x-tandem-section";

/** Ask for a name and create a section in the target (or active) project; resolves to the new list. */
export async function newSection(projectId?: string): Promise<Section[] | null> {
  const name = await askText("New section");
  if (!name?.trim()) return null;
  return projectAct<Section[]>("sections.create", { name: name.trim() }, undefined, projectId);
}

/** Props that make a session row draggable onto a section. */
export const sessionDrag = (path: string) => ({
  draggable: true,
  onDragStart: (e: DragEvent) => {
    e.dataTransfer.setData(SESSION_MIME, path);
    e.dataTransfer.effectAllowed = "move";
  },
});

type Drop = "into" | "before" | "after" | null;

/**
 * A drop target: one user section (header + its sessions), the Pinned group
 * (`pinned`), or the date groups when `section` is null. Sessions dropped here
 * move into it (and out of Pinned); section headers dropped on another section reorder.
 */
export function Zone({ projectId, section, pinned, sections, onMoved, onSections, limit, className, children }: {
  projectId?: string;
  section: Section | null;
  pinned?: boolean;
  sections: Section[];
  onMoved: (l: SessionInfo[]) => void;
  onSections: (l: Section[]) => void;
  limit: number;
  className?: string;
  children: ReactNode;
}) {
  const [drop, setDrop] = useState<Drop>(null);
  const where = (e: DragEvent): Drop => {
    const types = e.dataTransfer.types;
    if (types.includes(SESSION_MIME)) return "into";
    if (!section || !types.includes(SECTION_MIME)) return null;
    const r = e.currentTarget.getBoundingClientRect();
    return e.clientY < r.top + r.height / 2 ? "before" : "after";
  };
  return (
    <div
      className={cx("sb-zone", className, drop && "drop-" + drop)}
      onDragOver={(e) => {
        const d = where(e);
        if (!d) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
        if (d !== drop) setDrop(d);
      }}
      onDragLeave={(e) => !e.currentTarget.contains(e.relatedTarget as Node) && setDrop(null)}
      onDrop={async (e) => {
        const d = where(e);
        setDrop(null);
        if (!d) return;
        e.preventDefault();
        const path = e.dataTransfer.getData(SESSION_MIME);
        if (path) {
          const l = await projectAct<SessionInfo[]>("session.flags", pinned ? { path, limit, pinned: true } : { path, limit, section: section?.id ?? null, pinned: false }, undefined, projectId);
          if (l) onMoved(l);
          return;
        }
        const id = e.dataTransfer.getData(SECTION_MIME);
        if (!section || !id || id === section.id) return;
        const ids = sections.map((x) => x.id).filter((x) => x !== id);
        ids.splice(ids.indexOf(section.id) + (d === "after" ? 1 : 0), 0, id);
        const l = await projectAct<Section[]>("sections.reorder", { ids }, undefined, projectId);
        if (l) onSections(l);
      }}
    >
      {children}
    </div>
  );
}

export function SectionHeader({ projectId, sec, sections, count, open, onToggle, onSections }: {
  projectId?: string;
  sec: Section;
  sections: Section[];
  count: number;
  open: boolean;
  onToggle: () => void;
  onSections: (l: Section[]) => void;
}) {
  const [menu, setMenu] = useState<HTMLElement | null>(null);
  const [editing, setEditing] = useState(false);
  const i = sections.findIndex((x) => x.id === sec.id);
  const run = async (method: string, params: object) => {
    setMenu(null);
    const l = await projectAct<Section[]>(method, params, undefined, projectId);
    if (l) onSections(l);
  };
  const move = (by: number) => {
    const ids = sections.map((x) => x.id);
    ids.splice(i, 1);
    ids.splice(i + by, 0, sec.id);
    run("sections.reorder", { ids });
  };
  return (
    <div
      className="sb-row sb-sec-row"
      onContextMenu={(e) => {
        e.preventDefault();
        setMenu(e.currentTarget.querySelector<HTMLElement>(".row-more"));
      }}
      draggable={!editing}
      onDragStart={(e) => {
        e.dataTransfer.setData(SECTION_MIME, sec.id);
        e.dataTransfer.effectAllowed = "move";
      }}
    >
      {editing ? (
        <TitleInput
          className="sb-rename"
          placeholder="Section name"
          initial={sec.name}
          onDone={(v) => {
            setEditing(false);
            if (v && v !== sec.name) run("sections.rename", { id: sec.id, name: v });
          }}
        />
      ) : (
        <button className="sb-sec-name" onClick={onToggle} onDoubleClick={() => setEditing(true)} aria-expanded={open} title={`${sec.name}\nDouble-click to rename`}>
          <Icon name="chev" className={cx("chev", open && "open")} />
          <span className="st">{sec.name}</span>
          {count > 0 && <span className="n">{count}</span>}
        </button>
      )}
      <button className="row-more" aria-label={`Section actions for ${sec.name}`} onClick={(e) => setMenu(e.currentTarget)}>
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
          {i > 0 && (
            <button className="pop-i" onClick={() => move(-1)}>
              <Icon name="up" />
              <span>Move up</span>
            </button>
          )}
          {i < sections.length - 1 && (
            <button className="pop-i" onClick={() => move(1)}>
              <Icon name="down" />
              <span>Move down</span>
            </button>
          )}
          <button
            className="pop-i danger"
            onClick={async () => {
              setMenu(null);
              const ok = await askConfirm({
                title: `Delete “${sec.name}”?`,
                body: "Its sessions will stay intact and move back to the main list.",
                confirmLabel: "Delete section",
                tone: "danger",
                icon: "trash",
              });
              if (ok) run("sections.delete", { id: sec.id });
            }}
          >
            <Icon name="trash" />
            <span>Delete section</span>
          </button>
        </Popover>
      )}
    </div>
  );
}
