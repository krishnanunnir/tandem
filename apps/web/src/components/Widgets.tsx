import { useEffect, useMemo, useRef, useState } from "react";
import { onUi } from "../actions";
import { Icon } from "../icons";
import { app, toast } from "../store";
import { resolved } from "../theme";
import { call } from "../transport";

/**
 * Message-bus bridge for sandboxed plugin iframes (panels and widgets).
 * The frame posts {type:"harness.subscribe", topics} and {type:"harness.publish", topic, data};
 * matching bus events are relayed back as {type:"harness.bus", topic, data}.
 * Frames have no same-origin access, so this is the only channel they get.
 */
export function useBusBridge(frame: React.RefObject<HTMLIFrameElement | null>, source: string) {
  useEffect(() => {
    let topics = new Set<string>();
    const onMessage = (e: MessageEvent) => {
      if (!frame.current || e.source !== frame.current.contentWindow) return;
      const m = e.data ?? {};
      if (m.type === "harness.subscribe" && Array.isArray(m.topics)) topics = new Set(m.topics.map(String).slice(0, 50));
      else if (m.type === "harness.publish" && typeof m.topic === "string") {
        call("bus.publish", { topic: m.topic, data: m.data, from: source }).catch((err: any) => toast(err.message));
      }
    };
    addEventListener("message", onMessage);
    const off = app.on("bus", (ev: any) => {
      if (!topics.has(ev.topic) && !topics.has("*")) return;
      frame.current?.contentWindow?.postMessage({ type: "harness.bus", topic: ev.topic, data: ev.data, from: ev.from }, "*");
    });
    return () => {
      removeEventListener("message", onMessage);
      off();
    };
  }, [source]);
}

export function frameDoc(html: string) {
  const dark = resolved() === "dark";
  const base = `<meta name="color-scheme" content="${dark ? "dark" : "light"}"><style>body{margin:0;font:14px/1.5 ui-sans-serif,-apple-system,"Segoe UI",sans-serif;background:${dark ? "#30302e" : "#ffffff"};color:${dark ? "#faf9f5" : "#141413"}}</style>`;
  return /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, (m) => m + base) : base + html;
}

interface Open {
  key: string;
  pluginId: string;
  widgetId: string;
  title: string;
  w: number;
  h: number;
  x: number;
  y: number;
}

function Widget({ w, onClose, onMove, z, onFocus }: { w: Open; onClose: () => void; onMove: (x: number, y: number) => void; z: number; onFocus: () => void }) {
  const [html, setHtml] = useState<string | null>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  useBusBridge(frame, `widget:${w.pluginId}:${w.widgetId}`);
  useEffect(() => {
    call<{ content: string }>("plugins.asset", { id: w.pluginId, kind: "widget", name: w.widgetId })
      .then((r) => setHtml(r?.content ?? ""))
      .catch((e: any) => (toast(e.message), onClose()));
  }, [w.pluginId, w.widgetId]);
  const doc = useMemo(() => (html == null ? "" : frameDoc(html)), [html]);
  const drag = (e: React.PointerEvent) => {
    onFocus();
    const sx = e.clientX - w.x;
    const sy = e.clientY - w.y;
    const el = e.currentTarget as HTMLElement;
    el.setPointerCapture(e.pointerId);
    const move = (ev: PointerEvent) => onMove(Math.min(Math.max(ev.clientX - sx, 0), innerWidth - 80), Math.min(Math.max(ev.clientY - sy, 0), innerHeight - 40));
    const up = () => (el.removeEventListener("pointermove", move), el.removeEventListener("pointerup", up));
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
  };
  return (
    <div className="widget" style={{ left: w.x, top: w.y, width: w.w, zIndex: 35 + z }} onPointerDown={onFocus}>
      <div className="widget-head" onPointerDown={drag}>
        <span className="t">{w.title}</span>
        <button className="icon-btn" aria-label="Close widget" onPointerDown={(e) => e.stopPropagation()} onClick={onClose}>
          <Icon name="x" />
        </button>
      </div>
      {html == null ? <div className="wp-empty">Loading…</div> : <iframe ref={frame} title={w.title} sandbox="allow-scripts" srcDoc={doc} referrerPolicy="no-referrer" style={{ height: w.h }} />}
    </div>
  );
}

/** Floating plugin widgets (contributes.widgets), opened from the command palette. */
export default function Widgets() {
  const [open, setOpen] = useState<Open[]>([]);
  useEffect(
    () =>
      onUi((c: any) => {
        if (c.t !== "widget") return;
        setOpen((all) => {
          const key = `${c.pluginId}:${c.widgetId}`;
          if (all.some((x) => x.key === key)) return [...all.filter((x) => x.key !== key), all.find((x) => x.key === key)!];
          const w = Math.min(c.width || 280, innerWidth - 32);
          const h = Math.min(c.height || 200, innerHeight - 120);
          return [...all, { key, pluginId: c.pluginId, widgetId: c.widgetId, title: c.title, w, h, x: Math.max(16, innerWidth - w - 40 - all.length * 24), y: 80 + all.length * 24 }];
        });
      }),
    [],
  );
  useEffect(() => app.on("plugins", () => setOpen([])), []);
  return (
    <>
      {open.map((w, i) => (
        <Widget
          key={w.key}
          w={w}
          z={i}
          onFocus={() => setOpen((all) => (all[all.length - 1]?.key === w.key ? all : [...all.filter((x) => x.key !== w.key), w]))}
          onClose={() => setOpen((all) => all.filter((x) => x.key !== w.key))}
          onMove={(x, y) => setOpen((all) => all.map((o) => (o.key === w.key ? { ...o, x, y } : o)))}
        />
      ))}
    </>
  );
}
