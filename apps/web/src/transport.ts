/**
 * Transport: Electron preload (`window.harness`) when present, else HTTP
 * (`POST /api/call` + SSE `/api/stream`). Same contract either way; see
 * docs/protocol.md.
 */

import type { WireEvent } from "./types";
import { storage } from "./util";

export interface DesktopBridge {
  pickFolder(): Promise<string | null>;
  openExternal(url: string): void;
  notify(title: string, body: string): void;
  setBadge(n: number): void;
  platform?: string;
}

interface HarnessBridge {
  call(method: string, params?: object): Promise<any>;
  onEvents(cb: (events: WireEvent[]) => void): () => void;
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

const pageToken = (() => {
  const v = meta("harness-token");
  return placeholder(v) ? "" : v;
})();
export const VERSION = (() => {
  const v = meta("harness-version");
  return placeholder(v) ? "dev" : v;
})();

const bridge: HarnessBridge | undefined = typeof window !== "undefined" ? window.harness : undefined;
export const desktop: DesktopBridge | undefined = bridge?.desktop;
export const isElectron = !!bridge;

let token = pageToken || (storage.get<string>("deviceToken", "") ?? "");

/** True for a paired phone or tablet (LAN browser): a narrower API than the desktop. */
export const isPairedDevice = () => !bridge && !pageToken;

/** True when this is a LAN browser without a device token yet. */
export function needsPairing() {
  return !bridge && !token;
}

export async function pair(code: string, name: string): Promise<void> {
  const r = await fetch("/api/pair", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code, name }),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok || !data.token) throw new CallError(data.error || `Pairing failed (HTTP ${r.status})`, "pair", r.status);
  token = data.token;
  storage.set("deviceToken", token);
}

/** Methods the backend reported as unknown; features check this to degrade gracefully. */
export const unavailable = new Set<string>();
export const isUnavailable = (err: unknown) => err instanceof CallError && (err.code === "not_found" && /unknown method/i.test(err.message) || err.status === 404 && /unknown method/i.test(err.message));

export async function call<T = any>(method: string, params: object = {}): Promise<T> {
  try {
    if (bridge) return (await bridge.call(method, params)) as T;
    const r = await fetch("/api/call", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Harness-Token": token },
      body: JSON.stringify({ method, params }),
    });
    const data = await r.json().catch(() => ({}));
    if (r.status === 401 && !pageToken && token) {
      // Revoked device token: forget it and ask to pair again.
      storage.set("deviceToken", "");
      token = "";
      authListeners.forEach((f) => f());
    }
    if (!r.ok) throw new CallError(data.error || `HTTP ${r.status}`, data.code ?? (r.status === 404 ? "not_found" : undefined), r.status);
    return data.result as T;
  } catch (err: any) {
    const e = err instanceof CallError ? err : new CallError(String(err?.message ?? err), err?.code);
    if (isUnavailable(e)) unavailable.add(method);
    throw e;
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

const authListeners = new Set<() => void>();
export const onAuthLost = (f: () => void) => {
  authListeners.add(f);
  return () => void authListeners.delete(f);
};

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
    setConn("open");
    // The desktop bridge has no stream handshake: send the `hello` ourselves, at start and after a sidecar restart.
    const hello = () => bridge.call("projects.list").then((projects) => onEvents([{ t: "hello", projects }]), () => {});
    void hello();
    return bridge.onEvents((events) => {
      onEvents(events);
      if (events.some((e) => e.t === "sidecar" && e.state === "ready")) void hello();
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
