#!/usr/bin/env node
/**
 * End-to-end check of the real Electron app with Playwright's Electron driver.
 * Needs a display: on Linux run under `xvfb-run -a node test/e2e.mjs`.
 *
 * Launches dist/main.js with a temp HOME/userData and the offline demo model,
 * opens a temp project from the command line, then from the renderer calls
 * window.harness.call(...) and checks the event stream, error codes, the
 * security posture, and takes a screenshot.
 *
 * Env: PLAYWRIGHT_MODULE (path to the playwright package), E2E_SCREENSHOT (output png).
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(here, "..");
const require = createRequire(import.meta.url);
let playwright;
for (const p of [process.env.PLAYWRIGHT_MODULE, "playwright", "/opt/node-tools/node_modules/playwright"]) {
  if (!p) continue;
  try {
    playwright = require(p);
    break;
  } catch {
    /* next */
  }
}
if (!playwright) throw new Error("playwright not found (set PLAYWRIGHT_MODULE)");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "harness-e2e-"));
const home = path.join(tmp, "home");
const proj = path.join(tmp, "my-project");
fs.mkdirSync(home);
fs.mkdirSync(proj);
fs.writeFileSync(path.join(proj, "README.md"), "# my project\n\nTODO: write docs\n");
execFileSync("git", ["init", "-q", "-b", "main"], { cwd: proj });
execFileSync("git", ["config", "user.email", "test@tandem.dev"], { cwd: proj });
execFileSync("git", ["config", "user.name", "Tandem Test"], { cwd: proj });
execFileSync("git", ["add", "README.md"], { cwd: proj });
execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: proj });
execFileSync("git", ["branch", "feat/pr-demo"], { cwd: proj });

// Playwright's Electron attach occasionally hangs with recent Electron (the app itself is up:
// the sidecar reports ready); retry the launch with a fresh profile.
let app;
let t0;
const logs = [];
// Neither a stuck launch nor page.evaluate (no timeout of its own) may hang CI.
const watchdog = setTimeout(() => {
  console.error("[e2e] watchdog: no result after 150s\n" + logs.join(""));
  try { app?.process().kill("SIGKILL"); } catch {}
  process.exit(1);
}, 150_000);
const launchEnv = { ...process.env };
delete launchEnv.ELECTRON_RUN_AS_NODE;

for (let attempt = 1; ; attempt++) {
  t0 = performance.now();
  try {
    app = await playwright._electron.launch({
      executablePath: require("electron"),
      // Chromium refuses to run as root with its sandbox on (containers/CI).
      // macOS CI has no unlocked login keychain: a real keychain call would wait on a prompt.
      args: [...(process.getuid?.() === 0 ? ["--no-sandbox"] : []), ...(process.platform === "darwin" ? ["--use-mock-keychain"] : []), appDir, proj],
      env: {
        ...launchEnv,
        HOME: home,
        HARNESS_HOME: path.join(home, ".harness"),
        HARNESS_USER_DATA: path.join(tmp, `userData-${attempt}`),
        HARNESS_DEMO: "1",
        PI_OFFLINE: "1",
      },
      timeout: 10_000,
    });
    break;
  } catch (err) {
    if (attempt >= 5 || err?.name !== "TimeoutError") throw err;
    console.error(`launch attempt ${attempt} timed out; retrying`);
  }
}
app.process().stderr?.on("data", (d) => logs.push(String(d)));
app.process().stdout?.on("data", (d) => logs.push(String(d)));
const step = (s) => console.error(`[e2e] ${s} (+${Math.round(performance.now() - t0)}ms)`);
step("launched");

try {
  const win = await app.firstWindow();
  await win.waitForLoadState("domcontentloaded");
  const tWindow = performance.now() - t0;
  step("window loaded");
  assert.ok(win.url().startsWith("app://harness/"), win.url());

  // Bridge shape (docs/protocol.md)
  const shape = await win.evaluate(() => ({
    keys: Object.keys(window.harness).sort(),
    desktop: Object.keys(window.harness.desktop).sort(),
    platform: window.harness.desktop.platform,
    node: typeof window.require !== "undefined" || typeof window.process !== "undefined",
  }));
  assert.deepEqual(shape.keys, ["call", "desktop", "onEvents", "onMenu"]);
  assert.deepEqual(shape.desktop, ["checkUpdate", "getUpdateChannel", "installUpdate", "notify", "openExternal", "pickFolder", "platform", "setBadge", "setUpdateChannel"]);
  assert.equal(shape.platform, process.platform);
  assert.equal(shape.node, false, "no Node globals in the renderer");

  // The folder passed on the command line is opened by main.
  const projects = await win.evaluate(async () => {
    for (let i = 0; i < 100; i++) {
      const list = await window.harness.call("projects.list");
      if (list.length) return list;
      await new Promise((r) => setTimeout(r, 100));
    }
    return [];
  });
  assert.equal(projects.length, 1);
  assert.equal(projects[0].name, "my-project");
  const tProject = performance.now() - t0;
  step("project opened");

  const lat = await win.evaluate(async () => {
    const t = performance.now();
    for (let i = 0; i < 20; i++) await window.harness.call("projects.list");
    return (performance.now() - t) / 20;
  });

  // Errors reject with an Error carrying .code
  const err = await win.evaluate(() =>
    window.harness.call("no.such.method").then(
      () => null,
      (e) => ({ isError: e instanceof Error, code: e.code, message: e.message }),
    ),
  );
  assert.equal(err.isError, true);
  assert.equal(err.code, "not_found");
  assert.match(err.message, /unknown method/);
  const bad = await win.evaluate(() => window.harness.call("projects.open", [1]).catch((e) => e.code));
  assert.equal(bad, "bad_request");

  step("rpc ok");
  // Event stream: a demo prompt streams through onEvents
  const streamed = await win.evaluate(async (pid) => {
    const seen = [];
    let text = "";
    const done = new Promise((resolve) => {
      const off = window.harness.onEvents((batch) => {
        for (const e of batch) {
          seen.push(e.t);
          if (e.t === "delta" && e.k === "text") text += e.d;
          if (e.t === "idle" && e.p === pid) (off(), resolve());
        }
      });
    });
    const r = await window.harness.call("prompt", { projectId: pid, text: "hello, please go through this repository and make it super easy to use and fast" });
    await done;
    return { status: r.status, kinds: [...new Set(seen)], text };
  }, projects[0].id);
  assert.equal(streamed.status, "started");
  for (const k of ["busy", "delta", "a_end", "idle"]) assert.ok(streamed.kinds.includes(k), `missing ${k}`);
  assert.match(streamed.text, /offline demo model/);

  step("stream ok");
  // Auto-naming: demo session gets a crisp <= 5 word title in Topbar & Sidebar
  const titled = await win.evaluate(async () => {
    for (let i = 0; i < 60; i++) {
      const top = document.querySelector(".topbar .title")?.textContent?.trim() ?? "";
      const row = document.querySelector(".sb-session.active .st")?.textContent?.trim() ?? "";
      if (top && top !== "New session" && row && top === row && top.split(/\s+/).length <= 5) return { top, row };
      await new Promise((r) => setTimeout(r, 100));
    }
    return {
      top: document.querySelector(".topbar .title")?.textContent?.trim() ?? "",
      row: document.querySelector(".sb-session.active .st")?.textContent?.trim() ?? "",
    };
  });
  assert.ok(titled.top && titled.top !== "New session", `expected session title, got "${titled.top}"`);
  assert.equal(titled.row, titled.top, `sidebar title "${titled.row}" should match topbar "${titled.top}"`);
  assert.ok(titled.top.split(/\s+/).length <= 5, `title should be <= 5 words, got "${titled.top}"`);
  step(`naming ok (${titled.top})`);

  // Security posture
  const sec = await win.evaluate(async () => {
    const r = await fetch("/index.html");
    let traversal;
    try {
      traversal = (await fetch("/..%2f..%2fpackage.json")).status;
    } catch {
      traversal = "blocked";
    }
    let external;
    try {
      await fetch("https://example.com/");
      external = "allowed";
    } catch {
      external = "blocked";
    }
    return { csp: r.headers.get("content-security-policy"), traversal, external, opened: window.open("https://example.com") };
  });
  assert.match(sec.csp, /default-src 'self'/);
  assert.match(sec.csp, /object-src 'none'/);
  assert.ok(sec.traversal === 403 || sec.traversal === 404 || sec.traversal === "blocked", `traversal: ${sec.traversal}`);
  assert.equal(sec.external, "blocked", "CSP blocks remote fetches");
  assert.equal(sec.opened, null, "window.open is denied");
  await win.waitForFunction(() => document.visibilityState === "visible", null, { timeout: 5000 }).catch(() => {});
  for (let i = 0; i < 50 && !(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible())); i++) await new Promise((r) => setTimeout(r, 100));
  const prefs = await app.evaluate(({ BrowserWindow }) => {
    const w = BrowserWindow.getAllWindows()[0];
    const p = w.webContents.getLastWebPreferences();
    return { contextIsolation: p.contextIsolation, sandbox: p.sandbox, nodeIntegration: p.nodeIntegration, webSecurity: p.webSecurity, visible: w.isVisible() };
  });
  assert.deepEqual(prefs, { contextIsolation: true, sandbox: true, nodeIntegration: false, webSecurity: true, visible: true });

  step("security ok");
  // Menu → renderer
  // Register the listener first (awaited), then click, then wait for the action.
  await win.evaluate(() => {
    window.__menu = new Promise((resolve) => window.harness.onMenu(resolve));
  });
  await app.evaluate(({ Menu }) => {
    const find = (items) => {
      for (const i of items) {
        if (i.label === "Command Palette") return i;
        const s = i.submenu && find(i.submenu.items);
        if (s) return s;
      }
    };
    find(Menu.getApplicationMenu().items).click();
  });
  assert.equal(await win.evaluate(() => Promise.race([window.__menu, new Promise((r) => setTimeout(() => r("(no menu action within 10s)"), 10_000))])), "palette");
  // Verify the renderer actually wired onMenu and opened the Command Palette modal.
  await win.waitForSelector('.modal input[placeholder*="Search"], .palette', { timeout: 5000 });
  await win.keyboard.press("Escape");
  await win.waitForFunction(() => document.activeElement?.matches(".composer textarea"), null, { timeout: 3000 });
  step("menu ok");

  // Focus ergonomics: clicking a session auto-focuses the composer; type-to-focus works when blurred.
  await win.click(".sb-item.primary");
  await win.waitForSelector(".hero", { timeout: 5000 });
  await win.waitForFunction(() => document.activeElement?.matches(".composer textarea"), null, { timeout: 3000 });
  await win.evaluate(() => document.querySelector(".composer textarea")?.blur());
  await win.click(".sb-session");
  await win.waitForSelector(".msg-user", { timeout: 5000 });
  await win.waitForFunction(() => document.activeElement?.matches(".composer textarea"), null, { timeout: 3000 });
  await win.evaluate(() => document.querySelector(".composer textarea")?.blur());
  await win.keyboard.type("x");
  const typed = await win.evaluate(() => ({
    focused: document.activeElement?.matches(".composer textarea"),
    val: document.querySelector(".composer textarea")?.value,
  }));
  assert.equal(typed.focused, true, "type-to-focus should focus composer");
  assert.equal(typed.val, "x", "type-to-focus should insert keystroke into composer");
  await win.keyboard.press("Backspace");
  step("focus ok");

  // Branch / PR picker: clicking branch name opens popover, switches branch, updates Topbar, re-focuses composer.
  await win.waitForSelector(".chip-branch", { timeout: 5000 });
  assert.equal((await win.textContent(".chip-branch .mono"))?.trim(), "main");
  await win.click(".chip-branch");
  await win.waitForSelector(".pop-branch", { timeout: 5000 });
  await win.waitForSelector(".pop-branch .pop-i", { timeout: 5000 });
  await win.fill(".pop-branch .pop-search input", "feat/pr-demo");
  await win.keyboard.press("Enter");
  await win.waitForFunction(() => document.querySelector(".chip-branch .mono")?.textContent?.trim() === "feat/pr-demo", null, { timeout: 5000 });
  await win.waitForFunction(() => document.activeElement?.matches(".composer textarea"), null, { timeout: 3000 });
  step("branch picker ok");

  const shot = process.env.E2E_SCREENSHOT || path.join(tmp, "window.png");
  await win.screenshot({ path: shot });
  const sidecarReady = logs.join("").match(/sidecar ready in (\d+)ms/)?.[1];
  console.log(JSON.stringify({
    ok: true,
    launchToWindowMs: Math.round(tWindow),
    launchToProjectOpenMs: Math.round(tProject),
    sidecarReadyMs: sidecarReady ? Number(sidecarReady) : undefined,
    ipcRoundTripMs: Number(lat.toFixed(2)),
    screenshot: shot,
  }, null, 2));
} catch (err) {
  console.error(logs.join(""));
  throw err;
} finally {
  step("closing");
  await Promise.race([app.close(), new Promise((r) => setTimeout(r, 10_000))]);
  clearTimeout(watchdog);
  if (process.env.E2E_SCREENSHOT) fs.rmSync(tmp, { recursive: true, force: true });
  step("closed");
}
process.exit(0);
