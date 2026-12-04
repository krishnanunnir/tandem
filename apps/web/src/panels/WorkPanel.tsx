import { Suspense, lazy, useEffect, useRef, useState } from "react";
import { Icon } from "../icons";
import type { ProjectView } from "../store";
import { cx, MOD, storage } from "../util";
import { OrbitalSpinner } from "../components/Status";

const Changes = lazy(() => import("./Changes"));
const Files = lazy(() => import("./Files"));
const Terminal = lazy(() => import("./Terminal"));
const Plan = lazy(() => import("./Plan"));
const Agents = lazy(() => import("./Agents"));

const TABS: [string, string, string][] = [
  ["changes", "Changes", "git"],
  ["files", "Files", "files"],
  ["terminal", "Terminal", "terminal"],
  ["plan", "Plan", "plan"],
  ["agents", "Agents", "users"],
];

const wpClamp = (w: number) => Math.round(Math.min(Math.max(320, innerWidth * 0.62), Math.max(300, w)));

export default function WorkPanel({ view, tab, onTab, onClose }: { view: ProjectView; tab: string; onTab: (t: string) => void; onClose: () => void }) {
  // Resizable: write straight to --wp-w during drag (zero React re-renders per frame), save on release.
  const [width, setWidth] = useState(() => wpClamp(storage.get("panelWidth", 440)));
  const aside = useRef<HTMLElement>(null);
  const drag = useRef<{ x: number; w: number; cur: number } | null>(null);

  const onDown = (e: React.PointerEvent) => {
    e.preventDefault();
    drag.current = { x: e.clientX, w: width, cur: width };
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
    document.body.classList.add("resizing");
  };
  const onMove = (e: React.PointerEvent) => {
    if (!drag.current) return;
    drag.current.cur = wpClamp(drag.current.w + (drag.current.x - e.clientX));
    aside.current?.style.setProperty("--wp-w", drag.current.cur + "px");
  };
  const onUp = () => {
    if (!drag.current) return;
    const w = drag.current.cur;
    drag.current = null;
    document.body.classList.remove("resizing");
    setWidth(w);
    storage.set("panelWidth", w);
  };

  const active = TABS.some((t) => t[0] === tab) ? tab : "changes";
  const agentsBusy = view.agents.some((a) => /run|start|work|pend/i.test(a.status));
  // Tabs stay mounted once visited (hidden when inactive): switching back keeps scroll
  // position, expanded rows and fetched data instead of re-rendering from scratch.
  const [seen, setSeen] = useState<Set<string>>(() => new Set([active]));
  useEffect(() => setSeen((s) => (s.has(active) ? s : new Set(s).add(active))), [active]);
  const runs = view.bashCount;
  const ids = TABS.map((t) => t[0]);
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
    <aside className="wp" ref={aside} style={{ "--wp-w": width + "px" } as React.CSSProperties} aria-label="Work panel">
      <div className="wp-resize" onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={onUp} onDoubleClick={() => (setWidth(440), storage.set("panelWidth", 440))} title="Drag to resize" />
      <div className="wp-tabs" role="tablist" onKeyDown={onKey}>
        {TABS.map(([k, label, icon]) => (
          <button key={k} role="tab" aria-selected={active === k} tabIndex={active === k ? 0 : -1} className={cx("wp-tab", active === k && "on")} onClick={() => onTab(k)} title={label}>
            <Icon name={icon} />
            <span className="lbl">{label}</span>
            {k === "agents" && agentsBusy && <OrbitalSpinner size="xs" label="Agents running" />}
            {k === "terminal" && runs > 0 && <span className="wp-count">{runs > 99 ? "99+" : runs}</span>}
          </button>
        ))}
        <div className="grow" />
        <button className="icon-btn sm" onClick={onClose} title={`Close panel (${MOD}J)`} aria-label="Close work panel">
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
        </Suspense>
      </div>
    </aside>
  );
}
