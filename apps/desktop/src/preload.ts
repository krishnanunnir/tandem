/**
 * Preload (sandboxed, context-isolated): exposes `window.harness` exactly as
 * docs/protocol.md describes. Kept tiny: only `electron` is imported.
 *
 * contextBridge drops custom properties (like `.code`) from Errors crossing
 * worlds, so the isolated world returns plain `{ok, result | error}` replies
 * and a few lines running in the main world turn failures into
 * `Error(message)` with `.code`. The bridge functions themselves stay in the
 * isolated world; the main world only sees proxies.
 */

import { contextBridge, ipcRenderer } from "electron";
import type { IpcRendererEvent } from "electron";

function subscribe<T>(channel: string, cb: (v: T) => void): () => void {
  if (typeof cb !== "function") throw new TypeError("callback must be a function");
  const fn = (_e: IpcRendererEvent, v: T) => cb(v);
  ipcRenderer.on(channel, fn);
  return () => void ipcRenderer.removeListener(channel, fn);
}

const bridge = {
  call: (method: string, params?: object) => ipcRenderer.invoke("harness:call", method, params ?? {}),
  onEvents: (cb: (events: unknown[]) => void) => subscribe("harness:events", cb),
  onMenu: (cb: (action: string) => void) => subscribe("harness:menu", cb),
  pickFolder: (): Promise<string | null> => ipcRenderer.invoke("harness:pickFolder"),
  openExternal: (url: string): Promise<boolean> => ipcRenderer.invoke("harness:openExternal", String(url)),
  notify: (title: string, body?: string): Promise<boolean> => ipcRenderer.invoke("harness:notify", String(title), String(body ?? "")),
  setBadge: (n: number): Promise<void> => ipcRenderer.invoke("harness:setBadge", Number(n)),
  installUpdate: (): Promise<void> => ipcRenderer.invoke("harness:installUpdate"),
  checkUpdate: (): Promise<boolean> => ipcRenderer.invoke("harness:checkUpdate"),
  getUpdateChannel: (): Promise<string> => ipcRenderer.invoke("harness:getUpdateChannel"),
  setUpdateChannel: (ch: string): Promise<string> => ipcRenderer.invoke("harness:setUpdateChannel", String(ch)),
  platform: process.platform,
};

contextBridge.executeInMainWorld({
  args: [bridge],
  // Serialized and run in the page's world: must be self-contained.
  func: (b: typeof bridge) => {
    const harness = {
      async call(method: string, params?: object) {
        const r = await b.call(method, params);
        if (r && r.ok) return r.result;
        const err = new Error(r?.error?.message ?? "call failed") as Error & { code: string };
        err.code = r?.error?.code ?? "error";
        throw err;
      },
      onEvents: (cb: (events: unknown[]) => void) => b.onEvents(cb),
      onMenu: (cb: (action: string) => void) => b.onMenu(cb),
      desktop: Object.freeze({
        pickFolder: () => b.pickFolder(),
        openExternal: (url: string) => b.openExternal(url),
        notify: (title: string, body?: string) => b.notify(title, body),
        setBadge: (n: number) => b.setBadge(n),
        installUpdate: () => b.installUpdate(),
        checkUpdate: () => b.checkUpdate(),
        getUpdateChannel: () => b.getUpdateChannel(),
        setUpdateChannel: (ch: string) => b.setUpdateChannel(ch),
        platform: b.platform,
      }),
    };
    Object.defineProperty(window, "harness", { value: Object.freeze(harness), writable: false, configurable: false, enumerable: true });
  },
});
