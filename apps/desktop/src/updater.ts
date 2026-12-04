/**
 * Auto-update from the GitHub Releases feed configured in package.json (`build.publish`).
 * Packaged builds only. Updates download in the background; the renderer shows
 * "Restart to update" and calls harness:installUpdate. Turn off with
 * HARNESS_NO_UPDATE=1; HARNESS_UPDATE_URL points at a self-hosted generic feed. Linux .deb installs can't self-update (AppImage can).
 */

import fs from "node:fs";
import path from "node:path";
import { app } from "electron";

export type Channel = "latest" | "beta";
const channelFile = () => path.join(app.getPath("userData"), "update-channel.json");

/** The user's update channel: "latest" (stable releases) or "beta" (also prereleases). */
export function getChannel(): Channel {
  try {
    return JSON.parse(fs.readFileSync(channelFile(), "utf8")).channel === "beta" ? "beta" : "latest";
  } catch {
    return "latest";
  }
}

function applyChannel(ch: Channel) {
  if (!updater) return;
  // GitHub Releases: a beta is a GitHub prerelease, picked up when prereleases are allowed.
  // Self-hosted generic feeds: electron-builder writes one file per channel (beta-linux.yml…).
  if (process.env.HARNESS_UPDATE_URL) updater.channel = ch;
  updater.allowPrerelease = ch === "beta";
  // Switching from beta back to stable may need an older version.
  updater.allowDowngrade = ch === "latest";
}

export function setChannel(ch: Channel) {
  const value: Channel = ch === "beta" ? "beta" : "latest";
  try {
    fs.mkdirSync(path.dirname(channelFile()), { recursive: true });
    fs.writeFileSync(channelFile(), JSON.stringify({ channel: value }));
  } catch (err: any) {
    console.error(`[updater] could not save channel: ${err?.message ?? err}`);
  }
  applyChannel(value);
  return value;
}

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
  applyChannel(getChannel());
  updater.autoDownload = true;
  updater.autoInstallOnAppQuit = true;
  updater.on("checking-for-update", () => send({ state: "checking" }));
  updater.on("update-not-available", () => send({ state: "none" }));
  updater.on("update-available", (i: any) => send({ state: "available", version: i?.version }));
  updater.on("download-progress", (p: any) => send({ state: "downloading", percent: Math.round(p?.percent ?? 0) }));
  updater.on("update-downloaded", (i: any) => send({ state: "ready", version: i?.version }));
  // A 404 means the feed has no published release (none yet, or a private repo): nothing to update to, not a failure.
  const noFeed = (err: any) => /\b404\b/.test(String(err?.message ?? err));
  updater.logger = {
    info() {},
    debug() {},
    warn: (m: unknown) => console.warn(`[updater] ${String(m).split("\n")[0]}`),
    error: (m: unknown) => !noFeed(m) && console.error(`[updater] ${String(m).split("\n")[0]}`),
  };
  updater.on("error", (err: any) => send(noFeed(err) ? { state: "none" } : { state: "error", message: String(err?.message ?? err).slice(0, 300) }));
  const check = () => updater.checkForUpdates().catch(() => {});
  const rawDelay = process.env.HARNESS_UPDATE_DELAY_MS;
  const delayMs = rawDelay !== undefined && Number.isFinite(Number(rawDelay)) && Number(rawDelay) >= 0 ? Number(rawDelay) : 15_000;
  setTimeout(check, delayMs).unref();
  setInterval(check, 6 * 60 * 60 * 1000).unref();
}

export function installUpdate() {
  if (updater) updater.quitAndInstall(false, true);
}

export function checkNow() {
  return updater ? updater.checkForUpdates().then(() => true, () => false) : Promise.resolve(false);
}
