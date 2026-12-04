/**
 * Small durable JSON store for app state the pi session files don't hold:
 * known projects, per-session flags (pinned / archived / section), user
 * sidebar sections per project, and UI settings.
 * Writes are atomic (temp file + rename) and coalesced.
 */

import fs from "node:fs";
import { writeFileAtomic } from "./fsutil.ts";

export interface ProjectRecord {
  id: string;
  path: string;
  name: string;
  pinned?: boolean;
  /** Built-in folderless chat workspace ("No folder"). */
  scratch?: boolean;
  lastOpened: number;
}

export interface SessionFlags {
  pinned?: boolean;
  archived?: boolean;
  /** Id of the user section the session is filed under. */
  section?: string;
  /** When the user last unarchived it; auto-archive counts idle time from here, so it doesn't re-archive at once. */
  unarchived?: number;
}

/** A user-made sidebar section; its order is its index in the project's list. */
export interface Section {
  id: string;
  name: string;
}

export interface StoreData {
  version: 1;
  projects: ProjectRecord[];
  sessions: Record<string, SessionFlags>;
  /** Sidebar sections keyed by project root. */
  sections: Record<string, Section[]>;
  settings: Record<string, unknown>;
}

const EMPTY: StoreData = { version: 1, projects: [], sessions: {}, sections: {}, settings: {} };

export class Store {
  readonly file: string;
  data: StoreData;
  private timer: NodeJS.Timeout | null = null;
  private dirty = false;

  constructor(file: string) {
    this.file = file;
    this.data = structuredClone(EMPTY);
    let text: string;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      return; // first run
    }
    let raw: any;
    try {
      raw = JSON.parse(text);
    } catch (err) {
      // Keep the unreadable file (a manual edit, a sync tool) instead of overwriting it on the next save.
      const backup = `${file}.corrupt-${Date.now()}`;
      try {
        fs.renameSync(file, backup);
      } catch {
        /* the next save still replaces it */
      }
      console.error(`[harness] ${file} is not valid JSON (${(err as Error).message}); moved it to ${backup} and started fresh`);
      return;
    }
    const obj = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v);
    if (!obj(raw)) return;
    // Drop malformed entries one by one, so one bad record never breaks every call.
    this.data = {
      version: 1,
      projects: Array.isArray(raw.projects) ? raw.projects.filter((p: any) => obj(p) && typeof p.id === "string" && typeof p.path === "string") : [],
      sessions: obj(raw.sessions) ? Object.fromEntries(Object.entries(raw.sessions).filter(([, v]) => obj(v))) : {},
      sections: obj(raw.sections) ? Object.fromEntries(Object.entries(raw.sections).filter(([, v]) => Array.isArray(v)).map(([k, v]) => [k, (v as any[]).filter((x) => obj(x) && typeof x.id === "string")])) : {},
      settings: obj(raw.settings) ? raw.settings : {},
    };
  }

  save() {
    this.dirty = true;
    if (this.timer) return;
    this.timer = setTimeout(() => this.flush(), 50);
  }

  flush() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (!this.dirty) return;
    this.dirty = false;
    writeFileAtomic(this.file, JSON.stringify(this.data, null, 2));
  }

  sessionFlags(file: string): SessionFlags {
    return this.data.sessions[file] ?? {};
  }

  setSessionFlags(file: string, flags: SessionFlags) {
    // Only fields the caller set change; undefined means "leave as is".
    const next: SessionFlags = { ...this.sessionFlags(file) };
    const was = !!next.archived;
    for (const [k, v] of Object.entries(flags)) if (v !== undefined) (next as any)[k] = v;
    if (was && flags.archived === false) next.unarchived = Date.now();
    if (next.archived) delete next.unarchived;
    if (!next.pinned) delete next.pinned;
    if (!next.archived) delete next.archived;
    if (!next.section) delete next.section;
    if (Object.keys(next).length) this.data.sessions[file] = next;
    else delete this.data.sessions[file];
    this.save();
  }

  sections(project: string): Section[] {
    return this.data.sections[project] ?? [];
  }

  setSections(project: string, list: Section[]) {
    if (list.length) this.data.sections[project] = list;
    else delete this.data.sections[project];
    // Sessions filed under a section that no longer exists go back to the date groups.
    const ids = new Set(Object.values(this.data.sections).flat().map((x) => x.id));
    for (const [file, f] of Object.entries(this.data.sessions)) if (f.section && !ids.has(f.section)) this.setSessionFlags(file, { section: "" });
    this.save();
  }

  setting<T>(key: string, fallback: T): T {
    return (key in this.data.settings ? this.data.settings[key] : fallback) as T;
  }

  setSetting(key: string, value: unknown) {
    if (value === undefined || value === null) delete this.data.settings[key];
    else this.data.settings[key] = value;
    this.save();
  }
}
