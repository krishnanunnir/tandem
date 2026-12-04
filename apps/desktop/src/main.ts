/**
 * Electron main process: a thin, locked-down orchestrator.
 *
 * - serves the renderer from `app://harness/` (apps/web/dist)
 * - runs the pi sidecar (`sidecar.mjs --stdio`) under Electron's own Node and
 *   bridges it to the renderer over IPC (see docs/protocol.md)
 * - owns native bits: folder picker, notifications, badge, menu, power blocker,
 *   window state, and the OS-keychain-sealed credential key
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeTheme,
  nativeImage,
  Notification,
  powerSaveBlocker,
  protocol,
  safeStorage,
  screen,
  session,
  shell,
} from "electron";
import type { IpcMainInvokeEvent, MenuItemConstructorOptions, Rectangle } from "electron";
import { checkNow, getChannel, installUpdate, setChannel, startUpdater } from "./updater";
import { SidecarClient, SidecarError } from "./sidecar-client";
import type { SidecarStatus, WireEvent } from "./sidecar-client";
import { contentSecurityPolicy, renderIndex, resolveStatic } from "./static-files";

const ORIGIN = "app://harness";
const isMac = process.platform === "darwin";
const argv = process.argv.slice(app.isPackaged ? 1 : 2);
const flag = (name: string, env: string) => argv.includes(`--${name}`) || process.env[env] === "1";
const DEMO = flag("demo", "HARNESS_DEMO");
const OFFLINE = flag("offline", "HARNESS_OFFLINE");

if (process.env.HARNESS_USER_DATA) app.setPath("userData", path.resolve(process.env.HARNESS_USER_DATA));

protocol.registerSchemesAsPrivileged([
  { scheme: "app", privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: false, stream: true } },
]);
// Sandbox every renderer. `--no-sandbox` (root in containers/CI) must win, or Chromium aborts;
// windows still use Electron's sandboxed preload model either way.
if (!app.commandLine.hasSwitch("no-sandbox")) app.enableSandbox();

// ------------------------------------------------------------------ paths

const appRoot = app.getAppPath(); // apps/desktop in dev, …/app.asar when packaged
const unpacked = (p: string) => p.replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);

function rendererRoot(): string {
  const res = app.isPackaged ? process.resourcesPath : path.resolve(appRoot, "..");
  const candidates = [process.env.HARNESS_WEB_DIR, app.isPackaged ? path.join(res, "web") : path.join(res, "web", "dist")];
  for (const dir of candidates) if (dir && fs.existsSync(path.join(dir, "index.html"))) return dir;
  throw new Error("no renderer found: run `npm run build:web`");
}

function sidecarCommand(): { command: string; args: string[]; env: NodeJS.ProcessEnv } {
  const extra = ["--stdio", ...(DEMO ? ["--demo"] : []), ...(OFFLINE ? ["--offline"] : [])];
  // V8 compile cache: ~10% faster sidecar starts after the first launch (pi's module graph is large).
  const env: NodeJS.ProcessEnv = { NODE_COMPILE_CACHE: path.join(app.getPath("userData"), "compile-cache"), ...process.env, HARNESS_DESKTOP: "1" };
  delete env.HARNESS_CRED_KEY;
  delete env.ELECTRON_RUN_AS_NODE;
  // Rust host core: shipped in resources/bin when packaged, built in the repo's target/ in dev.
  if (!env.HARNESS_HOST_CORE) {
    const exe = process.platform === "win32" ? "host-core.exe" : "host-core";
    const repo = path.resolve(appRoot, "..", "..");
    const found = (app.isPackaged ? [path.join(process.resourcesPath, "bin", exe)] : [path.join(repo, "target", "release", exe), path.join(repo, "target", "debug", exe)]).find((f) => fs.existsSync(f));
    if (found) env.HARNESS_HOST_CORE = found;
  }
  if (process.env.HARNESS_SIDECAR_DEV === "1" && !app.isPackaged) {
    // Run the TypeScript sources with the system Node (≥ 22.19 strips types).
    const src = path.resolve(appRoot, "..", "..", "packages", "sidecar", "src", "main.ts");
    return { command: process.env.HARNESS_NODE || "node", args: [src, ...extra], env };
  }
  return { command: process.execPath, args: [unpacked(path.join(__dirname, "sidecar.mjs")), ...extra], env: { ...env, ELECTRON_RUN_AS_NODE: "1" } };
}

// ------------------------------------------------------ credential key

/** A random 32-byte key sealed with the OS keychain (safeStorage); undefined if unavailable. */
async function credentialKey(): Promise<string | undefined> {
  try {
    if (!(await safeStorage.isAsyncEncryptionAvailable())) return undefined;
    // On Linux without a secret service, Chromium falls back to a hard-coded password: not a keychain.
    if (process.platform === "linux" && safeStorage.getSelectedStorageBackend() === "basic_text") return undefined;
    const file = path.join(app.getPath("userData"), "keyring.bin");
    const save = async (key: string) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, await safeStorage.encryptStringAsync(key), { mode: 0o600 });
      fs.renameSync(tmp, file);
    };
    if (fs.existsSync(file)) {
      // A key that exists but cannot be unsealed is an error, not a reason to mint a new one
      // (that would orphan the stored credentials).
      const { result, shouldReEncrypt } = await safeStorage.decryptStringAsync(fs.readFileSync(file));
      if (Buffer.from(result, "base64").length !== 32) throw new Error("keyring.bin holds an invalid key");
      if (shouldReEncrypt) await save(result);
      return result;
    }
    const key = crypto.randomBytes(32).toString("base64");
    await save(key);
    return key;
  } catch (err) {
    console.error("[harness] credential key unavailable:", err);
    return undefined;
  }
}

// ----------------------------------------------------------- windows

const windows = new Set<BrowserWindow>();
const stateFile = () => path.join(app.getPath("userData"), "window-state.json");

interface WindowState {
  x?: number;
  y?: number;
  width: number;
  height: number;
  maximized?: boolean;
}

function loadWindowState(): WindowState {
  const fallback = { width: 1280, height: 840 };
  try {
    const s = JSON.parse(fs.readFileSync(stateFile(), "utf8")) as WindowState;
    if (!(s.width >= 400 && s.height >= 300)) return fallback;
    if (typeof s.x === "number" && typeof s.y === "number") {
      // Only restore a position that is still (mostly) on a connected display.
      const area = screen.getDisplayMatching({ x: s.x, y: s.y, width: s.width, height: s.height }).workArea;
      const visible = s.x < area.x + area.width - 100 && s.x + s.width > area.x + 100 && s.y >= area.y - 10 && s.y < area.y + area.height - 100;
      if (!visible) return { width: s.width, height: s.height, maximized: s.maximized };
    }
    return s;
  } catch {
    return fallback;
  }
}

function trackWindowState(win: BrowserWindow) {
  let timer: NodeJS.Timeout | undefined;
  const save = () => {
    clearTimeout(timer);
    if (win.isDestroyed() || win.isMinimized() || win.isFullScreen()) return;
    const b: Rectangle = win.isMaximized() ? win.getNormalBounds() : win.getBounds();
    try {
      const target = stateFile();
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const tmp = `${target}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ ...b, maximized: win.isMaximized() }));
      fs.renameSync(tmp, target);
    } catch {
      /* best effort */
    }
  };
  const later = () => (clearTimeout(timer), (timer = setTimeout(save, 400)));
  win.on("resize", later);
  win.on("move", later);
  win.on("maximize", save);
  win.on("unmaximize", save);
  win.on("close", save);
}

function createWindow() {
  const st = loadWindowState();
  const win = new BrowserWindow({
    x: st.x,
    y: st.y,
    width: st.width,
    height: st.height,
    minWidth: 520,
    minHeight: 400,
    show: false,
    title: "Tandem",
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#1b1a19" : "#fbfbf9",
    ...(isMac ? { titleBarStyle: "hiddenInset" as const, trafficLightPosition: { x: 16, y: 18 } } : {}),
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      spellcheck: true,
    },
  });
  windows.add(win);
  trackWindowState(win);
  let shown = false;
  const fallbackShow = setTimeout(() => show(), 4000); // never stay invisible if the page stalls
  const show = () => {
    if (shown || win.isDestroyed()) return;
    shown = true;
    clearTimeout(fallbackShow);
    if (st.maximized) win.maximize();
    win.show();
  };
  win.once("ready-to-show", show);
  // ready-to-show is unreliable on some Linux setups (e.g. virtual displays); the
  // first load finishing is not.
  win.webContents.once("did-finish-load", show);
  win.on("closed", () => {
    clearTimeout(fallbackShow);
    windows.delete(win);
  });
  win.loadURL(devUrl ? `${devUrl}/` : `${ORIGIN}/`);
  return win;
}

function mainWindow(): BrowserWindow | undefined {
  return BrowserWindow.getFocusedWindow() ?? [...windows][0];
}

const live = new Set<Notification>();
const appIcon = nativeImage.createFromPath(path.join(app.getAppPath(), "build", "icon.png"));
const cardIconDataUrl = appIcon.isEmpty() ? "" : appIcon.resize({ width: 76 }).toDataURL();
// A packaged macOS app already shows its bundle icon; an explicit icon there would be drawn a second time.
const notifyIcon = isMac && app.isPackaged ? undefined : appIcon;
const devUrl = !app.isPackaged && process.env.HARNESS_DEV_URL ? process.env.HARNESS_DEV_URL.replace(/\/+$/, "") : "";

function focusWindow(win: BrowserWindow | null) {
  if (!win || win.isDestroyed()) return focusMain();
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

const cards: BrowserWindow[] = [];
const esc = (t: string) => t.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/**
 * Tandem's own notification card, top right, for when the system refuses ours (unsigned macOS builds).
 * No scripts: clicks are links the main process catches. Resolves true when clicked.
 */
function showCard(title: string, body: string): Promise<boolean> {
  const W = 360, H = body ? 84 : 60, M = 12;
  const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
  const rawY = cards.reduce((top, c) => (c.isDestroyed() ? top : Math.max(top, c.getBounds().y + c.getBounds().height + 8)), area.y + M);
  const y = Math.min(rawY, Math.max(area.y + M, area.y + area.height - H - M));
  const card = new BrowserWindow({
    x: area.x + area.width - W - M, y, width: W, height: H,
    frame: false, resizable: false, movable: false, focusable: false, skipTaskbar: true, show: false,
    alwaysOnTop: true, hasShadow: true, roundedCorners: true, transparent: !isMac,
    ...(isMac ? { vibrancy: "popover" as const, visualEffectState: "active" as const } : { backgroundColor: "#00000000" }),
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: false },
  });
  card.setAlwaysOnTop(true, "floating");
  card.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  cards.push(card);
  const icon = cardIconDataUrl ? `<img src="${cardIconDataUrl}" alt="">` : "";
  const html = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:">
<style>
:root{color-scheme:light dark;--fg:#1d1d1f;--sub:#3c3c43cc;--bg:${isMac ? "transparent" : "#f6f6f4"};--x:#0000000f}
@media (prefers-color-scheme:dark){:root{--fg:#f5f5f7;--sub:#ebebf5bb;--bg:${isMac ? "transparent" : "#2a2928"};--x:#ffffff1a}}
html,body{margin:0;height:100%;background:var(--bg);font:13px/1.35 -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;color:var(--fg);overflow:hidden;-webkit-user-select:none;cursor:default}
${isMac ? "" : "body{border-radius:12px;border:1px solid var(--x);box-sizing:border-box}"}
a.card{display:flex;gap:11px;align-items:center;height:100%;padding:0 34px 0 13px;box-sizing:border-box;color:inherit;text-decoration:none;cursor:default}
img{width:38px;height:38px;flex:none}
.t{font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.b{color:var(--sub);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;margin-top:1px}
.text{min-width:0}
a.x{position:absolute;top:7px;right:8px;width:18px;height:18px;border-radius:9px;display:grid;place-items:center;color:var(--sub);text-decoration:none;font-size:13px;opacity:0}
body:hover a.x{opacity:1;background:var(--x)}
</style>
<a class="card" href="tandem-card:open">${icon}<div class="text"><div class="t">${esc(title)}</div>${body ? `<div class="b">${esc(body)}</div>` : ""}</div></a>
<a class="x" href="tandem-card:close" aria-label="Close">✕</a>`;
  return new Promise((resolve) => {
    let done = false;
    const finish = (clicked: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      cards.splice(cards.indexOf(card), 1);
      if (!card.isDestroyed()) card.destroy();
      resolve(clicked);
    };
    const timer = setTimeout(() => finish(false), 8000);
    card.webContents.on("will-navigate", (ev, url) => {
      ev.preventDefault();
      finish(url === "tandem-card:open");
    });
    card.on("closed", () => finish(false));
    card.once("ready-to-show", () => card.showInactive());
    void card.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
  });
}

function focusMain() {
  const win = mainWindow() ?? createWindow();
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function broadcast(channel: string, payload: unknown) {
  for (const w of windows) if (!w.isDestroyed()) w.webContents.send(channel, payload);
}

// ------------------------------------------------------------ security

function isOurUrl(url: string | undefined) {
  if (!url) return false;
  if (devUrl && (url === devUrl || url.startsWith(devUrl + "/"))) return true;
  try {
    const u = new URL(url);
    return u.protocol === "app:" && u.host === "harness";
  } catch {
    return false;
  }
}

function externalUrl(url: unknown): string | undefined {
  if (typeof url !== "string" || url.length > 8192) return undefined;
  try {
    const u = new URL(url);
    return u.protocol === "https:" || u.protocol === "http:" || u.protocol === "mailto:" ? u.toString() : undefined;
  } catch {
    return undefined;
  }
}

/** IPC must come from the top frame of one of our windows, showing our origin. */
function trusted(e: IpcMainInvokeEvent) {
  const win = BrowserWindow.fromWebContents(e.sender);
  return !!win && windows.has(win) && e.senderFrame === e.sender.mainFrame && isOurUrl(e.senderFrame?.url);
}

function hardenContents() {
  app.on("web-contents-created", (_e, contents) => {
    contents.on("will-navigate", (ev, url) => {
      if (!isOurUrl(url)) {
        ev.preventDefault();
        const ext = externalUrl(url);
        if (ext) void shell.openExternal(ext); // http(s) and mailto, same as harness:openExternal
      }
    });
    contents.on("will-redirect", (ev, url) => !isOurUrl(url) && ev.preventDefault());
    contents.on("will-attach-webview", (ev) => ev.preventDefault());
    contents.setWindowOpenHandler(({ url }) => {
      const ext = externalUrl(url);
      if (ext) void shell.openExternal(ext); // http(s) and mailto, same as harness:openExternal
      return { action: "deny" };
    });
  });

  const allowed = new Set(["clipboard-sanitized-write", "notifications"]);
  session.defaultSession.setPermissionRequestHandler((wc, permission, cb) => cb(allowed.has(permission) && isOurUrl(wc.getURL())));
  session.defaultSession.setPermissionCheckHandler((_wc, permission, origin) => allowed.has(permission) && isOurUrl(origin));
}

function registerProtocol() {
  const root = fs.realpathSync(rendererRoot());
  const csp = contentSecurityPolicy();
  const version = app.getVersion();
  let indexCache: Buffer | undefined;
  const headers = (type: string, extra: Record<string, string> = {}) => ({
    "Content-Type": type,
    "Content-Security-Policy": csp,
    "X-Content-Type-Options": "nosniff",
    "Cross-Origin-Opener-Policy": "same-origin",
    "Referrer-Policy": "no-referrer",
    ...extra,
  });
  const viewOf = (buf: Buffer) => new Uint8Array(buf.buffer as ArrayBuffer, buf.byteOffset, buf.byteLength);
  console.error(`[harness] renderer: ${root}`);

  protocol.handle("app", async (req) => {
    const url = new URL(req.url);
    if (url.host !== "harness" || (req.method !== "GET" && req.method !== "HEAD")) return new Response("forbidden", { status: 403 });
    const r = resolveStatic(root, url.pathname);
    if (r.kind === "forbidden") return new Response("forbidden", { status: 403 });
    if (r.kind === "not_found") return new Response("not found", { status: 404, headers: headers("text/plain; charset=utf-8") });
    try {
      if (r.kind === "index") {
        const body = indexCache && app.isPackaged ? indexCache : (indexCache = Buffer.from(renderIndex(r.file, version)));
        return new Response(req.method === "HEAD" ? null : viewOf(body), { headers: headers(r.type, { "Cache-Control": "no-cache" }) });
      }
      const data = req.method === "HEAD" ? null : viewOf(await fs.promises.readFile(r.file));
      return new Response(data, { headers: headers(r.type, r.immutable ? { "Cache-Control": "public, max-age=31536000, immutable" } : {}) });
    } catch {
      return new Response("not found", { status: 404, headers: headers("text/plain; charset=utf-8") });
    }
  });
}

// -------------------------------------------------------------- sidecar

let sidecar: SidecarClient | undefined;
let sidecarStarted: Promise<SidecarClient> | undefined;
const busy = new Set<string>();
let blockerId: number | undefined;

function updatePowerBlocker() {
  if (busy.size && blockerId === undefined) blockerId = powerSaveBlocker.start("prevent-app-suspension");
  else if (!busy.size && blockerId !== undefined) {
    powerSaveBlocker.stop(blockerId);
    blockerId = undefined;
  }
}

function watchEvents(events: WireEvent[]) {
  let changed = false;
  for (const ev of events) {
    const p = typeof ev.p === "string" ? ev.p : "_";
    if (ev.t === "busy" && !busy.has(p)) {
      busy.add(p);
      changed = true;
    } else if (ev.t === "idle" && busy.delete(p)) changed = true;
  }
  if (changed) updatePowerBlocker();
}

/** A sidecar call; waits through startup and restarts. */
function callSidecar(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
  if (!sidecarStarted) return Promise.reject(new SidecarError("sidecar_unavailable", "sidecar not started"));
  return sidecarStarted.then((c) => c.call(method, params));
}

function startSidecar() {
  sidecarStarted = (async () => {
    const { command, args, env } = sidecarCommand();
    // The keychain can block (e.g. a locked macOS keychain waiting on a prompt). Never let
    // it stall startup: after a few seconds start without the key (credentials then use pi's
    // own 0600 auth.json, as the pi CLI does) and say so.
    const key = await Promise.race([
      credentialKey(),
      new Promise<undefined>((r) =>
        setTimeout(() => (console.error("[harness] OS keychain did not answer within 8s; starting without the credential key"), r(undefined)), 8_000).unref(),
      ),
    ]);
    if (key) env.HARNESS_CRED_KEY = key;
    const c = (sidecar = new SidecarClient({ command, args, env, cwd: app.getPath("home") }));
    wireSidecar(c);
    c.start().catch((err) => console.error("[harness] sidecar failed to start:", err));
    return c;
  })();
}

function wireSidecar(sidecar: SidecarClient) {
  sidecar.on("events", (events) => {
    watchEvents(events);
    broadcast("harness:events", events);
  });
  sidecar.on("status", (s: SidecarStatus) => {
    if (s.state !== "ready") {
      busy.clear();
      updatePowerBlocker();
    }
    if (s.state === "ready") console.error(`[harness] sidecar ready in ${s.startupMs}ms (pid ${s.pid})`);
    else if (s.state === "restarting") console.error(`[harness] sidecar exited (${s.signal ?? s.exitCode}); restarting in ${s.retryInMs}ms`);
    broadcast("harness:events", [{ t: "sidecar", ...s }]);
  });
  sidecar.on("stderr", (text) => process.stderr.write(text.replace(/^(?=.)/gm, "[sidecar] ")));
}

// ------------------------------------------------------- folders/args

const pendingFolders: string[] = [];

function folderArgs(args: string[], cwd = process.cwd()): string[] {
  const out: string[] = [];
  for (const a of args) {
    if (!a || a.startsWith("-")) continue;
    const abs = path.resolve(cwd, a);
    if (abs === appRoot || abs === path.resolve(appRoot)) continue;
    if (fs.statSync(abs, { throwIfNoEntry: false })?.isDirectory()) out.push(abs);
  }
  return out;
}

function openFolders(dirs: string[]) {
  if (!sidecarStarted) return void pendingFolders.push(...dirs);
  for (const dir of dirs) {
    callSidecar("projects.open", { path: dir }).catch((err) => console.error(`[harness] cannot open ${dir}:`, err.message));
  }
}

// ----------------------------------------------------------------- IPC

const METHOD = /^[a-zA-Z][\w.]{0,99}$/;

function registerIpc() {
  ipcMain.handle("harness:call", async (e, method: unknown, params: unknown) => {
    if (!trusted(e)) return { ok: false, error: { code: "forbidden", message: "untrusted sender" } };
    if (typeof method !== "string" || !METHOD.test(method)) return { ok: false, error: { code: "bad_request", message: "invalid method" } };
    if (params !== undefined && (params === null || typeof params !== "object" || Array.isArray(params))) {
      return { ok: false, error: { code: "bad_request", message: "params must be an object" } };
    }
    try {
      return { ok: true, result: await callSidecar(method, (params as Record<string, unknown>) ?? {}) };
    } catch (err: any) {
      return { ok: false, error: { code: err instanceof SidecarError ? err.code : "error", message: String(err?.message ?? err) } };
    }
  });

  ipcMain.handle("harness:pickFolder", async (e) => {
    if (!trusted(e)) return null;
    const win = BrowserWindow.fromWebContents(e.sender) ?? undefined;
    const opts = { properties: ["openDirectory", "createDirectory"] as ("openDirectory" | "createDirectory")[], title: "Open Folder" };
    const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
    return r.canceled || !r.filePaths[0] ? null : r.filePaths[0];
  });

  ipcMain.handle("harness:openExternal", async (e, url: unknown) => {
    const ext = trusted(e) ? externalUrl(url) : undefined;
    if (!ext) return false;
    await shell.openExternal(ext);
    return true;
  });

  ipcMain.handle("harness:notify", (e, title: unknown, body: unknown) => {
    if (!trusted(e) || typeof title !== "string") return false;
    const win = BrowserWindow.fromWebContents(e.sender);
    const cleanTitle = title.slice(0, 200);
    const cleanBody = typeof body === "string" ? body.slice(0, 1000) : "";
    if (!Notification.isSupported()) {
      return showCard(cleanTitle, cleanBody).then((clicked) => (clicked && focusWindow(win), clicked));
    }
    const n = new Notification({ title: cleanTitle, body: cleanBody, silent: false, icon: notifyIcon });
    // Held until clicked or closed: a garbage-collected Notification loses its click handler on macOS.
    live.add(n);
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (v: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(guardTimer);
        live.delete(n);
        resolve(v);
      };
      // Guard desktop environments that never emit `close`.
      const guardTimer = setTimeout(() => done(false), 30_000);
      guardTimer.unref?.();
      n.on("click", () => {
        focusWindow(win);
        done(true);
      });
      let failed = false;
      n.on("close", () => {
        if (!failed) done(false); // macOS also sends close after failed; the card decides then
      });
      // macOS refuses notifications from apps without a Developer ID signature (dev and ad-hoc builds).
      n.on("failed", () => {
        failed = true;
        clearTimeout(guardTimer);
        live.delete(n);
        showCard(n.title, n.body).then((clicked) => {
          if (clicked) focusWindow(win);
          done(clicked);
        });
      });
      if (isMac && win && !win.isFocused()) app.dock?.bounce("informational");
      n.show();
    });
  });

  ipcMain.handle("harness:installUpdate", (e) => {
    if (trusted(e)) installUpdate();
  });
  ipcMain.handle("harness:checkUpdate", (e) => (trusted(e) ? checkNow() : false));
  ipcMain.handle("harness:getUpdateChannel", (e) => (trusted(e) ? getChannel() : "latest"));
  ipcMain.handle("harness:setUpdateChannel", (e, ch: unknown) => {
    if (!trusted(e)) return "latest";
    const value = setChannel(ch === "beta" ? "beta" : "latest");
    checkNow();
    return value;
  });

  ipcMain.handle("harness:setBadge", (e, n: unknown) => {
    if (!trusted(e)) return;
    const count = typeof n === "number" && Number.isFinite(n) ? Math.max(0, Math.min(9999, Math.floor(n))) : 0;
    app.setBadgeCount(count);
    if (isMac) app.dock?.setBadge(count ? String(count) : "");
  });
}

// ---------------------------------------------------------------- menu

function buildMenu() {
  const send = (action: string) => () => {
    const win = mainWindow();
    if (win) win.webContents.send("harness:menu", action);
    else createWindow().webContents.once("did-finish-load", function (this: Electron.WebContents) {
      this.send("harness:menu", action);
    });
  };
  const settings: MenuItemConstructorOptions = { label: isMac ? "Settings…" : "Settings", accelerator: "CmdOrCtrl+,", click: send("settings") };
  const template: MenuItemConstructorOptions[] = [
    ...(isMac
      ? [{
          label: app.name,
          submenu: [
            { role: "about" },
            { type: "separator" },
            settings,
            { type: "separator" },
            { role: "services" },
            { type: "separator" },
            { role: "hide" },
            { role: "hideOthers" },
            { role: "unhide" },
            { type: "separator" },
            { role: "quit" },
          ],
        } as MenuItemConstructorOptions]
      : []),
    {
      label: "File",
      submenu: [
        { label: "New Session", accelerator: "CmdOrCtrl+N", click: send("session.new") },
        { label: "Open Folder…", accelerator: "CmdOrCtrl+O", click: send("folder.open") },
        { type: "separator" },
        ...(isMac ? [] : [settings, { type: "separator" } as MenuItemConstructorOptions]),
        isMac ? { role: "close" } : { role: "quit" },
      ],
    },
    { role: "editMenu" },
    {
      label: "View",
      submenu: [
        { label: "Command Palette", accelerator: "CmdOrCtrl+K", click: send("palette") },
        { label: "Toggle Sidebar", accelerator: "CmdOrCtrl+B", click: send("sidebar.toggle") },
        { label: "Toggle Work Panel", accelerator: "CmdOrCtrl+J", click: send("workPanel.toggle") },
        { type: "separator" },
        { role: "reload" },
        { role: "toggleDevTools" },
        { type: "separator" },
        { role: "resetZoom" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { type: "separator" },
        { role: "togglefullscreen" },
      ],
    },
    { role: "windowMenu" },
    { role: "help", submenu: [{ label: "pi coding agent", click: () => void shell.openExternal("https://github.com/earendil-works/pi") }] },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ----------------------------------------------------------- lifecycle

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", (_e, args, cwd) => {
    focusMain();
    openFolders(folderArgs(args.slice(1), cwd));
  });
  app.on("open-file", (e, file) => {
    e.preventDefault();
    if (fs.statSync(file, { throwIfNoEntry: false })?.isDirectory()) openFolders([file]);
    if (app.isReady()) focusMain();
  });

  app.whenReady()
    .then(() => {
      hardenContents();
      if (isMac && !app.isPackaged && !appIcon.isEmpty()) app.dock?.setIcon(appIcon); // dev runs show Electron's icon otherwise
      if (!devUrl) registerProtocol();
      registerIpc();
      buildMenu();
      startSidecar(); // in parallel with the window loading
      startUpdater((s) => broadcast("harness:events", [{ t: "update", ...s }]));
      createWindow();
      openFolders([...pendingFolders.splice(0), ...folderArgs(argv)]);
      app.on("activate", () => windows.size === 0 && createWindow());
    })
    .catch((err) => {
      console.error("[harness] startup failed:", err);
      dialog.showErrorBox("Tandem failed to start", String(err?.message ?? err));
      app.exit(1);
    });

  app.on("window-all-closed", () => {
    if (!isMac) app.quit();
  });

  let quitting = false;
  app.on("will-quit", (e) => {
    for (const c of cards.splice(0)) if (!c.isDestroyed()) c.destroy();
    if (quitting || !sidecar) return;
    e.preventDefault();
    quitting = true;
    sidecar.stop(2000).finally(() => app.quit());
  });
}
