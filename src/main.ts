/**
 * harness [folder] [--port N] [--demo] [--offline] [--trust] [--app] [--no-open]
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { installDemo } from "./demo.ts";
import { Host } from "./host.ts";
import { createServer } from "./server.ts";

const pkg = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "package.json"), "utf8"));

const HELP = `Harness ${pkg.version} — a local desktop-style workspace for the pi coding agent

Usage: harness [folder] [options]

Options:
  --port <n>     Port on 127.0.0.1 (default 8765, or the next free one)
  --demo         Use the built-in offline demo model (no API key needed)
  --offline      No startup network requests (model catalog refresh)
  --trust        Trust this folder's .pi extensions, skills and settings
  --app          Open in a chromeless app window (Chrome, Edge or Chromium)
  --no-open      Don't open a browser
  -h, --help     Show this help
  -v, --version  Show the version

Credentials and sessions are shared with the pi CLI (~/.pi/agent).`;

function parse(argv: string[]) {
  const o = { dir: ".", port: 8765, demo: false, offline: false, trust: false, app: false, open: true };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") (console.log(HELP), process.exit(0));
    else if (a === "-v" || a === "--version") (console.log(pkg.version), process.exit(0));
    else if (a === "--port") o.port = Number(argv[++i]);
    else if (a === "--demo") o.demo = true;
    else if (a === "--offline") o.offline = true;
    else if (a === "--trust") o.trust = true;
    else if (a === "--app") o.app = true;
    else if (a === "--no-open") o.open = false;
    else if (a.startsWith("-")) (console.error(`unknown option ${a}\n\n${HELP}`), process.exit(2));
    else o.dir = a;
  }
  if (!Number.isInteger(o.port) || o.port < 0 || o.port > 65535) (console.error("invalid --port"), process.exit(2));
  return o;
}

function findChrome(): string | undefined {
  const candidates = process.platform === "darwin"
    ? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge", "/Applications/Chromium.app/Contents/MacOS/Chromium", "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser"]
    : process.platform === "win32"
      ? [`${process.env["PROGRAMFILES(X86)"]}\\Microsoft\\Edge\\Application\\msedge.exe`, `${process.env.PROGRAMFILES}\\Google\\Chrome\\Application\\chrome.exe`, `${process.env.LOCALAPPDATA}\\Google\\Chrome\\Application\\chrome.exe`]
      : ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge", "brave-browser"];
  for (const c of candidates) {
    if (path.isAbsolute(c) || /^[A-Z]:\\/i.test(c)) {
      if (fs.existsSync(c)) return c;
    } else {
      for (const dir of (process.env.PATH ?? "").split(path.delimiter)) if (fs.existsSync(path.join(dir, c))) return path.join(dir, c);
    }
  }
  return undefined;
}

function openUrl(url: string, app: boolean) {
  const chrome = app ? findChrome() : undefined;
  const [cmd, args] = chrome
    ? [chrome, [`--app=${url}`, "--new-window"]]
    : process.platform === "darwin" ? ["open", [url]]
    : process.platform === "win32" ? ["cmd", ["/c", "start", "", url]]
    : ["xdg-open", [url]];
  try {
    spawn(cmd, args, { stdio: "ignore", detached: true }).on("error", () => {}).unref();
  } catch {
    /* no browser available; the URL is printed */
  }
}

async function main() {
  const o = parse(process.argv.slice(2));
  const cwd = path.resolve(o.dir);
  if (!fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) (console.error(`not a folder: ${cwd}`), process.exit(2));
  if (o.offline || o.demo) process.env.PI_OFFLINE = "1";

  const host = await Host.create({
    cwd,
    offline: o.offline || o.demo,
    trustProject: o.trust,
    setupModels: o.demo ? (rt) => installDemo(rt) : undefined,
  });

  let port = o.port;
  let srv;
  for (let attempt = 0; ; attempt++) {
    srv = createServer(host, { port, version: pkg.version });
    try {
      port = await srv.listen();
      break;
    } catch (err: any) {
      if (err?.code !== "EADDRINUSE" || attempt > 20 || o.port === 0) throw err;
      port++;
    }
  }
  const url = `http://127.0.0.1:${port}/`;
  const st = host.state();
  console.log(`\n  Harness ${pkg.version}  ·  ${st.project}${st.branch ? `  ·  ${st.branch}` : ""}`);
  console.log(`  ${url}`);
  console.log(`  model: ${st.model ? `${st.model.provider}/${st.model.id}` : "none configured — add an API key in Settings"}\n`);
  if (o.open && !process.env.HARNESS_NO_OPEN) openUrl(url, o.app);

  const shutdown = async () => {
    await srv!.close().catch(() => {});
    await host.dispose().catch(() => {});
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error(err?.stack ?? String(err));
  process.exit(1);
});
