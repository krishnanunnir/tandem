/**
 * Child sessions: full sessions a parent session's agent starts and controls.
 *
 * Unlike subagents (which run inside one tool call), a child is a Host of its own
 * in the same project: its own transcript, approvals and model, openable and
 * steerable from the UI like any session. The parent agent drives it with the
 * same tools as Claude Code's started sessions: start_session, SendMessage (which
 * also reaches the parent's agents), list_sessions and stop_session.
 *
 * Notes work like Claude Code's: when a child's turn ends, a note with the head of
 * its reply goes to the parent's inbox; background agents post their
 * <task-notification> there too. Notes from turns the parent started wake the parent,
 * as one follow-up message, once it is idle and nothing it started is still working.
 * Notes from turns the user drove in the child, or that were stopped or failed, do
 * not wake it: they wait for the parent's next turn. So do all notes after
 * MAX_AUTO_WAKES wake-ups in a row with no turn from the user.
 *
 * Children are live in memory only. After a restart the parent's transcript still holds each child's id and session
 * file (in the start_session result), so SendMessage / list_sessions reopen it on demand (`revive`).
 */

import { randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { ApiError, registerMethod, samePath } from "../api.ts";
import type { App } from "../app.ts";
import { fallbackTitle } from "../host.ts";
import type { Host } from "../host.ts";
import { agentInfo, dropWorktreeIfClean, makeWorktree, resolveModel, runningAgents, sendToAgent, stopAgent } from "./subagents.ts";
import type { Worktree } from "./subagents.ts";

const MAX_CHILDREN = 10;
/** Like Claude Code's session notes: the head of the reply; list_sessions reads the rest. */
const NOTE_CHARS = 400;
const MAX_AUTO_WAKES = 8;
export const START_TOOLS = ["start_session", "session_start"];
// A week, as the desktop app; HARNESS_PROPOSAL_TTL_MS overrides it (tests).
const proposalTtl = () => Number(process.env.HARNESS_PROPOSAL_TTL_MS) || 7 * 24 * 60 * 60 * 1000;

interface Child {
  app: App;
  id: string;
  parentId: string;
  title: string;
  reportBack: boolean;
  host?: Host;
  unsub?: () => void;
  /** The running turn was started by the parent (not the user), so its note wakes the parent. */
  driven?: boolean;
  worktree?: Worktree;
  /** A session the user opened while the project's own session was busy: a full session, not driven by any parent. */
  side?: boolean;
}

const children = new Map<string, Child>();

export const childOf = (h: Host) => children.get(h.id);
/** A session started by another session's agent (a side session is the user's own). */
const startedChild = (h: Host) => !!childOf(h) && !childOf(h)!.side;

function status(c: Child) {
  const h = c.host;
  if (!h) return "starting";
  if (h.guard.pendingRequests().length) return "waiting for approval";
  return h.isBusy ? "busy" : "idle";
}

function info(c: Child, replyChars = 0) {
  const h = c.host;
  const m: any = h?.session?.model;
  const out: Record<string, unknown> = {
    id: c.id,
    parentId: c.parentId,
    title: h?.sessionName || c.title,
    status: status(c),
    sessionFile: h?.sessionFilePath,
    ...(c.side ? { side: true } : {}),
    model: m ? `${m.provider}/${m.id}` : undefined,
    ...(c.worktree ? { worktreePath: c.worktree.path, worktreeBranch: c.worktree.branch } : {}),
  };
  if (replyChars && h) out.lastReply = (h.session.getLastAssistantText() ?? "").slice(-replyChars);
  return out;
}

export const listChildren = (parentId?: string) => [...children.values()].filter((c) => !parentId || c.parentId === parentId).map((c) => info(c));

function emitChildren(app: App) {
  app.emit({ t: "children", children: listChildren() });
}

type Past = { title: string; sessionFile: string; worktree?: Worktree };

/** Children this parent started and did not stop, read from its own transcript (start_session / stop_session results). */
function pastChildren(parent: Host) {
  const out = new Map<string, Past>();
  for (const e of parent.session.sessionManager.getEntries() as any[]) {
    const m = e.type === "message" ? e.message : undefined;
    if (m?.role !== "toolResult" || m.isError) continue;
    const d = m.details ?? {};
    if (START_TOOLS.includes(m.toolName) && d.id && d.sessionFile) {
      out.set(d.id, { title: d.title ?? "Child session", sessionFile: d.sessionFile, worktree: d.worktreePath ? { path: d.worktreePath, branch: d.worktreeBranch, base: "" } : undefined });
    }
    if (["stop_session", "session_stop"].includes(m.toolName) && d.id) out.delete(d.id);
  }
  return out;
}

// ------------------------------------------------------------------- inbox

interface Inbox {
  /** Notes that wake the parent. */
  notes: string[];
  /** Notes that wait for the parent's next turn. */
  quiet: string[];
  wakes: number;
  /** The next turn is one we started. */
  ours: boolean;
  waiting?: () => void;
  unwatch: () => void;
}
const inbox = new Map<string, Inbox>();

function box(parent: Host): Inbox {
  let b = inbox.get(parent.id);
  if (b) return b;
  const nb: Inbox = { notes: [], quiet: [], wakes: 0, ours: false, unwatch: () => {} };
  // A turn starts: one the user started resets the wake count; held notes join it.
  nb.unwatch = parent.subscribe((ev) => {
    if (ev.t !== "busy") return;
    if (nb.ours) nb.ours = false;
    else nb.wakes = 0;
    if (nb.quiet.length) parent.prompt(nb.quiet.splice(0).join("\n\n"), "followUp").catch(() => {});
  });
  inbox.set(parent.id, nb);
  return nb;
}

/** Post a note to the parent: `wake` notes are delivered by settled(); others wait for its next turn. */
export function notify(parent: Host, note: string, o: { wake: boolean }) {
  const b = box(parent);
  (o.wake ? b.notes : b.quiet).push(note);
}

/** Something the parent started finished: deliver the inbox once the parent is idle and nothing it started still works. */
export function settled(parent: Host) {
  const b = inbox.get(parent.id);
  if (!b?.notes.length) return;
  // The last one still working calls settled again when it ends.
  if (runningAgents(parent.id) || [...children.values()].some((c) => c.parentId === parent.id && status(c) === "busy")) return;
  if (parent.isBusy) {
    b.waiting ??= parent.subscribe((ev) => {
      if (ev.t !== "idle") return;
      b.waiting?.();
      b.waiting = undefined;
      settled(parent);
    });
    return;
  }
  const notes = b.notes.splice(0);
  // After many wake-ups in a row with no turn from the user, notes wait for the user.
  if (b.wakes >= MAX_AUTO_WAKES) return void b.quiet.push(...notes);
  b.wakes++;
  b.ours = true;
  parent.prompt(notes.join("\n\n"), "followUp").catch(() => {});
}

function childNote(c: Child, error: string | null) {
  const reply = c.host?.session.getLastAssistantText() ?? "";
  const more = reply.length > NOTE_CHARS ? `… (cut; list_sessions with session_id ${c.id} shows the full reply)` : "";
  return `<child-session id="${c.id}" title="${c.title.replace(/"/g, "'")}">\n${error ? `(error: ${error})\n` : ""}${reply.slice(0, NOTE_CHARS) || "(no reply)"}${more}\n</child-session>\n` +
    "The child session above finished its turn. Use SendMessage to give it more work, or stop_session to close it when done.";
}

/** Wire a child's host: report back to the parent and keep the UI's list current. */
function attach(app: App, parent: Host, c: Child, h: Host) {
  c.host = h;
  c.unsub = h.subscribe((ev) => {
    if (ev.t === "sessions_changed") {
      const next = h.sessionName;
      if (next && next !== c.title) {
        c.title = next;
        emitChildren(app);
      }
      parent.emit({ t: "sessions_changed" });
      return;
    }
    if (["busy", "idle", "approval", "approval_done"].includes(ev.t)) emitChildren(app);
    if (ev.t !== "idle" || !children.has(c.id)) return;
    const error = (ev.error as string | null) ?? null;
    if (c.reportBack) notify(parent, childNote(c, ev.aborted ? "stopped" : error), { wake: !!c.driven && !ev.aborted && !error });
    c.driven = false;
    settled(parent);
  });
}

/** Find a live child/side host that currently has `sessionFile` open under `parentId`. */
export function liveChildHost(parentId: string, sessionFile: string): Host | undefined {
  for (const c of children.values()) {
    if (c.parentId === parentId && c.host && samePath(c.host.sessionFilePath, sessionFile)) return c.host;
  }
  return undefined;
}

/** A live child of `parent`, or one it started before a restart, reopened from its session file. */
async function revive(app: App, parent: Host, id: unknown): Promise<Child | undefined> {
  const live = own(parent, id);
  if (live) return live;
  const past = pastChildren(parent).get(String(id ?? ""));
  if (!past || !existsSync(past.sessionFile) || listChildren(parent.id).length >= MAX_CHILDREN) return undefined;
  const c: Child = { app, id: String(id), parentId: parent.id, title: past.title, reportBack: true, worktree: past.worktree && existsSync(past.worktree.path) ? past.worktree : undefined };
  children.set(c.id, c);
  try {
    const h = await app.startHost(c.id, c.worktree?.path ?? parent.cwd, { sessionFile: past.sessionFile, trustProject: parent.projectTrusted });
    h.setMode(parent.guard.mode);
    attach(app, parent, c, h);
    emitChildren(app);
    parent.emit({ t: "sessions_changed" });
    return c;
  } catch {
    children.delete(c.id);
    app.dropHost(c.id);
    return undefined;
  }
}

const GONE = (id: unknown) => `no session or agent ${id}. It was stopped, or its session file is gone; start a new one with start_session.`;

export async function startChild(app: App, parent: Host, o: { title: string; task: string; model?: string; reportBack?: boolean; context?: "fork" | "fresh"; useWorktree?: boolean }) {
  if (startedChild(parent)) throw new ApiError("bad_request", "a child session cannot start child sessions");
  if (listChildren(parent.id).length >= MAX_CHILDREN) throw new ApiError("bad_request", `at most ${MAX_CHILDREN} live child sessions; stop one first`);
  const title = o.title.trim().slice(0, 80) || fallbackTitle(o.task) || "Child session";
  const c: Child = { app, id: `${parent.id}-${randomBytes(3).toString("hex")}`.slice(-64), parentId: parent.id, title, reportBack: o.reportBack !== false };
  children.set(c.id, c);
  emitChildren(app);
  try {
    if (o.useWorktree) c.worktree = await makeWorktree(parent.cwd, `session-${c.id.slice(-6)}`);
    const cwd = c.worktree?.path ?? parent.cwd;
    const from = parent.session.sessionFile;
    const psm = parent.session.sessionManager;
    // fork: the child starts from a copy of this conversation (pi patches the open session_start call).
    const sessionManager = o.context !== "fork" ? undefined : from
      ? SessionManager.forkFrom(from, cwd, undefined, { parentSession: from })
      : SessionManager.inMemory(cwd, undefined, [psm.getHeader(), ...psm.getEntries()].filter(Boolean) as any);
    const h = await app.startHost(c.id, cwd, { sessionManager, parentSession: from, trustProject: parent.projectTrusted });
    h.rename(title);
    h.setMode(parent.guard.mode);
    const m = resolveModel(parent, o.model);
    if (m) await h.setModel(m.provider, m.id);
    attach(app, parent, c, h);
    c.driven = true;
    await h.prompt(o.task);
    parent.emit({ t: "sessions_changed" });
    emitChildren(app);
    return info(c);
  } catch (err) {
    await stopChild(app, c.id).catch(() => {});
    throw err;
  }
}

/**
 * Open a session (a saved one, or a new one) in a host of its own, so the project's busy session keeps running,
 * like switching sessions in Claude. The UI stops it again when the user leaves it while it is idle.
 */
export async function openSide(app: App, parent: Host, sessionFile?: string) {
  if (sessionFile) {
    const live = [...children.values()].find((c) => c.host && samePath(c.host.sessionFilePath, sessionFile));
    if (live) return info(live);
    if (!parent.sessionFile(sessionFile)) throw new ApiError("not_found", "unknown session");
  }
  if (listChildren(parent.id).length >= MAX_CHILDREN) throw new ApiError("bad_request", `at most ${MAX_CHILDREN} sessions open at once; stop one first`);
  const c: Child = { app, id: `${parent.id}-${randomBytes(3).toString("hex")}`.slice(-64), parentId: parent.id, title: "Session", reportBack: false, side: true };
  children.set(c.id, c);
  try {
    const h = await app.startHost(c.id, parent.cwd, { sessionFile, trustProject: parent.projectTrusted });
    h.setMode(parent.guard.mode);
    c.title = h.sessionName || "Session";
    attach(app, parent, c, h);
    emitChildren(app);
    parent.emit({ t: "sessions_changed" });
    return info(c);
  } catch (err) {
    await stopChild(app, c.id).catch(() => {});
    throw err;
  }
}

export async function stopChild(app: App, id: string) {
  const c = children.get(id);
  if (!c) throw new ApiError("not_found", `no live child session ${id}`);
  children.delete(id);
  c.unsub?.();
  app.dropHost(id);
  await c.host?.dispose().catch(() => {});
  // Like Claude Code: a worktree with no changes goes away with its session; one with changes stays.
  if (c.worktree) await dropWorktreeIfClean(c.worktree).catch(() => false);
  emitChildren(app);
  (await app.host(c.parentId).catch(() => undefined))?.emit({ t: "sessions_changed" });
  return listChildren();
}

const ok = (text: string, details: Record<string, unknown> = {}) => ({ content: [{ type: "text", text }], details });
const fail = (text: string) => ({ content: [{ type: "text", text: `error: ${text}` }], details: {}, isError: true });
const own = (parent: Host, id: unknown) => {
  const c = children.get(String(id ?? ""));
  return c && c.parentId === parent.id ? c : undefined;
};

const watched = new WeakSet<App>();

/** Tools a session uses to run child sessions and reach its agents. A child session gets them without start_session. */
export function childTools(app: App, parent: Host) {
  // The maps are module-wide; forget an App's children and inboxes when it closes (its hosts are disposed with it).
  if (!watched.has(app)) {
    watched.add(app);
    app.onDispose(() => {
      for (const c of [...children.values()]) if (c.app === app) (c.unsub?.(), children.delete(c.id));
      for (const [pid, b] of [...inbox.entries()]) {
        if (!app.store.data.projects.some((p) => p.id === pid)) continue;
        b.unwatch();
        b.waiting?.();
        inbox.delete(pid);
      }
    });
  }
  const tools = [
    {
      name: "start_session",
      label: "Start session",
      description:
        "Start a full session in this project that works on its own while you continue, for a task of its own. Unlike Agent, it " +
        "keeps its context between turns and the user can open, talk to and stop it. When it ends a turn, a note quoting the first " +
        `${NOTE_CHARS} characters of its reply reaches you once you are idle and nothing you started is still working (unless ` +
        "report_back is false); notes from turns the user drove there, or that were stopped or failed, wait for your next turn. " +
        "context: fresh (default) starts it with only `prompt`; fork gives it a copy of this conversation. use_worktree runs it in " +
        "its own git worktree. Returns the session id for SendMessage / list_sessions / stop_session.\n\n" +
        "initiation says whose task it is: offer (default) for a task the user named in their latest message: it asks them " +
        "\"New session\" or \"Do it here\" and waits; on \"Do it here\", do the task in this session. user_asked starts it now " +
        "because the user told you to. own_initiative proposes work the user has not asked for as a card they may start later; " +
        "the call returns at once.",
      promptSnippet: "start_session: start a full session that runs in parallel; reach it with SendMessage, list_sessions, stop_session",
      parameters: Type.Object({
        title: Type.String({ description: "Short title shown in the sidebar" }),
        prompt: Type.String({ description: "First message to the session: the complete brief, with the context it needs" }),
        model: Type.Optional(Type.String({ description: "Model: an alias such as sonnet, provider/model id, or inherit (default)" })),
        context: Type.Optional(Type.Union([Type.Literal("fresh"), Type.Literal("fork")], { description: "fresh (default): only the prompt; fork: a copy of this conversation" })),
        use_worktree: Type.Optional(Type.Boolean({ description: "Run the session in its own git worktree" })),
        report_back: Type.Optional(Type.Boolean({ description: "Send its notes back to you (default true)" })),
        initiation: Type.Optional(Type.Union([Type.Literal("offer"), Type.Literal("user_asked"), Type.Literal("own_initiative")], { description: "offer (default): ask the user first; user_asked: start now; own_initiative: propose it as a card" })),
      }),
      async execute(toolCallId: string, p: any, signal?: AbortSignal) {
        const start = () => startChild(app, parent, {
          title: String(p.title ?? ""), task: String(p.prompt ?? p.task ?? ""), model: p.model, reportBack: p.report_back,
          context: p.context === "fork" ? "fork" : "fresh", useWorktree: !!p.use_worktree,
        });
        const started = (r: any) => `Started session ${r.id} ("${r.title}") on ${r.model ?? "the default model"}${r.worktreePath ? ` in worktree ${r.worktreePath} (branch ${r.worktreeBranch})` : ""}.`;
        const initiation = p.initiation === "user_asked" || p.initiation === "own_initiative" ? p.initiation : "offer";
        const card = (id: string) => ({
          id: randomUUID(), toolCallId: id, toolName: "start_session", input: p, createdAt: Date.now(),
          reason: initiation === "offer" ? "Start this task in a new session, or do it here?" : "Proposed task: start it in a new session?",
        });
        const ask = (id: string, s?: AbortSignal) => parent.guard.request(card(id), s);
        try {
          if (initiation === "own_initiative") {
            // Like the desktop app's proposal card: the call returns at once; the session starts if and when the user accepts.
            const proposalId = `proposal_${randomUUID().slice(0, 8)}`;
            const req = card(proposalId);
            // Proposals expire after a week if the user never acts on them.
            const expire = setTimeout(() => parent.guard.resolve(req.id, { allow: false, feedback: "expired" }), proposalTtl());
            expire.unref?.();
            parent.guard.request(req).then(async (d) => {
              clearTimeout(expire);
              if (!d.allow) return;
              const r = await start().catch((e: any) => ({ error: String(e?.message ?? e) }));
              notify(parent, `<child-session id="${(r as any).id ?? ""}" title="${String(p.title ?? "")}">\nThe user started your proposed task ${proposalId}. ${"error" in r ? `It failed to start: ${r.error}` : started(r)}\n</child-session>`, { wake: false });
              settled(parent);
            });
            return ok(`Proposed "${p.title}" to the user as a card (proposal_id: ${proposalId}); they may start it later. Carry on with your own work.`, { proposalId });
          }
          if (initiation === "offer") {
            const d = await ask(toolCallId, signal);
            if (!d.allow) {
              const why = d.feedback?.trim();
              return ok(why === "interrupted" ? "The offer was interrupted; no session started." : `The user chose "Do it here": no session started. Do the task in this session yourself.${why ? ` They said: ${why}` : ""}`);
            }
          }
          const r = await start();
          return ok(started(r), r);
        } catch (e: any) {
          return fail(e?.message ?? String(e));
        }
      },
    },
    {
      name: "SendMessage",
      label: "Send message",
      description:
        "Send a message to a session you started (its id), or to an agent (its agentId). A busy session queues it as a follow-up; " +
        "a running agent sees it at its next tool round; a finished agent resumes in the background with its context, and you " +
        "are notified when it completes.",
      parameters: Type.Object({
        to: Type.String({ description: "Session id or agentId" }),
        message: Type.String(),
        summary: Type.Optional(Type.String({ description: "A 5-10 word recap of the message, shown in the UI" })),
      }),
      async execute(_id: string, p: any) {
        const to = String(p.to ?? "");
        const text = String(p.message ?? "");
        if (!text.trim()) return fail("message required");
        let toAgent: string | undefined;
        try {
          toAgent = await sendToAgent(parent, to, text);
        } catch (e: any) {
          return fail(e?.message ?? String(e));
        }
        if (toAgent) return ok(toAgent);
        const c = startedChild(parent) ? undefined : await revive(app, parent, to);
        if (!c?.host) return fail(GONE(to));
        c.driven = true;
        const r = await c.host.prompt(text, "followUp");
        return ok(r === "started" ? "Sent; the session started a new turn." : "Queued as a follow-up to its current turn.");
      },
    },
    {
      name: "TaskStop",
      label: "Stop task",
      description: "Stop a running background agent by its agentId.",
      parameters: Type.Object({ task_id: Type.String() }),
      async execute(_id: string, p: any) {
        try {
          return stopAgent(parent, String(p.task_id ?? "")) ? ok(`Stopped ${p.task_id}.`) : fail(`no agent ${p.task_id}`);
        } catch (e: any) {
          return fail(e?.message ?? String(e));
        }
      },
    },
    {
      name: "list_sessions",
      label: "List sessions",
      description: "Status of the sessions you started (busy, waiting for approval, idle), their model and the end of their last reply, and of your agents (running, completed). Pass session_id for one with a longer reply.",
      parameters: Type.Object({ session_id: Type.Optional(Type.String()) }),
      async execute(_id: string, p: any) {
        const mine = agentInfo(parent);
        const id = p.session_id;
        const agent = mine.find((a) => a.id === id);
        if (agent) return ok(JSON.stringify(agent, null, 1));
        if (id) {
          const c = await revive(app, parent, id);
          return c ? ok(JSON.stringify(info(c, 8000), null, 1)) : fail(GONE(id));
        }
        const list: Record<string, unknown>[] = [...children.values()].filter((c) => c.parentId === parent.id).map((c) => info(c, 600));
        // Sessions from before a restart: not running, but SendMessage / list_sessions reopen them.
        for (const [cid, x] of pastChildren(parent)) if (!children.has(cid) && existsSync(x.sessionFile)) list.push({ id: cid, title: x.title, status: "not running (Tandem restarted); SendMessage resumes it", sessionFile: x.sessionFile });
        list.push(...mine);
        return ok(list.length ? JSON.stringify(list, null, 1) : "No sessions or agents.");
      },
    },
    {
      name: "stop_session",
      label: "Stop session",
      description: "Stop and close a session you started. Its transcript stays in the sidebar under this session; its worktree is removed if it changed nothing.",
      parameters: Type.Object({ session_id: Type.String() }),
      async execute(_id: string, p: any) {
        const id = String(p.session_id ?? "");
        if (own(parent, id)) await stopChild(app, id);
        else if (!pastChildren(parent).has(id)) return fail(GONE(id));
        return ok(`Stopped ${id}.`, { id });
      },
    },
  ];
  // A started session cannot start sessions, but still reaches its own agents.
  return startedChild(parent) ? tools.filter((t) => t.name === "SendMessage" || t.name === "TaskStop") : tools;
}

export const CHILD_TOOLS = ["start_session", "SendMessage", "TaskStop", "list_sessions", "stop_session"];

export function registerChildren() {
  registerMethod("children.list", () => listChildren());
  registerMethod("children.stop", (p, app) => stopChild(app, String(p.id ?? "")));
  registerMethod("session.openSide", async (p, app) => {
    const parent = await app.host(typeof p.projectId === "string" ? p.projectId : undefined);
    if (childOf(parent)) throw new ApiError("bad_request", "open it from the project's own session");
    return openSide(app, parent, typeof p.path === "string" && p.path ? p.path : undefined);
  });
}

/** state.child for child hosts, so the UI can link back to the parent. */
export function childState(h: Host) {
  const c = childOf(h);
  return c ? { child: { parentId: c.parentId, title: c.title, reportBack: c.reportBack, ...(c.side ? { side: true } : {}) } } : {};
}
