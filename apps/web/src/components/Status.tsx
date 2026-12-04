import type { ReactNode } from "react";
import { cx } from "../util";

export type StatusTone = "running" | "warn" | "ok" | "err" | "paused" | "idle";

/** Smooth orbital arc spinner used wherever work is actively running. */
export function OrbitalSpinner({
  size = "md",
  className,
  label,
}: {
  size?: "xs" | "sm" | "md" | "lg";
  className?: string;
  label?: string;
}) {
  const sw = size === "xs" ? 2.2 : size === "sm" ? 2 : 1.85;
  return (
    <span
      className={cx("st-spin", `sz-${size}`, className)}
      role={label ? "status" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      title={label}
    >
      <svg viewBox="0 0 16 16">
        <circle className="track" cx="8" cy="8" r="5.8" strokeWidth={sw} />
        <path className="arc" d="M8 2.2a5.8 5.8 0 0 1 5.8 5.8" strokeWidth={sw} />
      </svg>
    </span>
  );
}

/** Compact semantic dot with optional pulsing attention glow or soft halo. */
export function StatusDot({
  tone = "idle",
  pulse,
  halo,
  className,
  title,
}: {
  tone?: StatusTone;
  pulse?: boolean;
  halo?: boolean;
  className?: string;
  title?: string;
}) {
  return (
    <span
      className={cx("st-dot", `t-${tone}`, pulse && "pulse", halo && "halo", className)}
      aria-hidden={title ? undefined : true}
      title={title}
    />
  );
}

function GlyphSvg({ tone }: { tone: Exclude<StatusTone, "running" | "idle"> }) {
  if (tone === "ok") {
    return (
      <svg viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.95" strokeLinecap="round" strokeLinejoin="round">
        <path d="M2.5 6.3 5 8.8 9.5 3.5" />
      </svg>
    );
  }
  if (tone === "err") {
    return (
      <svg viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.95" strokeLinecap="round">
        <path d="M3.2 3.2 8.8 8.8M8.8 3.2 3.2 8.8" />
      </svg>
    );
  }
  if (tone === "warn") {
    return (
      <svg viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.95" strokeLinecap="round">
        <path d="M6 3v3.3" />
        <circle cx="6" cy="8.9" r=".8" fill="currentColor" stroke="none" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round">
      <path d="M4.3 3v6M7.7 3v6" />
    </svg>
  );
}

/** Accessible shape + color status node for timelines, agent rows, and session lists. */
export function StatusGlyph({
  tone,
  size = "md",
  pulse,
  className,
  title,
}: {
  tone: StatusTone;
  size?: "sm" | "md";
  pulse?: boolean;
  className?: string;
  title?: string;
}) {
  if (tone === "running") {
    return (
      <span className={cx("st-glyph t-running", `sz-${size}`, className)} title={title}>
        <OrbitalSpinner size={size === "sm" ? "sm" : "lg"} label={title} />
      </span>
    );
  }
  if (tone === "idle") {
    return <span className={cx("st-glyph t-idle", `sz-${size}`, className)} title={title} aria-hidden={title ? undefined : true} />;
  }
  return (
    <span
      className={cx("st-glyph", `t-${tone}`, `sz-${size}`, pulse && "pulse-ring", className)}
      title={title}
      aria-hidden={title ? undefined : true}
    >
      <GlyphSvg tone={tone} />
    </span>
  );
}

/** Hairline-bordered semantic pill with optional leading micro indicator. */
export function StatusPill({
  tone = "idle",
  icon = "none",
  quiet,
  mono,
  className,
  title,
  children,
}: {
  tone?: StatusTone;
  icon?: "none" | "dot" | "glyph";
  quiet?: boolean;
  mono?: boolean;
  className?: string;
  title?: string;
  children: ReactNode;
}) {
  return (
    <span className={cx("st-pill", quiet ? "quiet" : `t-${tone}`, mono && "mono", className)} title={title}>
      {icon === "dot" && (tone === "running" ? <OrbitalSpinner size="xs" /> : <StatusDot tone={tone} pulse={tone === "warn"} />)}
      {icon === "glyph" &&
        (tone === "running" ? (
          <OrbitalSpinner size="xs" />
        ) : tone === "warn" ? (
          <StatusDot tone="warn" pulse />
        ) : tone !== "idle" ? (
          <GlyphSvg tone={tone} />
        ) : null)}
      <span>{children}</span>
    </span>
  );
}

/** Compact amber attention chip for pending approval counts (sidebar, folder picker). */
export function ApprovalChip({ count, title, className }: { count: number; title?: string; className?: string }) {
  return (
    <span className={cx("st-attn", className)} title={title ?? `${count} waiting for approval`}>
      <StatusDot tone="warn" pulse />
      <span>{count}</span>
    </span>
  );
}
