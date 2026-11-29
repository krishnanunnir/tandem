import { useEffect, useMemo, useRef, useState } from "react";
import { useBusBridge } from "../components/Widgets";
import { call, isUnavailable } from "../transport";
import { resolved } from "../theme";

/**
 * Plugin panels render in a sandboxed iframe via srcdoc: scripts may run, but
 * without allow-same-origin they can't read the token, storage or the parent DOM.
 */
export default function PluginPanel({ title, pluginId, panelId }: { title: string; pluginId: string; panelId: string }) {
  const [html, setHtml] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  useBusBridge(frame, `panel:${pluginId}:${panelId}`);
  useEffect(() => {
    call<{ content: string }>("plugins.asset", { id: pluginId, kind: "panel", name: panelId })
      .then((r) => setHtml(r?.content ?? ""))
      .catch((e) => setError(isUnavailable(e) ? "Plugin panels aren't available in this backend." : e.message));
  }, [pluginId, panelId]);
  const doc = useMemo(() => {
    if (html == null) return "";
    const dark = resolved() === "dark";
    const base = `<meta name="color-scheme" content="${dark ? "dark" : "light"}"><style>body{margin:0;padding:14px;font:14px/1.5 ui-sans-serif,-apple-system,"Segoe UI",sans-serif;background:${dark ? "#262624" : "#faf9f5"};color:${dark ? "#faf9f5" : "#141413"}}</style>`;
    return /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, (m) => m + base) : base + html;
  }, [html]);
  if (error) return <div className="wp-empty">{error}</div>;
  if (html == null) return <div className="wp-empty">Loading…</div>;
  if (!html) return <div className="wp-empty">This plugin panel has no content.</div>;
  return <iframe ref={frame} className="plugin-frame" title={title} sandbox="allow-scripts" srcDoc={doc} referrerPolicy="no-referrer" />;
}
