/**
 * Small durable JSON store for app state the pi session files don't hold:
 * known projects, per-session flags (pinned / archived), and UI settings.
 * Writes are atomic (temp file + rename) and coalesced.
 */

import fs from "node:fs";
import path from "node:path";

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
}

export interface StoreData {
  version: 1;
  projects: ProjectRecord[];
  sessions: Record<string, SessionFlags>;
  settings: Record<string, unknown>;
}

const EMPTY: StoreData = { version: 1, projects: [], sessions: {}, settings: {} };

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
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  sessionFlags(file: string): SessionFlags {
    return this.data.sessions[file] ?? {};
  }

  setSessionFlags(file: string, flags: SessionFlags) {
    const next = { ...this.sessionFlags(file), ...flags };
    if (!next.pinned) delete next.pinned;
    if (!next.archived) delete next.archived;
    if (Object.keys(next).length) this.data.sessions[file] = next;
    else delete this.data.sessions[file];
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
