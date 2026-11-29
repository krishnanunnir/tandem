import { Suspense, lazy, useEffect, useRef, useState } from "react";
import { Icon } from "../icons";
import { app } from "../store";
import type { ProjectView } from "../store";
import type { PluginInfo } from "../types";
import { tryCall } from "../transport";
import { cx, storage } from "../util";

const Changes = lazy(() => import("./Changes"));
const Files = lazy(() => import("./Files"));
const Terminal = lazy(() => import("./Terminal"));
const Plan = lazy(() => import("./Plan"));
const Agents = lazy(() => import("./Agents"));
const PluginPanel = lazy(() => import("./PluginPanel"));

const TABS: [string, string, string][] = [
  ["changes", "Changes", "git"],
  ["files", "Files", "files"],
  ["terminal", "Terminal", "terminal"],
  ["plan", "Plan", "plan"],
  ["agents", "Agents", "users"],
];

type Panel = { id: string; title: string; pluginId: string; panelId: string; plugin: string };

export default function WorkPanel({ view, tab, onTab, onClose }: { view: ProjectView; tab: string; onTab: (t: string) => void; onClose: () => void }) {
  const [width, setWidth] = useState(() => storage.get("panelWidth", 440));
  const [panels, setPanels] = useState<Panel[]>([]);
  const drag = useRef<{ x: number; w: number } | null>(null);

  useEffect(() => {
    const load = () => tryCall<PluginInfo[]>("plugins.list", {}, []).then((list) => {
      const out: Panel[] = [];
      for (const p of Array.isArray(list) ? list : []) {
        if (!p.enabled) continue;
        for (const panel of p.contributes?.panels ?? []) out.push({ id: `plugin:${p.id}:${panel.id}`, title: panel.title || p.name, pluginId: p.id, panelId: panel.id, plugin: p.name });
      }
      setPanels(out);
    });
    load();
    return app.on("plugins", load);
  }, []);

  const onDown = (e: React.PointerEvent) => {
    e.preventDefault();
    drag.current = { x: e.clientX, w: width };
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
    document.body.classList.add("resizing");
  };
  const onMove = (e: React.PointerEvent) => {
    if (!drag.current) return;
    const max = Math.max(320, innerWidth * 0.62);
    setWidth(Math.round(Math.min(max, Math.max(300, drag.current.w + (drag.current.x - e.clientX)))));
  };
  const onUp = () => {
    if (!drag.current) return;
    drag.current = null;
    document.body.classList.remove("resizing");
    storage.set("panelWidth", width);
  };

  const active = TABS.some((t) => t[0] === tab) || panels.some((p) => p.id === tab) ? tab : "changes";
  const agentsBusy = view.agents.some((a) => /run|start|work|pend/i.test(a.status));
  // Tabs stay mounted once visited (hidden when inactive): switching back keeps scroll
  // position, expanded rows and fetched data instead of re-rendering from scratch.
  const [seen, setSeen] = useState<Set<string>>(() => new Set([active]));
  useEffect(() => setSeen((s) => (s.has(active) ? s : new Set(s).add(active))), [active]);
  const runs = view.items.reduce((n, it) => n + (it.kind === "bash" ? 1 : it.kind === "tools" ? it.tools.filter((t) => t.name === "bash").length : 0), 0);
  const ids = [...TABS.map((t) => t[0]), ...panels.map((p) => p.id)];
  const onKey = (e: React.KeyboardEvent) => {
    const i = ids.indexOf(active);
    const next = e.key === "ArrowRight" ? ids[(i + 1) % ids.length] : e.key === "ArrowLeft" ? ids[(i - 1 + ids.length) % ids.length] : e.key === "Home" ? ids[0] : e.key === "End" ? ids[ids.length - 1] : null;
    if (!next) return;
    e.preventDefault();
    const list = e.currentTarget as HTMLElement;
    onTab(next);
    requestAnimationFrame(() => list.querySelector<HTMLElement>('[aria-selected="true"]')?.focus());
  };
  const pane = (id: string, node: React.ReactNode) =>
    seen.has(id) || active === id ? (
      <div key={id} className="wp-pane" role="tabpanel" hidden={active !== id}>
        {node}
      </div>
    ) : null;

  return (
    <aside className="wp" style={{ "--wp-w": width + "px" } as React.CSSProperties} aria-label="Work panel">
      <div className="wp-resize" onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={onUp} onDoubleClick={() => (setWidth(440), storage.set("panelWidth", 440))} title="Drag to resize" />
      <div className="wp-tabs" role="tablist" onKeyDown={onKey}>
        {TABS.map(([k, label, icon]) => (
          <button key={k} role="tab" aria-selected={active === k} tabIndex={active === k ? 0 : -1} className={cx("wp-tab", active === k && "on")} onClick={() => onTab(k)} title={label}>
            <Icon name={icon} />
            <span className="lbl">{label}</span>
            {k === "agents" && agentsBusy && <span className="busy-dot" />}
            {k === "terminal" && runs > 0 && <span className="wp-count">{runs > 99 ? "99+" : runs}</span>}
          </button>
        ))}
        {panels.map((p) => (
          <button key={p.id} role="tab" aria-selected={active === p.id} tabIndex={active === p.id ? 0 : -1} className={cx("wp-tab", active === p.id && "on")} onClick={() => onTab(p.id)} title={`${p.title} (${p.plugin})`}>
            <Icon name="puzzle" />
            <span className="lbl">{p.title}</span>
          </button>
        ))}
        <div className="grow" />
        <button className="icon-btn sm" onClick={onClose} title="Close panel (⌘J)" aria-label="Close work panel">
          <Icon name="x" />
        </button>
      </div>
      <div className="wp-body">
        <Suspense fallback={<div className="wp-empty">Loading…</div>}>
          {pane("changes", <Changes view={view} />)}
          {pane("files", <Files view={view} />)}
          {pane("terminal", <Terminal view={view} />)}
          {pane("plan", <Plan view={view} />)}
          {pane("agents", <Agents view={view} />)}
          {panels.map((p) => pane(p.id, <PluginPanel title={p.title} pluginId={p.pluginId} panelId={p.panelId} />))}
        </Suspense>
      </div>
    </aside>
  );
}
