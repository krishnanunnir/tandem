/**
 * Small durable JSON store for app state the pi session files don't hold:
 * known projects, per-session flags (pinned / archived / section), user
 * sidebar sections per project, and UI settings.
 * Writes are atomic (temp file + rename) and coalesced.
 */

import fs from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "./fsutil.ts";

export interface ProjectRecord {
  id: string;
  path: string;
  name: string;
  pinned?: boolean;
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

  constructor(file: string) {
    this.file = file;
    this.data = structuredClone(EMPTY);
    try {
      const raw = JSON.parse(fs.readFileSync(file, "utf8"));
      if (raw && typeof raw === "object") {
        this.data = {
          version: 1,
          projects: Array.isArray(raw.projects) ? raw.projects : [],
          sessions: raw.sessions && typeof raw.sessions === "object" ? raw.sessions : {},
          sections: raw.sections && typeof raw.sections === "object" ? raw.sections : {},
          settings: raw.settings && typeof raw.settings === "object" ? raw.settings : {},
        };
      }
    } catch {
      /* first run */
    }
  }

  save() {
    if (this.timer) return;
    this.timer = setTimeout(() => this.flush(), 50);
  }

  flush() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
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
