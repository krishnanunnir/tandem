/**
 * harness [folder] [--port N] [--demo] [--offline] [--trust] [--app] [--no-open]
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { installDemo } from "./demo.ts";
import { App } from "./app.ts";
import { serveStdio } from "./rpc.ts";
import { createServer, defaultWebDir } from "./server.ts";

/** Set by the desktop bundler (apps/desktop/scripts/build.mjs); unset when Node runs the sources. */
declare const __HARNESS_SIDECAR_VERSION__: string | undefined;
const pkg: { version: string } = typeof __HARNESS_SIDECAR_VERSION__ === "string"
  ? { version: __HARNESS_SIDECAR_VERSION__ }
  : JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "package.json"), "utf8"));

const HELP = `Tandem ${pkg.version} — a local desktop-style workspace for the pi coding agent

Usage: harness [folder] [options]

Options:
  --port <n>     Port on 127.0.0.1 (default 8765, or the next free one)
  --demo         Use the built-in offline demo model (no API key needed)
  --offline      No startup network requests (model catalog refresh)
  --trust        Trust this folder's .pi extensions, skills and settings
  --app          Open in a chromeless app window (Chrome, Edge or Chromium)
  --no-open      Don't open a browser
  --stdio        Speak NDJSON RPC on stdin/stdout (used by the desktop app)
  -h, --help     Show this help
  -v, --version  Show the version

Credentials and sessions are shared with the pi CLI (~/.pi/agent).`;

function parse(argv: string[]) {
  const o = { dir: "", port: 8765, explicitPort: false, demo: false, offline: false, trust: false, app: false, open: true, stdio: false };
  let positionalOnly = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!positionalOnly && a === "--") {
      positionalOnly = true;
      continue;
    }
    if (!positionalOnly && (a === "-h" || a === "--help")) (console.log(HELP), process.exit(0));
    else if (!positionalOnly && (a === "-v" || a === "--version")) (console.log(pkg.version), process.exit(0));
    else if (!positionalOnly && a === "--port") {
      if (i + 1 >= argv.length) (console.error("missing value for --port"), process.exit(2));
      o.port = Number(argv[++i]);
      o.explicitPort = true;
    } else if (!positionalOnly && a.startsWith("--port=")) {
      o.port = Number(a.slice(7));
      o.explicitPort = true;
    } else if (!positionalOnly && a === "--demo") o.demo = true;
    else if (!positionalOnly && a === "--offline") o.offline = true;
    else if (!positionalOnly && a === "--trust") o.trust = true;
    else if (!positionalOnly && a === "--app") o.app = true;
    else if (!positionalOnly && a === "--no-open") o.open = false;
    else if (!positionalOnly && a === "--stdio") o.stdio = true;
    else if (!positionalOnly && a.startsWith("-")) (console.error(`unknown option ${a}\n\n${HELP}`), process.exit(2));
    else o.dir = a;
  }
  if (!Number.isInteger(o.port) || o.port < 0 || o.port > 65535) (console.error("invalid --port (expected 0-65535)"), process.exit(2));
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
  if (o.offline || o.demo) process.env.PI_OFFLINE = "1";
  const dir = o.dir ? path.resolve(o.dir) : o.stdio ? "" : process.cwd();
  if (dir && !fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) (console.error(`not a folder: ${dir}`), process.exit(2));

  const app = await App.create({
    offline: o.offline || o.demo,
    trustPaths: o.trust && dir ? [dir] : [],
    setupModels: o.demo ? (rt) => installDemo(rt) : undefined,
  });
  if (dir) await app.openProject(dir);

  let closing = false;
  const shutdown = async (closer?: () => Promise<void>) => {
    if (closing) return;
    closing = true;
    const force = setTimeout(() => process.exit(0), 3000);
    force.unref?.();
    await closer?.().catch(() => {});
    await app.dispose().catch(() => {});
    process.exit(0);
  };

  if (o.stdio) {
    // Protocol on stdout only: everything else (console.log, pi extensions writing terminal titles) goes to stderr.
    const protocol = process.stdout.write.bind(process.stdout);
    process.stdout.write = process.stderr.write.bind(process.stderr) as typeof process.stdout.write;
    const rpc = serveStdio(app, process.stdin, { write: protocol });
    rpc.closed.then(() => shutdown());
    process.on("SIGTERM", () => shutdown());
    return;
  }

  let port = o.port;
  let srv;
  for (let attempt = 0; ; attempt++) {
    const candidate = createServer(app, { port, version: pkg.version, token: process.env.HARNESS_DEV_TOKEN || undefined });
    try {
      port = await candidate.listen();
      srv = candidate;
      break;
    } catch (err: any) {
      await candidate.close().catch(() => {});
      if (err?.code !== "EADDRINUSE" || attempt > 20 || o.port === 0) throw err;
      port++;
    }
  }
  const url = `http://127.0.0.1:${port}/`;
  const host = await app.host();
  const st = host.state();
  console.log(`\n  Tandem ${pkg.version}  ·  ${st.project}${st.branch ? `  ·  ${st.branch}` : ""}`);
  if (o.explicitPort && port !== o.port) console.log(`  port ${o.port} was busy, using ${port}`);
  console.log(`  ${url}`);
  console.log(`  model: ${st.model ? `${st.model.provider}/${st.model.id}` : "none configured — add an API key in Settings (or try --demo)"}`);
  if (!defaultWebDir()) console.log(`  ui: not built yet — run "npm run build:web" (or "npm run dev" for hot reload)`);
  console.log("");
  if (o.open && !process.env.HARNESS_NO_OPEN) openUrl(url, o.app);
  process.on("SIGINT", () => shutdown(srv!.close));
  process.on("SIGTERM", () => shutdown(srv!.close));
}

main().catch((err) => {
  console.error(err?.stack ?? String(err));
  process.exit(1);
});
