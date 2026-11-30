/** Commands that talk to the sidecar for the active project. */

import { app, toast } from "./store";
import { call } from "./transport";
import type { ChildInfo, Mode, ModelsList, State } from "./types";

export const MODE_INFO: Record<Mode, { label: string; icon: string; desc: string }> = {
  ask: { label: "Ask before edits", icon: "shield", desc: "Reads run freely inside the project. Tandem asks before editing files or running commands." },
  acceptEdits: { label: "Accept edits", icon: "edit", desc: "File edits inside the project run automatically. Commands still ask." },
  plan: { label: "Plan mode", icon: "plan", desc: "Read-only. Tandem investigates and proposes a plan for you to approve before anything changes." },
  bypass: { label: "Bypass permissions", icon: "bolt", desc: "Everything runs without asking. Use only in a sandbox or a throwaway checkout." },
};
export const MODE_ORDER: Mode[] = ["ask", "acceptEdits", "plan", "bypass"];

const pid = () => app.v.activeId ?? undefined;

/** Project-scoped call on the active project. */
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

export function sendText(text: string, opts: { as?: "steer" | "followUp"; images?: { data: string; mimeType: string }[]; urls?: string[] } = {}) {
  const ps = app.active;
  if (!ps) return;
  // `!cmd` runs a shell command in the project (output joins the context); `!!cmd` keeps it out.
  const sh = /^(!!?)\s*([\s\S]+)$/.exec(text.trim());
  if (sh && !opts.images?.length) {
    pcall("bash", { command: sh[2], exclude: sh[1] === "!!" }).catch((e) => toast(e.message));
    return;
  }
  const v = ps.getSnapshot();
  if (!v.state?.model) {
    openSettings("models");
    toast("Add an API key first");
    return;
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

/** Session actions belong to the parent while a child session is open. A side session left idle is closed. */
async function leaveChild() {
  const c = app.child(app.v.activeId);
  if (!c) return;
  await app.activate(c.parentId);
  if (c.side && !app.project(c.id).getSnapshot().busy) call("children.stop", { id: c.id }).catch(() => {});
}

/** The project's session is busy: open this one in a host of its own so that turn keeps running, as Claude does. */
async function openSide(path?: string) {
  const c = await act<ChildInfo>("session.openSide", path ? { path } : {});
  if (!c) return false;
  app.setChildren([...app.v.children.filter((x) => x.id !== c.id), c]);
  await app.activate(c.id);
  return true;
}

export async function newSession() {
  await leaveChild();
  const ps = app.active;
  if (!ps) return;
  if (ps.getSnapshot().busy) return void (await openSide());
  const st = await act<State>("session.new");
  if (st) applyState(st);
}

/** Resolves to true when the session was opened (the sidebar keeps its optimistic highlight only then). */
export async function openSession(path: string): Promise<boolean> {
  // A live child session opens in its own view; its file must not be loaded into the parent too.
  const live = app.v.children.find((c) => c.sessionFile === path);
  if (live) return app.activate(live.id).then(() => true);
  await leaveChild();
  const ps = app.active;
  if (!ps) return false;
  const v = ps.getSnapshot();
  if (path === v.state?.sessionFile) return false;
  if (v.busy) return openSide(path);
  const st = await act<State>("session.open", { path });
  if (st) applyState(st);
  return !!st;
}

export async function renameSession(name: string, path?: string) {
  const st = await act<State>("session.rename", path ? { name, path } : { name });
  if (st) {
    applyState(st);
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
  | { t: "rewind" }
  | { t: "rename" }
  | { t: "workpanel"; tab?: string }
  | { t: "openFolder" }
  | { t: "sidebar" };

const uiListeners = new Set<(c: UiCmd) => void>();
export const onUi = (f: (c: UiCmd) => void) => {
  uiListeners.add(f);
  return () => void uiListeners.delete(f);
};
export const ui = (c: UiCmd) => uiListeners.forEach((f) => f(c));
export const openSettings = (tab?: string, focus?: string) => ui({ t: "settings", tab, focus });
