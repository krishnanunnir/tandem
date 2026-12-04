/**
 * Inline sandboxed HTML visual renderer (inspired by T3 Code's html_render):
 * - Runs in an opaque-origin iframe (`sandbox="allow-scripts allow-forms"`, never allow-same-origin).
 * - Syncs Tandem's light/dark CSS tokens into the frame on load and live on theme change.
 * - Auto-fits height via postMessage from the injected ResizeObserver bootstrap.
 * - Hover reveals a top-right expand button for fullscreen viewing.
 */

import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Icon } from "../icons";
import type { HtmlRenderRef } from "../steps";
import { useTheme } from "../theme";
import { desktop, htmlRenderUrl } from "../transport";
import { cx } from "../util";
import { layers } from "./common";
import { openLightbox, type LightboxImage } from "./Lightbox";

const MIN_H = 80;
const MAX_FIT_H = 20_000;
const MAX_CACHE = 200;

const measuredHeights = new Map<string, number>();
function rememberHeight(id: string, h: number) {
  measuredHeights.delete(id);
  measuredHeights.set(id, h);
  if (measuredHeights.size > MAX_CACHE) {
    const oldest = measuredHeights.keys().next().value;
    if (oldest !== undefined) measuredHeights.delete(oldest);
  }
}

interface ThemePayload {
  appearance: "light" | "dark";
  vars: Record<string, string>;
}

function buildThemePayload(appearance: "light" | "dark"): ThemePayload {
  const dark = appearance === "dark";
  return {
    appearance,
    vars: dark
      ? {
          "--background": "#1b1a19",
          "--foreground": "#f4f2ef",
          "--muted": "#242321",
          "--muted-foreground": "#a29d97",
          "--card": "#242321",
          "--card-foreground": "#f4f2ef",
          "--popover": "#242321",
          "--popover-foreground": "#f4f2ef",
          "--secondary": "#2a2826",
          "--secondary-foreground": "#d8d4cf",
          "--border": "rgba(245, 243, 240, 0.12)",
          "--ring": "rgba(127, 150, 255, 0.42)",
          "--primary": "#7f96ff",
          "--primary-foreground": "#0f1530",
          "--accent": "#7f96ff",
          "--accent-foreground": "#f4f2ef",
          "--accent-surface": "rgba(127, 150, 255, 0.13)",
          "--destructive": "#f28b7d",
          "--destructive-foreground": "#1b1a19",
          "--destructive-surface": "rgba(242, 139, 125, 0.12)",
          "--warning": "#e2b35c",
          "--warning-foreground": "#1b1a19",
          "--warning-surface": "rgba(226, 179, 92, 0.13)",
          "--success": "#86c98a",
          "--success-foreground": "#1b1a19",
          "--info": "#7f96ff",
          "--info-foreground": "#1b1a19",
          "--code-background": "#141312",
          "--code-foreground": "#d8d4cf",
          "--chart-1": "#7f96ff",
          "--chart-2": "#2dd4bf",
          "--chart-3": "#fbbf24",
          "--chart-4": "#c084fc",
          "--chart-5": "#fb7185",
          "--chart-6": "#a3e635",
          "--radius": "10px",
          "--font-sans": '"Source Sans 3 Variable", "Source Sans 3", -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif',
          "--font-mono": '"JetBrains Mono Variable", "JetBrains Mono", ui-monospace, "SF Mono", Menlo, Consolas, monospace',
        }
      : {
          "--background": "#fbfbf9",
          "--foreground": "#1c1917",
          "--muted": "#f1f0ec",
          "--muted-foreground": "#75706b",
          "--card": "#ffffff",
          "--card-foreground": "#1c1917",
          "--popover": "#ffffff",
          "--popover-foreground": "#1c1917",
          "--secondary": "#f1f0ec",
          "--secondary-foreground": "#3a3633",
          "--border": "rgba(28, 25, 23, 0.11)",
          "--ring": "rgba(59, 91, 219, 0.32)",
          "--primary": "#3b5bdb",
          "--primary-foreground": "#ffffff",
          "--accent": "#3b5bdb",
          "--accent-foreground": "#1c1917",
          "--accent-surface": "rgba(59, 91, 219, 0.09)",
          "--destructive": "#c0392b",
          "--destructive-foreground": "#ffffff",
          "--destructive-surface": "rgba(192, 57, 43, 0.09)",
          "--warning": "#9a6a12",
          "--warning-foreground": "#ffffff",
          "--warning-surface": "rgba(196, 141, 34, 0.13)",
          "--success": "#2f7a3d",
          "--success-foreground": "#ffffff",
          "--info": "#3b5bdb",
          "--info-foreground": "#ffffff",
          "--code-background": "#f6f5f2",
          "--code-foreground": "#3a3633",
          "--chart-1": "#3b5bdb",
          "--chart-2": "#0d9488",
          "--chart-3": "#d97706",
          "--chart-4": "#9333ea",
          "--chart-5": "#e11d48",
          "--chart-6": "#65a30d",
          "--radius": "10px",
          "--font-sans": '"Source Sans 3 Variable", "Source Sans 3", -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif',
          "--font-mono": '"JetBrains Mono Variable", "JetBrains Mono", ui-monospace, "SF Mono", Menlo, Consolas, monospace',
        },
  };
}

function SandboxedFrame({
  renderId,
  title,
  className,
  onHeight,
}: {
  renderId: string;
  title: string;
  className?: string;
  onHeight?: (h: number) => void;
}) {
  const { theme } = useTheme();
  const payload = useMemo(() => buildThemePayload(theme), [theme]);
  const frameRef = useRef<HTMLIFrameElement>(null);
  // Keep the initial URL fixed for the lifetime of the mount so theme changes don't reload the page.
  const [src] = useState(() => `${htmlRenderUrl(renderId)}#tandem-theme=${encodeURIComponent(JSON.stringify(payload))}`);
  const onHeightRef = useRef(onHeight);
  onHeightRef.current = onHeight;

  useEffect(() => {
    frameRef.current?.contentWindow?.postMessage({ type: "tandem:theme", ...payload }, "*");
  }, [payload]);

  useLayoutEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    const onMessage = (ev: MessageEvent) => {
      if (ev.source !== frame.contentWindow) return;
      const d = ev.data;
      if (!d || typeof d !== "object") return;
      if (d.type === "tandem:size" && typeof d.height === "number" && Number.isFinite(d.height) && d.height > 0) {
        onHeightRef.current?.(Math.min(MAX_FIT_H, Math.max(MIN_H, Math.ceil(d.height))));
      } else if (d.type === "tandem:open-link" && typeof d.url === "string" && /^https?:\/\//i.test(d.url)) {
        if (desktop) desktop.openExternal(d.url);
        else window.open(d.url, "_blank", "noopener,noreferrer");
      } else if (d.type === "tandem:open-image" && Array.isArray(d.images)) {
        const imgs: LightboxImage[] = d.images
          .filter((im: any) => im && typeof im.src === "string" && /^(?:https?:\/\/|data:image\/)/i.test(im.src))
          .map((im: any) => ({ src: im.src, name: typeof im.name === "string" && im.name.trim() ? im.name.trim() : "Image" }));
        if (imgs.length) openLightbox(imgs, typeof d.index === "number" ? d.index : 0);
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);

  return (
    <iframe
      ref={frameRef}
      src={src}
      title={title}
      sandbox="allow-scripts allow-forms"
      allow="fullscreen"
      loading="lazy"
      className={cx("html-render-iframe", className)}
      onLoad={() => {
        frameRef.current?.contentWindow?.postMessage({ type: "tandem:theme", ...payload }, "*");
        frameRef.current?.contentWindow?.postMessage({ type: "tandem:measure" }, "*");
      }}
    />
  );
}

function HtmlRenderDialog({ render, onClose }: { render: HtmlRenderRef; onClose: () => void }) {
  useEffect(() => {
    layers.modals++;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      layers.modals--;
      window.removeEventListener("keydown", onKey, true);
    };
  }, [onClose]);

  return (
    <div className="html-dialog-bg" role="dialog" aria-modal="true" aria-label={render.title} onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="html-dialog">
        <div className="html-dialog-head">
          <span className="html-dialog-title">{render.title}</span>
          <button className="html-dialog-close" type="button" title="Close (Esc)" aria-label="Close" onClick={onClose}>
            <Icon name="x" />
          </button>
        </div>
        <div className="html-dialog-body">
          <SandboxedFrame renderId={render.id} title={render.title} className="full" />
        </div>
      </div>
    </div>
  );
}

export const HtmlRenderFrame = memo(function HtmlRenderFrame({ render }: { render: HtmlRenderRef }) {
  const [height, setHeight] = useState<number>(() => measuredHeights.get(render.id) ?? render.height);
  const [expanded, setExpanded] = useState(false);

  return (
    <div className="html-render-wrap turn" style={{ height }}>
      <SandboxedFrame
        renderId={render.id}
        title={render.title}
        onHeight={(h) => {
          rememberHeight(render.id, h);
          setHeight(h);
        }}
      />
      <button
        className="html-render-expand"
        type="button"
        title="Open full screen"
        aria-label="Open full screen"
        onClick={() => setExpanded(true)}
      >
        <Icon name="maximize" />
      </button>
      {expanded && <HtmlRenderDialog render={render} onClose={() => setExpanded(false)} />}
    </div>
  );
});
