/**
 * Auto-update from the GitHub Releases feed configured in package.json (`build.publish`).
 * Packaged builds only. Updates download in the background; the renderer shows
 * "Restart to update" and calls harness:installUpdate. Turn off with
 * HARNESS_NO_UPDATE=1; HARNESS_UPDATE_URL points at a self-hosted generic feed. Linux .deb installs can't self-update (AppImage can).
 */

import { app } from "electron";

export type UpdateStatus =
  | { state: "idle" | "checking" | "none" }
  | { state: "available" | "downloading"; version?: string; percent?: number }
  | { state: "ready"; version: string }
  | { state: "error"; message: string };

let updater: any;

export function startUpdater(send: (s: UpdateStatus) => void) {
  if (!app.isPackaged || process.env.HARNESS_NO_UPDATE === "1") return;
  try {
    // Loaded lazily: only packaged builds need it, and it reads app-update.yml from resources.
    updater = require("electron-updater").autoUpdater;
  } catch (err: any) {
    console.error(`[harness] auto-update unavailable: ${err?.message ?? err}`);
    return;
  }
  // Self-hosted feeds (and tests): an electron-builder "generic" feed with latest-*.yml.
  if (process.env.HARNESS_UPDATE_URL) updater.setFeedURL({ provider: "generic", url: process.env.HARNESS_UPDATE_URL });
  updater.autoDownload = true;
  updater.autoInstallOnAppQuit = true;
  updater.on("checking-for-update", () => send({ state: "checking" }));
  updater.on("update-not-available", () => send({ state: "none" }));
  updater.on("update-available", (i: any) => send({ state: "available", version: i?.version }));
  updater.on("download-progress", (p: any) => send({ state: "downloading", percent: Math.round(p?.percent ?? 0) }));
  updater.on("update-downloaded", (i: any) => send({ state: "ready", version: i?.version }));
  updater.on("error", (err: any) => send({ state: "error", message: String(err?.message ?? err).slice(0, 300) }));
  const check = () => updater.checkForUpdates().catch(() => {});
  setTimeout(check, Number(process.env.HARNESS_UPDATE_DELAY_MS) || 15_000);
  setInterval(check, 6 * 60 * 60 * 1000).unref();
}

export function installUpdate() {
  if (updater) updater.quitAndInstall(false, true);
}

export function checkNow() {
  return updater ? updater.checkForUpdates().then(() => true, () => false) : Promise.resolve(false);
}
