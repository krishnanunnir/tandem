/** Theme preference: light / dark / system, plus optional plugin theme CSS. */

import { useSyncExternalStore } from "react";
import { storage } from "./util";

export type ThemePref = "light" | "dark" | "system";

const media = typeof matchMedia !== "undefined" ? matchMedia("(prefers-color-scheme: dark)") : null;
let pref: ThemePref = (() => {
  const v = storage.get<string | null>("theme", null);
  return v === "light" || v === "dark" ? v : "system";
})();
const listeners = new Set<() => void>();

export const resolved = () => (pref === "system" ? (media?.matches ? "dark" : "light") : pref);

function apply() {
  document.documentElement.dataset.theme = resolved();
  listeners.forEach((f) => f());
}

export function setTheme(p: ThemePref) {
  pref = p;
  storage.set("theme", p === "system" ? null : p);
  apply();
}
export const getThemePref = () => pref;
export function toggleTheme() {
  setTheme(resolved() === "dark" ? "light" : "dark");
}

media?.addEventListener?.("change", () => pref === "system" && apply());
apply();

let snapshot = { pref, theme: resolved() };
export function useTheme() {
  return useSyncExternalStore(
    (f) => (listeners.add(f), () => listeners.delete(f)),
    () => {
      if (snapshot.pref !== pref || snapshot.theme !== resolved()) snapshot = { pref, theme: resolved() };
      return snapshot;
    },
  );
}

/** Inject (or clear) a plugin theme's CSS. Plugin CSS only gets a <style>; it can't run script. */
export function applyPluginTheme(id: string | null, css?: string) {
  let el = document.getElementById("plugin-theme") as HTMLStyleElement | null;
  if (!id || !css) {
    el?.remove();
    storage.set("pluginTheme", null);
    return;
  }
  if (!el) {
    el = document.createElement("style");
    el.id = "plugin-theme";
    document.head.appendChild(el);
  }
  el.textContent = css;
  storage.set("pluginTheme", { id, css });
}

const savedPlugin = storage.get<{ id: string; css: string } | null>("pluginTheme", null);
if (savedPlugin?.css) applyPluginTheme(savedPlugin.id, savedPlugin.css);
