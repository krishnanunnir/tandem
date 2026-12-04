#!/usr/bin/env node
/**
 * One-command development runner: starts the sidecar and the Vite dev server
 * together with a shared per-launch token and clean Ctrl+C shutdown.
 *
 * Examples:
 *   npm run dev                 # open current folder with hot reload
 *   npm run dev -- --demo       # offline demo model (no API key needed)
 *   npm run dev -- ~/code/app   # open a specific project folder
 */

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const token = randomBytes(18).toString("base64url");
const userArgs = process.argv.slice(2);
const portIdx = userArgs.findIndex((a) => a === "--port" || a.startsWith("--port="));
const sidecarPort =
  portIdx >= 0
    ? userArgs[portIdx].includes("=")
      ? userArgs[portIdx].slice(7)
      : userArgs[portIdx + 1] || "8765"
    : "8765";

const env = {
  ...process.env,
  HARNESS_DEV: "1",
  HARNESS_DEV_TOKEN: token,
  HARNESS_URL: `http://127.0.0.1:${sidecarPort}`,
};

const children = [];
let exiting = false;

function start(name, cmd, args) {
  const proc = spawn(cmd, args, { cwd: root, env, stdio: "inherit" });
  children.push(proc);
  proc.on("exit", (code, signal) => {
    if (exiting) return;
    exiting = true;
    for (const c of children) if (c !== proc && c.exitCode === null) c.kill("SIGTERM");
    process.exit(code ?? (signal ? 1 : 0));
  });
  return proc;
}

const npm = process.platform === "win32" ? "npm.cmd" : "npm";
start("sidecar", process.execPath, [path.join(root, "packages/sidecar/src/main.ts"), "--no-open", ...userArgs]);
start("web", npm, ["-w", "@harness/web", "run", "dev"]);

const stop = () => {
  if (exiting) return;
  exiting = true;
  for (const c of children) if (c.exitCode === null) c.kill("SIGTERM");
  setTimeout(() => process.exit(0), 2000).unref();
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
