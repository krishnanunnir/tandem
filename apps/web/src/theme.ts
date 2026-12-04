/** Theme preference: light / dark / system, plus the accent palette. */

import { useSyncExternalStore } from "react";
import { storage } from "./util";

export type ThemePref = "light" | "dark" | "system";
export type Accent = "indigo" | "forest" | "plum";
/** Accent id, label, and the light-theme hex (settings swatch + favicon). Palettes live in base.css. */
export const ACCENTS: [Accent, string, string][] = [
  ["indigo", "Indigo", "#3b4fd8"],
  ["forest", "Forest", "#1f6b47"],
  ["plum", "Plum", "#7a3b8f"],
];

const media = typeof matchMedia !== "undefined" ? matchMedia("(prefers-color-scheme: dark)") : null;
let pref: ThemePref = (() => {
  const v = storage.get<string | null>("theme", null);
  return v === "light" || v === "dark" ? v : "system";
})();
let accent: Accent = (() => {
  const v = storage.get<string | null>("accent", null);
  return v === "forest" || v === "plum" ? v : "indigo";
})();
const listeners = new Set<() => void>();

export const resolved = () => (pref === "system" ? (media?.matches ? "dark" : "light") : pref);

function apply() {
  document.documentElement.dataset.theme = resolved();
  document.documentElement.dataset.accent = accent;
  const icon = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
  const hex = ACCENTS.find(([k]) => k === accent)![2];
  if (icon) icon.href = icon.href.replace(/fill='%23[0-9a-f]{6}'/, `fill='%23${hex.slice(1)}'`);
  listeners.forEach((f) => f());
}

export function setTheme(p: ThemePref) {
  pref = p;
  storage.set("theme", p === "system" ? null : p);
  apply();
}
export function setAccent(a: Accent) {
  accent = a;
  storage.set("accent", a);
  apply();
}
export function toggleTheme() {
  setTheme(resolved() === "dark" ? "light" : "dark");
}

media?.addEventListener?.("change", () => pref === "system" && apply());
apply();

let snapshot = { pref, theme: resolved(), accent };
export function useTheme() {
  return useSyncExternalStore(
    (f) => (listeners.add(f), () => listeners.delete(f)),
    () => {
      if (snapshot.pref !== pref || snapshot.theme !== resolved() || snapshot.accent !== accent) snapshot = { pref, theme: resolved(), accent };
      return snapshot;
    },
  );
}
