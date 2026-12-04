import { useEffect, useMemo, useRef, useState } from "react";
import { Icon } from "../icons";
import { act, applyState, loadModels, newSession, openSession, openSettings, sendText, ui } from "../actions";
import { app } from "../store";
import type { ModelsList, SessionInfo, State } from "../types";
import { call } from "../transport";
import { toggleTheme } from "../theme";
import { cx, fuzzyScore, MOD } from "../util";
import { Modal } from "./common";
import { COMMANDS } from "./Composer";
import { openFolder } from "./Sidebar";
import { SETTINGS_TABS } from "../settings/tabs";

interface Entry {
  id: string;
  group: string;
  icon: string;
  title: string;
  sub?: string;
  run: () => void;
}

export default function Palette({ onClose }: { onClose: () => void }) {
  const [q, setQ] = useState("");
  const [sel, setSel] = useState(0);
  const [sessions, setSessions] = useState<SessionInfo[]>([]);
  const [models, setModels] = useState<ModelsList | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const pid = app.projectOf(app.v.activeId);

  useEffect(() => {
    // The newest sessions only: listing all of them would parse every session file in the project.
    if (pid) call<{ sessions: SessionInfo[] }>("sessions.list", { projectId: pid, limit: 100 }).then((r) => setSessions(Array.isArray(r?.sessions) ? r.sessions : []), () => {});
    loadModels().then(setModels);
  }, [pid]);

  const entries = useMemo<Entry[]>(() => {
    const out: Entry[] = [
      { id: "a:new", group: "Actions", icon: "plus", title: "New session", sub: `${MOD}⇧O`, run: () => newSession() },
      { id: "a:branch", group: "Actions", icon: "branch", title: "Switch branch or PR…", run: () => ui({ t: "branch" }) },
      { id: "a:open", group: "Actions", icon: "folderPlus", title: "Open folder…", sub: `${MOD}O`, run: () => openFolder() },
      { id: "a:theme", group: "Actions", icon: "moon", title: "Toggle light / dark theme", run: () => toggleTheme() },
      { id: "a:sidebar", group: "Actions", icon: "panel", title: "Toggle sidebar", sub: `${MOD}B`, run: () => ui({ t: "sidebar" }) },
      ...["changes", "files", "terminal", "plan", "agents"].map((t) => ({
        id: "w:" + t,
        group: "Work panel",
        icon: { changes: "git", files: "files", terminal: "terminal", plan: "plan", agents: "users" }[t]!,
        title: `Open ${t[0].toUpperCase() + t.slice(1)}`,
        run: () => ui({ t: "workpanel", tab: t }),
      })),
      ...COMMANDS.map((c) => ({ id: "c:" + c.cmd, group: "Commands", icon: "command", title: c.cmd, sub: c.desc, run: () => c.run("") })),
    ];
    const extCommands = app.active?.getSnapshot().state?.commands ?? [];
    const builtIn = new Set(COMMANDS.map((c) => c.cmd));
    for (const c of extCommands) {
      const cmd = "/" + c.name;
      if (builtIn.has(cmd)) continue;
      out.push({
        id: "ec:" + c.source + ":" + c.name,
        group: c.source === "extension" ? "Extension commands" : "Prompt templates",
        icon: c.source === "extension" ? "puzzle" : "book",
        title: cmd,
        sub: c.description || undefined,
        run: () => sendText(cmd),
      });
    }
    for (const p of app.v.projects) out.push({ id: "p:" + p.id, group: "Projects", icon: "folder", title: p.name, sub: p.path, run: () => app.activate(p.id) });
    for (const s of sessions.filter((s) => s.messages > 0 && s.kind !== "agent")) out.push({ id: "s:" + s.path, group: "Sessions", icon: "book", title: s.title, sub: s.archived ? "archived" : undefined, run: () => openSession(s.path) });
    for (const m of (models?.models ?? []).filter((m) => m.available))
      out.push({
        id: "m:" + m.provider + "/" + m.id,
        group: "Models",
        icon: "brain",
        title: m.name,
        sub: m.provider,
        run: async () => {
          const st = await act<State>("model.set", { provider: m.provider, id: m.id }, `Model: ${m.name}`);
          if (st) applyState(st);
        },
      });
    for (const [k, label, icon] of SETTINGS_TABS) out.push({ id: "t:" + k, group: "Settings", icon, title: `Settings: ${label}`, run: () => openSettings(k) });
    return out;
  }, [sessions, models]);

  const results = useMemo(() => {
    if (!q.trim()) return entries.filter((e) => e.group !== "Models" && e.group !== "Commands").slice(0, 60);
    return entries
      .map((e) => ({ e, s: Math.min(...[fuzzyScore(e.title, q), e.sub ? fuzzyScore(e.sub, q) + 5 : -1].map((x) => (x < 0 ? 999 : x))) }))
      .filter((x) => x.s < 999)
      .sort((a, b) => a.s - b.s)
      .slice(0, 60)
      .map((x) => x.e);
  }, [entries, q]);

  useEffect(() => {
    list.current?.querySelector(".sel")?.scrollIntoView({ block: "nearest" });
  }, [sel]);

  const run = (e?: Entry) => {
    if (!e) return;
    onClose();
    setTimeout(e.run, 0);
  };

  let last = "";
  return (
    <Modal onClose={onClose} className="palette" label="Command palette">
      <div className="pal-search">
        <Icon name="search" />
        <input
          autoFocus
          value={q}
          placeholder="Search commands, sessions, projects, models, settings…"
          spellCheck={false}
          onChange={(e) => (setQ(e.target.value), setSel(0))}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") (e.preventDefault(), setSel((s) => Math.min(s + 1, results.length - 1)));
            if (e.key === "ArrowUp") (e.preventDefault(), setSel((s) => Math.max(s - 1, 0)));
            if (e.key === "Enter") (e.preventDefault(), run(results[sel]));
          }}
        />
        <span className="kbd">esc</span>
      </div>
      <div className="pal-list" ref={list} role="listbox">
        {!results.length && <div className="sb-empty">Nothing matches “{q}”</div>}
        {results.map((e, i) => {
          const head = e.group !== last ? <div className="pop-h" key={"h" + e.group}>{e.group}</div> : null;
          last = e.group;
          return [
            head,
            <button key={e.id} className={cx("pop-i", i === sel && "sel")} onMouseMove={() => sel !== i && setSel(i)} onClick={() => run(e)} role="option" aria-selected={i === sel}>
              <Icon name={e.icon} className="pal-ic" />
              <span className="txt">{e.title}</span>
              {e.sub && <span className="sub">{e.sub}</span>}
            </button>,
          ];
        })}
      </div>
    </Modal>
  );
}
