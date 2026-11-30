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
