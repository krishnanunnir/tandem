import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import { Icon } from "../icons";
import { useApp } from "../store";
import { copyText, cx } from "../util";
import { markdown } from "../markdown";

/** Count of open layers (popovers / modals) so global keys can stand back. */
export const layers = { popovers: 0, modals: 0 };

export function Popover({
  anchor,
  onClose,
  width = 320,
  align = "left",
  children,
  className,
}: {
  anchor: HTMLElement | null;
  onClose: () => void;
  width?: number;
  align?: "left" | "right";
  children: ReactNode;
  className?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  useLayoutEffect(() => {
    const box = ref.current;
    if (!box || !anchor) return;
    const place = () => {
      const r = anchor.getBoundingClientRect();
      const w = box.offsetWidth;
      const h = box.offsetHeight;
      let left = align === "right" ? r.right - w : r.left;
      left = Math.max(12, Math.min(left, innerWidth - w - 12));
      let top = r.top - h - 8;
      if (top < 12) top = Math.max(12, Math.min(r.bottom + 8, innerHeight - h - 12));
      setPos({ left, top });
    };
    place();
    const ro = new ResizeObserver(place);
    ro.observe(box);
    return () => ro.disconnect();
  }, [anchor, align]);
  useEffect(() => {
    layers.popovers++;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (ref.current && !ref.current.contains(t) && !anchor?.contains(t)) onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        e.preventDefault();
        onClose();
      }
    };
    const id = setTimeout(() => document.addEventListener("mousedown", onDown), 0);
    document.addEventListener("keydown", onKey, true);
    return () => {
      layers.popovers--;
      clearTimeout(id);
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [anchor, onClose]);
  return createPortal(
    <div
      ref={ref}
      className={cx("pop", className)}
      style={{ width: Math.min(width, innerWidth - 24), position: "fixed", left: pos?.left ?? -9999, top: pos?.top ?? -9999 }}
    >
      {children}
    </div>,
    document.body,
  );
}

export function Modal({ onClose, children, className, label }: { onClose: () => void; children: ReactNode; className?: string; label?: string }) {
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    layers.modals++;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && layers.popovers === 0) {
        e.stopPropagation();
        closeRef.current();
      }
    };
    document.addEventListener("keydown", onKey, true);
    return () => {
      layers.modals--;
      document.removeEventListener("keydown", onKey, true);
    };
  }, []);
  return createPortal(
    <div className="scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={cx("modal", className)} role="dialog" aria-modal="true" aria-label={label}>
        {children}
      </div>
    </div>,
    document.body,
  );
}

export function TextModal({ title, text, onClose }: { title: string; text: string; onClose: () => void }) {
  return (
    <Modal onClose={onClose} label={title}>
      <h2>{title}</h2>
      <div className="md" style={{ marginTop: 12, maxHeight: "60vh", overflow: "auto" }} dangerouslySetInnerHTML={{ __html: markdown(text || "") }} />
      <div className="close-row">
        <button className="btn" onClick={onClose}>
          Done
        </button>
      </div>
    </Modal>
  );
}

export function Toasts() {
  const { toasts } = useApp();
  if (!toasts.length) return null;
  return (
    <div className="toasts" role="status" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} className="toast">
          {t.text}
        </div>
      ))}
    </div>
  );
}

export function CopyButton({ text, label = true, className = "copy-btn", title }: { text: string | (() => string); label?: boolean; className?: string; title?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      className={className}
      title={title ?? "Copy"}
      onClick={(e) => {
        e.stopPropagation();
        copyText(typeof text === "function" ? text() : text);
        setDone(true);
        setTimeout(() => setDone(false), 1400);
      }}
    >
      <Icon name={done ? "check" : "copy"} />
      {label && (done ? "Copied" : "Copy")}
    </button>
  );
}

export function Switch({ on, onClick, disabled, label }: { on: boolean; onClick: () => void; disabled?: boolean; label?: string }) {
  return <button className={cx("switch", on && "on")} role="switch" aria-checked={on} aria-label={label} disabled={disabled} onClick={onClick} />;
}

export function Empty({ icon, title, children }: { icon?: string; title: string; children?: ReactNode }) {
  return (
    <div className="empty-state">
      {icon && <Icon name={icon} />}
      <div className="t">{title}</div>
      {children && <div className="d">{children}</div>}
    </div>
  );
}

export function Spinner() {
  return <Icon name="spark" className="spin-spark" />;
}
