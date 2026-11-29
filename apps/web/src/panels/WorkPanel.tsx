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
  const plugin = panels.find((p) => p.id === active);

  return (
    <aside className="wp" style={{ "--wp-w": width + "px" } as React.CSSProperties} aria-label="Work panel">
      <div className="wp-resize" onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={onUp} onDoubleClick={() => (setWidth(440), storage.set("panelWidth", 440))} title="Drag to resize" />
      <div className="wp-tabs" role="tablist">
        {TABS.map(([k, label, icon]) => (
          <button key={k} role="tab" aria-selected={active === k} className={cx("wp-tab", active === k && "on")} onClick={() => onTab(k)} title={label}>
            <Icon name={icon} />
            <span className="lbl">{label}</span>
            {k === "agents" && agentsBusy && <span className="busy-dot" />}
          </button>
        ))}
        {panels.map((p) => (
          <button key={p.id} role="tab" aria-selected={active === p.id} className={cx("wp-tab", active === p.id && "on")} onClick={() => onTab(p.id)} title={`${p.title} (${p.plugin})`}>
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
          {active === "changes" && <Changes view={view} />}
          {active === "files" && <Files view={view} />}
          {active === "terminal" && <Terminal view={view} />}
          {active === "plan" && <Plan view={view} />}
          {active === "agents" && <Agents view={view} />}
          {plugin && <PluginPanel key={plugin.id} title={plugin.title} pluginId={plugin.pluginId} panelId={plugin.panelId} />}
        </Suspense>
      </div>
    </aside>
  );
}
