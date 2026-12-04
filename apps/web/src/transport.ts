/**
 * Transport: Electron preload (`window.harness`) when present, else HTTP
 * (`POST /api/call` + SSE `/api/stream`). Same contract either way; see
 * docs/protocol.md.
 */

import type { WireEvent } from "./types";

export interface DesktopBridge {
  pickFolder(): Promise<string | null>;
  openExternal(url: string): void;
  /** Resolves true when the user clicks the notification. */
  notify(title: string, body: string): Promise<boolean> | void;
  setBadge(n: number): void;
  installUpdate?(): Promise<void>;
  checkUpdate?(): Promise<boolean>;
  getUpdateChannel?(): Promise<string>;
  setUpdateChannel?(channel: string): Promise<string>;
  platform?: string;
}

interface HarnessBridge {
  call(method: string, params?: object): Promise<any>;
  onEvents(cb: (events: WireEvent[]) => void): () => void;
  onMenu?(cb: (action: string) => void): () => void;
  desktop?: DesktopBridge;
}

declare global {
  interface Window {
    harness?: HarnessBridge;
  }
}

export class CallError extends Error {
  code?: string;
  status?: number;
  constructor(message: string, code?: string, status?: number) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

const meta = (name: string) => document.querySelector<HTMLMetaElement>(`meta[name="${name}"]`)?.content ?? "";
const placeholder = (v: string) => /^__HARNESS_[A-Z]+__$/.test(v);

const token = (() => {
  const v = meta("harness-token");
  return placeholder(v) ? "" : v;
})();
export const VERSION = (() => {
  const v = meta("harness-version");
  return placeholder(v) ? "dev" : v;
})();

const bridge: HarnessBridge | undefined = typeof window !== "undefined" ? window.harness : undefined;
export const desktop: DesktopBridge | undefined = bridge?.desktop;
export const onDesktopMenu = (cb: (action: string) => void): (() => void) => bridge?.onMenu?.(cb) ?? (() => {});

/** URL for an inline sandboxed HTML render (served with its own isolated CSP). */
export function htmlRenderUrl(id: string): string {
  const base = `/api/html-render/${encodeURIComponent(id)}`;
  return bridge ? base : `${base}?token=${encodeURIComponent(token)}`;
}

export async function call<T = any>(method: string, params: object = {}): Promise<T> {
  try {
    if (bridge) return (await bridge.call(method, params)) as T;
    const r = await fetch("/api/call", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Harness-Token": token },
      body: JSON.stringify({ method, params }),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new CallError(data.error || `HTTP ${r.status}`, data.code ?? (r.status === 404 ? "not_found" : undefined), r.status);
    return data.result as T;
  } catch (err: any) {
    throw err instanceof CallError ? err : new CallError(String(err?.message ?? err), err?.code);
  }
}

/** Call that resolves to `fallback` instead of throwing (for optional features). */
export async function tryCall<T>(method: string, params: object, fallback: T): Promise<T> {
  try {
    return await call<T>(method, params);
  } catch {
    return fallback;
  }
}

export type ConnState = "connecting" | "open" | "down";
const connListeners = new Set<(s: ConnState) => void>();
export let connState: ConnState = "connecting";
const setConn = (s: ConnState) => {
  connState = s;
  connListeners.forEach((f) => f(s));
};
export const onConn = (f: (s: ConnState) => void) => {
  connListeners.add(f);
  return () => void connListeners.delete(f);
};

/** Subscribe to the event stream. Reconnects with backoff; `hello` marks each (re)open. */
export function connect(onEvents: (events: WireEvent[]) => void): () => void {
  if (bridge) {
    setConn("connecting");
    // The desktop bridge has no stream handshake: send the `hello` ourselves, at start and after a sidecar restart.
    const hello = () =>
      bridge.call("projects.list").then(
        (projects) => {
          setConn("open");
          onEvents([{ t: "hello", projects }]);
        },
        () => setConn("down"),
      );
    void hello();
    return bridge.onEvents((events) => {
      onEvents(events);
      for (const e of events) {
        if (e.t !== "sidecar") continue;
        if (e.state === "ready") void hello();
        else if (e.state === "restarting" || e.state === "starting") setConn("connecting");
        else if (e.state === "failed" || e.state === "stopped") setConn("down");
      }
    });
  }
  let es: EventSource | null = null;
  let closed = false;
  let delay = 500;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const open = () => {
    if (closed) return;
    setConn("connecting");
    es = new EventSource("/api/stream?token=" + encodeURIComponent(token));
    es.onopen = () => {
      delay = 500;
      setConn("open");
    };
    es.onmessage = (m) => {
      let batch: WireEvent[];
      try {
        batch = JSON.parse(m.data);
      } catch {
        return;
      }
      if (Array.isArray(batch)) onEvents(batch);
    };
    es.onerror = () => {
      setConn("down");
      // EventSource retries by itself while CONNECTING; if it gave up, retry with backoff.
      if (es && es.readyState === EventSource.CLOSED) {
        es = null;
        timer = setTimeout(open, delay);
        delay = Math.min(delay * 2, 8000);
      }
    };
  };
  open();
  return () => {
    closed = true;
    clearTimeout(timer);
    es?.close();
  };
}
