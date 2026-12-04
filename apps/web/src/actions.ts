/** Commands that talk to the sidecar for the active project. */

import { app, toast } from "./store";
import { call } from "./transport";
import type { ChildInfo, Mode, ModelsList, State } from "./types";
import { composer } from "./components/composerApi";

export const MODE_INFO: Record<Mode, { label: string; icon: string; desc: string }> = {
  ask: { label: "Ask before edits", icon: "shield", desc: "Reads run freely inside the project. Tandem asks before editing files or running commands." },
  acceptEdits: { label: "Accept edits", icon: "edit", desc: "File edits inside the project run automatically. Commands still ask." },
  plan: { label: "Plan mode", icon: "plan", desc: "Read-only. Tandem investigates and proposes a plan for you to approve before anything changes." },
  bypass: { label: "Bypass permissions", icon: "bolt", desc: "Everything runs without asking. Use only in a sandbox or a throwaway checkout." },
};
export const MODE_ORDER: Mode[] = ["ask", "acceptEdits", "plan", "bypass"];

const pid = () => app.v.activeId ?? undefined;
const rootPid = () => app.projectOf(app.v.activeId) ?? undefined;

/** Project-scoped call on the active view (or its child host). */
export function pcall<T = any>(method: string, params: object = {}): Promise<T> {
  return call<T>(method, { projectId: pid(), ...params });
}

/** Call with a toast on failure; resolves to null on error. */
export async function act<T = any>(method: string, params: object = {}, okMsg?: string): Promise<T | null> {
  try {
    const r = await pcall<T>(method, params);
    if (okMsg) toast(okMsg);
    return r;
  } catch (e: any) {
    toast(/unknown method/i.test(e?.message ?? "") ? `Not available in this version (${method})` : e?.message ?? String(e));
    return null;
  }
}

/** Project-level action (always targets the owning project even when a child/side session is active). */
export async function projectAct<T = any>(method: string, params: object = {}, okMsg?: string, targetProjectId?: string): Promise<T | null> {
  return act<T>(method, { projectId: targetProjectId ?? rootPid(), ...params }, okMsg);
}

export function applyState(st: State | null | undefined) {
  if (st && app.active) {
    app.active.applyState(st);
  }
}

export async function setMode(mode: Mode, notify = true) {
  const st = await act<State>("mode.set", { mode });
  if (st) {
    applyState(st);
    if (notify) toast(MODE_INFO[mode].label);
  }
}

export function cycleMode() {
  const cur = app.active?.getSnapshot().state?.mode ?? "ask";
  if (cur === "bypass") return setMode("ask");
  const i = MODE_ORDER.indexOf(cur);
  // Bypass is never reached by cycling: it must be picked explicitly.
  return setMode(MODE_ORDER[(i + 1) % 3]);
}

/** Returns true if the message was accepted for sending (false if blocked so the composer keeps the draft). */
export function sendText(text: string, opts: { as?: "steer" | "followUp"; images?: { data: string; mimeType: string }[]; urls?: string[] } = {}): boolean {
  const ps = app.active;
  if (!ps) {
    toast("Open a project folder first");
    return false;
  }
  // `!cmd` runs a shell command in the project (output joins the context); `!!cmd` keeps it out.
  const sh = /^(!!?)\s*([\s\S]+)$/.exec(text.trim());
  if (sh && !opts.images?.length) {
    pcall("bash", { command: sh[2], exclude: sh[1] === "!!" }).catch((e) => toast(e.message));
    return true;
  }
  const v = ps.getSnapshot();
  const isSlash = text.trimStart().startsWith("/") && !opts.images?.length;
  if (!v.state?.model && !isSlash) {
    openSettings("models");
    toast("Add an API key or model first");
    return false;
  }
  if (opts.urls?.length) ps.expectImages(text, opts.urls);
  const wasBusy = v.busy;
  if (!wasBusy) ps.markSending();
  pcall<{ status: string }>("prompt", { text, as: wasBusy ? opts.as ?? "followUp" : undefined, images: opts.images?.length ? opts.images : undefined })
    .then((r) => {
      if (r?.status === "queued") toast(opts.as === "steer" ? "Steering the current turn" : "Queued for after this turn");
    })
    .catch((e) => {
      toast(e.message);
      if (!wasBusy) ps.markSendFailed();
    });
  return true;
}

export async function stop() {
  await act("abort", {});
}

export async function approve(id: string, action: "once" | "session" | "project" | "deny", feedback?: string) {
  const ps = app.active;
  ps?.removeApproval(id);
  pcall("approve", { id, allow: action !== "deny", remember: action === "session" || action === "project" ? action : undefined, feedback }).catch((e) => toast(e.message));
  if (action === "project") toast("Saved for this project · manage in Settings → Permissions");
}

export function respondUi(id: string, response: { cancelled?: boolean; value?: string; confirmed?: boolean; answers?: string[] }) {
  const ps = app.active;
  ps?.removePrompt(id);
  pcall("ui.respond", { id, ...response }).catch((e) => toast(e.message));
}

export function sendTuiInput(id: string, data: string) {
  pcall("ui.tuiInput", { id, data }).catch(() => {});
}

export function resizeTui(id: string, cols: number, rows: number) {
  pcall("ui.tuiResize", { id, cols, rows }).catch(() => {});
}

/** Session actions belong to the parent while a child session is open. A side session left idle is closed. */
async function leaveChild() {
  const c = app.child(app.v.activeId);
  if (!c) return;
  await app.activate(c.parentId);
  if (c.side && !app.project(c.id).getSnapshot().busy) call("children.stop", { id: c.id }).catch(() => {});
}

/** The project's session is busy: open this one in a host of its own so that turn keeps running, as Claude does. */
async function openSide(path?: string) {
  const c = await projectAct<ChildInfo>("session.openSide", path ? { path } : {});
  if (!c) return false;
  app.setChildren([...app.v.children.filter((x) => x.id !== c.id), c]);
  await app.activate(c.id);
  return true;
}

let newSessionInflight: Promise<void> | null = null;

export function newSession(targetProjectId?: string): Promise<void> {
  if (newSessionInflight) return newSessionInflight;
  const switching = !!targetProjectId && app.projectOf(app.v.activeId) !== targetProjectId;
  const cur = app.active;
  if (!switching && !cur) return Promise.resolve();
  const snap = !switching ? cur!.getSnapshot() : null;
  // Already on an empty, idle session: focus and pulse the composer right away with zero RPC.
  if (snap && snap.loaded && !snap.hasItems && !snap.busy && !snap.approvals.length) {
    composer.focus();
    composer.pulse();
    return Promise.resolve();
  }
  let done = false;
  const run = (async () => {
    try {
      if (switching && targetProjectId) {
        await app.activate(targetProjectId);
      }
      const curChild = app.child(app.v.activeId);
      const curSnap = app.active?.getSnapshot();
      if (curChild && app.project(curChild.parentId).getSnapshot().busy) {
        // Parent is busy: open a fresh side session directly without flashing the parent transcript.
        const prevId = curChild.side && !curSnap?.busy ? curChild.id : null;
        if (prevId && app.v.children.length >= 8) await call("children.stop", { id: prevId }).catch(() => {});
        const ok = await openSide();
        if (ok && prevId && app.child(prevId)) call("children.stop", { id: prevId }).catch(() => {});
        requestAnimationFrame(() => (composer.focus(), composer.pulse()));
        return;
      }
      await leaveChild();
      const ps = app.active;
      if (!ps) return;
      const pv = ps.getSnapshot();
      if (pv.busy) {
        await openSide();
        requestAnimationFrame(() => (composer.focus(), composer.pulse()));
        return;
      }
      if (pv.loaded && !pv.hasItems && !pv.approvals.length) {
        composer.focus();
        composer.pulse();
        return;
      }
      const st = await act<State>("session.new");
      if (st) applyState(st);
      requestAnimationFrame(() => (composer.focus(), composer.pulse()));
    } finally {
      done = true;
      newSessionInflight = null;
    }
  })();
  if (!done) newSessionInflight = run;
  return run;
}

/** Resolves to true when the session was opened (the sidebar keeps its optimistic highlight only then). */
export async function openSession(path: string, targetProjectId?: string): Promise<boolean> {
  // A live child session opens in its own view; its file must not be loaded into the parent too.
  const live = app.v.children.find((c) => c.sessionFile === path);
  if (live) {
    await app.activate(live.id);
    requestAnimationFrame(() => composer.focus({ soft: true }));
    return true;
  }
  if (targetProjectId && app.projectOf(app.v.activeId) !== targetProjectId) {
    await app.activate(targetProjectId);
  }
  await leaveChild();
  const ps = app.active;
  if (!ps) return false;
  const v = ps.getSnapshot();
  if (path === v.state?.sessionFile) {
    requestAnimationFrame(() => composer.focus({ soft: true }));
    return false;
  }
  if (v.busy) {
    const ok = await openSide(path);
    if (ok) requestAnimationFrame(() => composer.focus({ soft: true }));
    return ok;
  }
  const st = await act<State>("session.open", { path });
  if (st) {
    applyState(st);
    requestAnimationFrame(() => composer.focus({ soft: true }));
  }
  return !!st;
}

export async function renameSession(name: string, path?: string, targetProjectId?: string) {
  const st = path
    ? await projectAct<State>("session.rename", { name, path }, undefined, targetProjectId)
    : await act<State>("session.rename", { name });
  if (st) {
    if (!path) applyState(st);
    const parent = targetProjectId ?? rootPid();
    if (parent) app.project(parent).bumpSessions();
    app.active?.bumpSessions();
  }
}

export async function compact(instructions?: string) {
  if (app.active?.getSnapshot().busy) return toast("Wait for the current turn to finish");
  const st = await act<State>("compact", instructions ? { instructions } : {});
  if (st) applyState(st);
}

let modelsCache: ModelsList | null = null;
export async function loadModels(force = false): Promise<ModelsList | null> {
  if (modelsCache && !force) return modelsCache;
  try {
    modelsCache = await call<ModelsList>("models.list");
  } catch (e: any) {
    toast(e.message);
  }
  return modelsCache;
}
export const setModelsCache = (m: ModelsList) => (modelsCache = m);

export async function refreshState() {
  try {
    applyState(await pcall<State>("state"));
  } catch {
    /* ignore */
  }
}

// ---------------------------------------------------------------- UI bus
// Lightweight global UI commands (modals, palette, popovers) without a state library.

type UiCmd =
  | { t: "settings"; tab?: string; focus?: string }
  | { t: "palette" }
  | { t: "orchestrate" }
  | { t: "text"; title: string; text: string }
  | { t: "model" }
  | { t: "branch" }
  | { t: "rewind" }
  | { t: "rename" }
  | { t: "workpanel"; tab?: string }
  | { t: "sidebar" };

const uiListeners = new Set<(c: UiCmd) => void>();
export const onUi = (f: (c: UiCmd) => void) => {
  uiListeners.add(f);
  return () => void uiListeners.delete(f);
};
export const ui = (c: UiCmd) => uiListeners.forEach((f) => f(c));
export const openSettings = (tab?: string, focus?: string) => ui({ t: "settings", tab, focus });
