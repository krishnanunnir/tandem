/**
 * Event store. One ProjectStore per project turns the wire event stream into
 * an append-only list of immutable transcript items; React reads it through
 * useSyncExternalStore. All notifications are coalesced to one per animation
 * frame, and streaming deltas are buffered and applied at that same flush, so
 * a burst of tokens costs one render of the one live block.
 */

import { useSyncExternalStore } from "react";
import type { AgentRecord, ApprovalReq, ChildInfo, ExtensionUiState, Project, Snapshot, State, UiPromptReq, WireEvent, WireMessage } from "./types";
import { call, desktop, tryCall } from "./transport";
import { fmtDuration, fmtTokens, storage } from "./util";
import { composer } from "./components/composerApi";

const EMPTY_EXT_UI: ExtensionUiState = { statuses: {}, workingMessage: null, widgets: [], title: null };

// ------------------------------------------------------------------ items

export interface ToolView {
  id: string;
  name: string;
  args: any;
  state: "running" | "waiting" | "ok" | "fail" | "denied";
  text: string | null;
  partial: string | null;
  isError: boolean;
  details?: any;
  ms?: number;
  startedAt: number;
  autoOpen?: boolean;
}

export type Item =
  | { kind: "user"; id: string; text: string; images: string[]; imageCount: number }
  | { kind: "thinking"; id: string; text: string; done: boolean; secs?: number; start: number }
  | { kind: "text"; id: string; text: string; done: boolean }
  | { kind: "tools"; id: string; tools: ToolView[] }
  | { kind: "notice"; id: string; level: "err" | "info"; text: string; retry?: string }
  | { kind: "bash"; id: string; command: string; output: string; exitCode?: number | null; running?: boolean; excluded?: boolean; cancelled?: boolean; ms?: number }
  | { kind: "note"; id: string; label: string; title: string; summary: string; action?: string }
  | { kind: "custom"; id: string; text: string }
  | { kind: "meta"; id: string; bits: string[]; copy: string };

export interface ProjectView {
  id: string;
  loaded: boolean;
  loadError: string | null;
  state: State | null;
  items: Item[];
  hasItems: boolean;
  firstUserText: string;
  bashCount: number;
  approvals: ApprovalReq[];
  prompts: UiPromptReq[];
  extUi: ExtensionUiState;
  busy: boolean;
  compacting: boolean;
  turnStart: number | null;
  queue: { steering: string[]; followUp: string[] };
  agents: AgentRecord[];
  planBar: boolean;
  sessionsVersion: number;
  /** Bumped on every reset; lets views drop per-session local state. */
  epoch: number;
}

const DENIED = /declined|denied|plan mode/i;

let seq = 0;
const nid = (p: string) => p + ++seq;

/** Schedule `fn` on the next frame; falls back to a timer in background tabs (rAF is paused there). */
function nextFrame(fn: () => void) {
  if (typeof document !== "undefined" && document.hidden) setTimeout(fn, 60);
  else requestAnimationFrame(fn);
}

export class ProjectStore {
  readonly id: string;
  /** Events may have been missed (the connection dropped while this store was in the background): reload when opened. */
  stale = false;
  private view: ProjectView;
  private published: ProjectView;
  private publishedMeta: ProjectView;
  private items: Item[] = [];
  private itemsOwned = true;
  private idx = new Map<string, number>();
  private toolLoc = new Map<string, string>();
  private openGroup: string | null = null;
  private live: { id: string; blocks: Map<number, string> } | null = null;
  private pending = new Map<string, string>();
  private listeners = new Set<() => void>();
  private metaListeners = new Set<() => void>();
  private metaDirty = false;
  private queued = false;
  private turnTokens = 0;
  private lastModel = "";
  lastUserText = "";
  private pendingImages: { text: string; urls: string[] }[] = [];
  onChange?: (v: ProjectView) => void;

  constructor(id: string) {
    this.id = id;
    this.view = {
      id,
      loaded: false,
      loadError: null,
      state: null,
      items: [],
      hasItems: false,
      firstUserText: "",
      bashCount: 0,
      approvals: [],
      prompts: [],
      extUi: EMPTY_EXT_UI,
      busy: false,
      compacting: false,
      turnStart: null,
      queue: { steering: [], followUp: [] },
      agents: [],
      planBar: false,
      sessionsVersion: 0,
      epoch: 0,
    };
    this.published = this.view;
    this.publishedMeta = this.view;
  }

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };
  getSnapshot = () => this.published;

  /** Subscribe only to non-streaming metadata changes (never fires on text/thinking token deltas). */
  subscribeMeta = (fn: () => void) => {
    this.metaListeners.add(fn);
    return () => this.metaListeners.delete(fn);
  };
  getMetaSnapshot = () => this.publishedMeta;

  private set(patch: Partial<ProjectView>) {
    this.view = { ...this.view, ...patch };
    this.metaDirty = true;
    this.schedule();
  }

  private schedule() {
    if (this.queued) return;
    this.queued = true;
    nextFrame(() => this.flush());
  }

  /** Apply buffered deltas and publish one consistent snapshot. */
  flush() {
    this.queued = false;
    if (this.pending.size) {
      for (const [id, d] of this.pending) {
        const it = this.getItem(id);
        if (it && (it.kind === "text" || it.kind === "thinking")) this.replace({ ...it, text: it.text + d });
        else if (it && it.kind === "bash" && it.output.length < 200_000) this.replace({ ...it, output: (it.output + d).slice(0, 200_000) });
      }
      this.pending.clear();
    }
    if (this.view.items !== this.items) this.view = { ...this.view, items: this.items };
    this.itemsOwned = false;
    if (this.published === this.view) return;
    this.published = this.view;
    if (this.metaDirty) {
      this.metaDirty = false;
      this.publishedMeta = this.view;
      this.onChange?.(this.view);
      for (const fn of this.metaListeners) fn();
    }
    for (const fn of this.listeners) fn();
  }

  // ------------------------------------------------------------ item ops

  private own() {
    if (!this.itemsOwned) {
      this.items = this.items.slice();
      this.itemsOwned = true;
    }
    this.schedule();
  }
  private push(it: Item) {
    this.own();
    this.idx.set(it.id, this.items.length);
    this.items.push(it);
    if (!this.view.hasItems) this.set({ hasItems: true });
    if (it.kind === "user" && !this.view.firstUserText && it.text) this.set({ firstUserText: it.text });
    if (it.kind === "bash") this.set({ bashCount: this.view.bashCount + 1 });
  }
  private getItem(id: string): Item | undefined {
    const i = this.idx.get(id);
    return i === undefined ? undefined : this.items[i];
  }
  private replace(it: Item) {
    const i = this.idx.get(it.id);
    if (i === undefined) return;
    this.own();
    this.items[i] = it;
  }

  private getTool(id: string): ToolView | undefined {
    const gid = this.toolLoc.get(id);
    const g = gid ? this.getItem(gid) : undefined;
    return g && g.kind === "tools" ? g.tools.find((t) => t.id === id) : undefined;
  }
  private updateTool(id: string, patch: Partial<ToolView>) {
    const gid = this.toolLoc.get(id);
    const g = gid ? this.getItem(gid) : undefined;
    if (!g || g.kind !== "tools") return;
    this.replace({ ...g, tools: g.tools.map((t) => (t.id === id ? { ...t, ...patch } : t)) });
  }

  private reset() {
    this.items = [];
    this.itemsOwned = true;
    this.idx.clear();
    this.toolLoc.clear();
    this.openGroup = null;
    this.live = null;
    this.pending.clear();
    this.lastUserText = "";
    this.pendingImages = [];
    this.turnTokens = 0;
    this.lastModel = "";
    this.set({ hasItems: false, firstUserText: "", bashCount: 0, agents: [], loadError: null });
  }

  // ---------------------------------------------------------- messages

  private addUser(text: string, imageCount = 0, urls?: string[]) {
    this.openGroup = null;
    // Notes from child sessions and background agents (features/children.ts), one or several batched, read as notes, not as something the user typed.
    if (/^\s*<(child-session|task-notification)>?/.test(text)) {
      const rx = /<child-session id="[^"]*" title="([^"]*)">\n?([\s\S]*?)\n?<\/child-session>|<task-notification>[\s\S]*?<summary>([\s\S]*?)<\/summary>(?:\s*<result>([\s\S]*?)<\/result>)?[\s\S]*?<\/task-notification>/g;
      for (const m of text.matchAll(rx)) {
        if (m[1] !== undefined) this.push({ kind: "note", id: nid("c"), label: `Report from child session “${m[1]}”`, title: m[1], summary: m[2], action: "read" });
        else this.push({ kind: "note", id: nid("c"), label: m[3], title: m[3], summary: m[4] ?? "", action: "read" });
      }
      return;
    }
    this.lastUserText = text;
    let images = urls ?? [];
    if (!urls && this.pendingImages.length && text.startsWith(this.pendingImages[0].text)) images = this.pendingImages.shift()!.urls;
    this.push({ kind: "user", id: nid("u"), text, images, imageCount: Math.max(imageCount, images.length) });
    if (this.view.planBar) this.set({ planBar: false });
  }

  private notice(level: "err" | "info", text: string) {
    this.openGroup = null;
    this.push({ kind: "notice", id: nid("n"), level, text, retry: level === "err" ? this.lastUserText || undefined : undefined });
  }

  private toolStart(e: { id: string; name: string; args?: any }) {
    const existing = this.getTool(e.id);
    if (existing) {
      if (e.args && Object.keys(e.args).length) this.updateTool(e.id, { args: e.args });
      return;
    }
    const t: ToolView = { id: e.id, name: e.name, args: e.args || {}, state: "running", text: null, partial: null, isError: false, startedAt: Date.now() };
    if (this.view.approvals.some((a) => a.toolCallId === e.id)) t.state = "waiting";
    const g = this.openGroup ? this.getItem(this.openGroup) : undefined;
    if (g && g.kind === "tools") this.replace({ ...g, tools: [...g.tools, t] });
    else {
      const id = nid("g");
      this.openGroup = id;
      this.push({ kind: "tools", id, tools: [t] });
    }
    this.toolLoc.set(e.id, this.openGroup!);
    if (e.name === "bash") this.set({ bashCount: this.view.bashCount + 1 });
  }

  private toolEnd(e: { id: string; name: string; isError?: boolean; text?: string; details?: any; ms?: number }) {
    if (!this.getTool(e.id)) this.toolStart({ id: e.id, name: e.name, args: {} });
    const text = e.text ?? "";
    const isError = !!e.isError;
    const state: ToolView["state"] = isError ? (DENIED.test(text) ? "denied" : "fail") : "ok";
    const t = this.getTool(e.id)!;
    this.updateTool(e.id, {
      state,
      isError,
      text,
      details: e.details,
      ms: e.ms ?? (t.startedAt ? Date.now() - t.startedAt : undefined),
      partial: null,
      autoOpen: !isError && (t.name === "edit" || t.name === "write"),
    });
  }

  private renderAssistant(m: Extract<WireMessage, { role: "assistant" }>, results: Map<string, any>, busy: boolean) {
    for (const b of m.blocks || []) {
      if (b.k === "thinking" && (b.text || b.redacted)) {
        this.openGroup = null;
        this.push({ kind: "thinking", id: nid("t"), text: b.redacted ? "(redacted)" : b.text, done: true, start: 0 });
      } else if (b.k === "text" && b.text) {
        this.openGroup = null;
        this.push({ kind: "text", id: nid("x"), text: b.text, done: true });
      } else if (b.k === "tool") {
        const r = results.get(b.id);
        this.toolStart({ id: b.id, name: b.name, args: b.args });
        if (r) this.toolEnd({ id: b.id, name: b.name, isError: r.isError, text: r.text, details: r.details });
        else if (!busy) this.updateTool(b.id, { state: "fail", isError: true, text: "(no result recorded)" });
      }
    }
    if (m.model) this.lastModel = m.model;
    if (m.stop === "error" && m.error) this.notice("err", m.error);
    if (m.stop === "aborted") this.notice("info", "Interrupted · tell Tandem what to do instead");
  }

  private renderMessage(m: WireMessage, results: Map<string, any>, busy: boolean) {
    switch (m.role) {
      case "user":
        this.addUser(m.text, typeof m.images === "number" ? m.images : Array.isArray(m.images) ? m.images.length : 0,
          Array.isArray(m.images) ? m.images.map((im) => `data:${im.mimeType};base64,${im.data}`) : undefined);
        break;
      case "assistant":
        this.renderAssistant(m, results, busy);
        break;
      case "bash":
        this.openGroup = null;
        this.push({ kind: "bash", id: nid("b"), command: m.command, output: m.output, exitCode: m.exitCode, excluded: !!m.excluded, cancelled: !!m.cancelled });
        break;
      case "compaction":
        this.openGroup = null;
        this.push({ kind: "note", id: nid("c"), label: `Context compacted${m.tokensBefore ? ` from ${fmtTokens(m.tokensBefore)} tokens` : ""}`, title: "Compaction summary", summary: m.summary });
        break;
      case "branch":
        this.openGroup = null;
        this.push({ kind: "note", id: nid("c"), label: "Branched from an earlier point", title: "Branch summary", summary: m.summary });
        break;
      case "custom":
        if (m.text) {
          this.openGroup = null;
          this.push({ kind: "custom", id: nid("m"), text: m.text });
        }
        break;
    }
  }

  loadSnapshot(snap: Snapshot) {
    this.reset();
    const st = snap.state;
    const results = new Map<string, any>();
    for (const m of snap.messages || []) if (m.role === "toolResult") results.set(m.id, m);
    const busy = !!st?.busy;
    const prompts = snap.prompts || [];
    this.view = { ...this.view, approvals: snap.approvals || [], prompts, extUi: st?.ui ?? EMPTY_EXT_UI };
    for (const m of snap.messages || []) if (m.role !== "toolResult") this.renderMessage(m, results, busy);
    for (const a of snap.approvals || []) if (this.getTool(a.toolCallId)) this.updateTool(a.toolCallId, { state: "waiting" });
    for (const p of prompts) if (p.kind === "questions" && p.toolCallId && this.getTool(p.toolCallId)) this.updateTool(p.toolCallId, { state: "waiting" });
    this.set({
      loaded: true,
      loadError: null,
      state: st,
      busy,
      compacting: !!st?.compacting,
      turnStart: busy ? this.view.turnStart ?? Date.now() : null,
      queue: st?.queue ?? { steering: [], followUp: [] },
      planBar: false,
      epoch: this.view.epoch + 1,
      sessionsVersion: this.view.sessionsVersion + 1,
    });
  }

  private loading: Promise<void> | null = null;

  /** Callers at the same moment (hello's resync and setProjects' activate on connect) share one snapshot fetch. */
  load(): Promise<void> {
    return (this.loading ??= (async () => {
      this.stale = false;
      if (this.view.loadError) this.set({ loadError: null });
      try {
        const snap = await call<Snapshot>("snapshot", { projectId: this.id });
        this.loadSnapshot(snap);
        this.flush();
      } catch (err: any) {
        this.set({ loadError: err?.message ?? String(err) });
        this.flush();
        throw err;
      }
    })().finally(() => (this.loading = null)));
  }

  // ------------------------------------------------------------ events

  handle(e: WireEvent) {
    switch (e.t) {
      case "reset":
        if (e.snapshot) this.loadSnapshot(e.snapshot);
        break;
      case "state":
        if (e.state) this.applyState(e.state);
        break;
      case "busy":
        this.set({ busy: true, turnStart: this.view.turnStart ?? Date.now(), planBar: false });
        break;
      case "msg":
        if (e.msg?.role === "user") {
          this.addUser(e.msg.text, typeof e.msg.images === "number" ? e.msg.images : 0);
          if (!this.view.turnStart) this.set({ turnStart: Date.now() });
        } else if (e.msg) this.renderMessage(e.msg, new Map(), true);
        break;
      case "a_start":
        this.live = { id: e.id, blocks: new Map() };
        if (e.model) this.lastModel = e.model;
        break;
      case "delta": {
        if (!this.live || this.live.id !== e.id) this.live = { id: e.id, blocks: new Map() };
        let itemId = this.live.blocks.get(e.i);
        if (!itemId) {
          this.openGroup = null;
          itemId = nid(e.k === "thinking" ? "t" : "x");
          this.push(e.k === "thinking" ? { kind: "thinking", id: itemId, text: "", done: false, start: Date.now() } : { kind: "text", id: itemId, text: "", done: false });
          this.live.blocks.set(e.i, itemId);
        }
        this.pending.set(itemId, (this.pending.get(itemId) ?? "") + (e.d ?? ""));
        this.schedule();
        break;
      }
      case "a_end": {
        const blocks = this.live && this.live.id === e.id ? this.live.blocks : new Map<number, string>();
        const m = e.msg as Extract<WireMessage, { role: "assistant" }>;
        (m?.blocks || []).forEach((b, i) => {
          const itemId = blocks.get(i);
          const it = itemId ? this.getItem(itemId) : undefined;
          if (!it) {
            if (b.k === "text" && b.text) {
              this.openGroup = null;
              this.push({ kind: "text", id: nid("x"), text: b.text, done: true });
            } else if (b.k === "thinking" && b.text) {
              this.openGroup = null;
              this.push({ kind: "thinking", id: nid("t"), text: b.text, done: true, start: 0 });
            }
            return;
          }
          this.pending.delete(it.id);
          if (it.kind === "thinking") {
            const text = b.k === "thinking" ? (b.redacted ? "(redacted)" : b.text ?? it.text) : it.text;
            this.replace({ ...it, text, done: true, secs: Math.max(1, Math.round((Date.now() - it.start) / 1000)) });
          } else if (it.kind === "text") {
            this.replace({ ...it, text: b.k === "text" ? b.text ?? it.text : it.text, done: true });
          }
        });
        for (const itemId of blocks.values()) {
          const it = this.getItem(itemId);
          if (it && (it.kind === "text" || it.kind === "thinking") && !it.done) {
            const extra = this.pending.get(itemId) ?? "";
            this.pending.delete(itemId);
            this.replace({ ...it, text: it.text + extra, done: true });
          }
        }
        if (m?.usage) this.turnTokens += m.usage.output || 0;
        if (m?.model) this.lastModel = m.model;
        if (m?.stop === "error" && m.error) this.notice("err", m.error);
        if (m?.stop === "aborted") this.notice("info", "Interrupted · tell Tandem what to do instead");
        this.live = null;
        break;
      }
      case "bash_start":
        this.openGroup = null;
        if (!this.getItem(e.id)) this.push({ kind: "bash", id: e.id, command: e.command, output: "", running: true, excluded: !!e.excluded });
        break;
      case "bash_delta": {
        const it = this.getItem(e.id);
        // Live output is buffered and capped per frame; bash_end carries the final (sanitized, truncated) text.
        if (it?.kind === "bash" && it.output.length + (this.pending.get(e.id)?.length ?? 0) < 200_000) {
          this.pending.set(e.id, (this.pending.get(e.id) ?? "") + (e.delta ?? ""));
          this.schedule();
        }
        break;
      }
      case "bash_end": {
        this.pending.delete(e.id);
        const it = this.getItem(e.id);
        if (it?.kind === "bash") this.replace({ ...it, output: e.output ?? it.output, exitCode: e.exitCode, cancelled: !!e.cancelled, running: false, ms: e.ms });
        break;
      }
      case "tool_start":
        this.toolStart(e as any);
        break;
      case "tool_update":
        if (this.getTool(e.id)) this.updateTool(e.id, { partial: e.text });
        break;
      case "tool_end":
        this.toolEnd(e as any);
        break;
      case "approval": {
        const req = e.req as ApprovalReq;
        if (!req || this.view.approvals.some((a) => a.id === req.id)) break;
        if (this.getTool(req.toolCallId)) this.updateTool(req.toolCallId, { state: "waiting" });
        this.set({ approvals: [...this.view.approvals, req] });
        break;
      }
      case "approval_done":
        this.removeApproval(e.id);
        break;
      case "ui_prompt": {
        const req = e.req as UiPromptReq;
        if (!req || this.view.prompts.some((p) => p.id === req.id)) break;
        if (req.kind === "questions" && req.toolCallId && this.getTool(req.toolCallId)) {
          this.updateTool(req.toolCallId, { state: "waiting" });
        }
        this.set({ prompts: [...this.view.prompts, req] });
        break;
      }
      case "ui_prompt_done":
        this.removePrompt(e.id);
        break;
      case "ui_tui_frame": {
        const idx = this.view.prompts.findIndex((p) => p.id === e.id && p.kind === "custom");
        if (idx >= 0) {
          const cur = this.view.prompts[idx] as Extract<UiPromptReq, { kind: "custom" }>;
          const next = { ...cur, lines: Array.isArray(e.lines) ? e.lines : cur.lines, cols: e.cols ?? cur.cols, rows: e.rows ?? cur.rows };
          this.set({ prompts: this.view.prompts.map((p, i) => (i === idx ? next : p)) });
        }
        break;
      }
      case "ui_state":
        if (e.ui) this.set({ extUi: e.ui });
        break;
      case "ui_notify":
        if (e.message) toast(String(e.message));
        break;
      case "ui_editor":
        if (typeof e.text === "string") {
          composer.set(e.mode === "paste" ? composer.get() + e.text : e.text);
          composer.focus();
        }
        break;
      case "queue":
        this.set({ queue: { steering: e.steering ?? [], followUp: e.followUp ?? [] } });
        break;
      case "compaction":
        if (e.phase === "start") this.set({ compacting: true });
        else {
          this.set({ compacting: false });
          if (e.error) toast(e.error);
          else if (!e.aborted) toast("Context compacted");
        }
        break;
      case "retry":
        toast(`Provider error, retrying (${e.attempt}/${e.max})…`);
        break;
      case "error":
        if (e.text) this.notice("err", e.text);
        break;
      case "idle": {
        const dur = this.view.turnStart ? Date.now() - this.view.turnStart : 0;
        this.openGroup = null;
        if (dur > 1500 && !e.aborted) this.addMeta(dur);
        this.turnTokens = 0;
        const plan = this.view.state?.mode === "plan" && !e.aborted && !e.error;
        this.set({ busy: false, turnStart: null, planBar: plan, sessionsVersion: this.view.sessionsVersion + 1 });
        if (!e.aborted) {
          const name = this.view.state?.project ?? "Agent";
          let lastText = "";
          for (let i = this.items.length - 1; i >= 0; i--) {
            const it = this.items[i];
            if (it.kind === "text") {
              lastText = it.text + (this.pending.get(it.id) ?? "");
              break;
            }
          }
          notifyAway(this.id, e.error ? `${name}: turn failed` : `${name} finished`, e.error ?? lastText, true);
        }
        break;
      }
      case "sessions_changed":
        this.set({ sessionsVersion: this.view.sessionsVersion + 1 });
        break;
      case "subagent":
      case "worker": {
        const kind = e.t as "subagent" | "worker";
        const key = `${kind}:${e.runId ?? e.parentToolCallId ?? ""}:${e.id}`;
        const prev = this.view.agents.find((a) => a.key === key);
        const rec: AgentRecord = {
          ...(prev ?? { key, kind, id: e.id, title: "", status: "", updated: 0 }),
          runId: e.runId ?? prev?.runId,
          title: e.title ?? prev?.title ?? "Agent",
          status: e.status ?? prev?.status ?? "running",
          sessionFile: e.sessionFile ?? prev?.sessionFile,
          text: e.text ?? prev?.text,
          summary: e.summary ?? prev?.summary,
          tools: typeof e.tools === "number" ? e.tools : Array.isArray(e.tools) ? e.tools.length : prev?.tools,
          color: e.color ?? prev?.color,
          updated: Date.now(),
        };
        this.set({ agents: prev ? this.view.agents.map((a) => (a.key === key ? rec : a)) : [...this.view.agents, rec] });
        break;
      }
    }
  }

  private addMeta(ms: number) {
    const bits: string[] = [];
    if (this.lastModel) bits.push(this.lastModel);
    bits.push(fmtDuration(ms));
    if (this.turnTokens) bits.push(`${fmtTokens(this.turnTokens)} tokens out`);
    const cost = this.view.state?.stats?.cost;
    if (cost) bits.push(`$${cost.toFixed(cost < 1 ? 3 : 2)} session`);
    let copy = "";
    for (let i = this.items.length - 1; i >= 0; i--) {
      const it = this.items[i];
      if (it.kind === "text") {
        copy = it.text + (this.pending.get(it.id) ?? "");
        break;
      }
      if (it.kind === "user") break;
    }
    this.push({ kind: "meta", id: nid("f"), bits, copy });
  }

  applyState(st: State) {
    const patch: Partial<ProjectView> = { state: st, busy: !!st.busy, compacting: !!st.compacting };
    if (st.queue) patch.queue = st.queue;
    if (st.ui) patch.extUi = st.ui;
    if (st.busy && !this.view.turnStart) patch.turnStart = Date.now();
    if (!st.busy && this.view.busy) patch.turnStart = null;
    if (this.view.state?.sessionFile !== st.sessionFile || this.view.state?.name !== st.name) {
      patch.sessionsVersion = this.view.sessionsVersion + 1;
    }
    this.set(patch);
  }

  removeApproval(id: string) {
    const ap = this.view.approvals.find((a) => a.id === id);
    if (!ap) return;
    const t = this.getTool(ap.toolCallId);
    if (t && t.state === "waiting") this.updateTool(ap.toolCallId, { state: "running" });
    this.set({ approvals: this.view.approvals.filter((a) => a.id !== id) });
  }

  removePrompt(id: string) {
    const pr = this.view.prompts.find((p) => p.id === id);
    if (!pr) return;
    if (pr.kind === "questions" && pr.toolCallId) {
      const t = this.getTool(pr.toolCallId);
      if (t && t.state === "waiting") this.updateTool(pr.toolCallId, { state: "running" });
    }
    this.set({ prompts: this.view.prompts.filter((p) => p.id !== id) });
  }

  // ------------------------------------------------------------ local actions

  /** Optimistically mark busy when a prompt is sent. */
  markSending() {
    if (!this.view.busy) this.set({ busy: true, turnStart: Date.now(), planBar: false });
    this.turnTokens = 0;
  }
  markSendFailed() {
    this.set({ busy: false, turnStart: null });
  }
  expectImages(text: string, urls: string[]) {
    if (urls.length) this.pendingImages.push({ text, urls });
  }
  localUser(text: string) {
    this.addUser(text, 0, []);
  }
  hidePlanBar() {
    this.set({ planBar: false });
  }
  dismissNotice(id: string) {
    const it = this.getItem(id);
    if (it && it.kind === "notice") this.replace({ ...it, retry: undefined });
  }
  bumpSessions() {
    this.set({ sessionsVersion: this.view.sessionsVersion + 1 });
  }
}

// ------------------------------------------------------------------ app store

export interface Toast {
  id: number;
  text: string;
}

export interface AppView {
  projects: Project[];
  activeId: string | null;
  /** projectId → {busy, approvals} for sidebar dots and badges. */
  status: Record<string, { busy: boolean; approvals: number }>;
  /** Live child sessions; each has its own ProjectStore under its id. */
  children: ChildInfo[];
  toasts: Toast[];
  ready: boolean;
}

type Listener = (e: WireEvent) => void;

class AppStore {
  private view: AppView = { projects: [], activeId: null, status: {}, children: [], toasts: [], ready: false };
  private listeners = new Set<() => void>();
  private eventListeners = new Map<string, Set<Listener>>();
  readonly stores = new Map<string, ProjectStore>();

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };
  getSnapshot = () => this.view;
  get v() {
    return this.view;
  }

  private set(patch: Partial<AppView>) {
    this.view = { ...this.view, ...patch };
    for (const fn of this.listeners) fn();
  }

  project(id: string): ProjectStore {
    let s = this.stores.get(id);
    if (!s) {
      s = new ProjectStore(id);
      s.onChange = (v) => this.updateStatus(id, v);
      this.stores.set(id, s);
    }
    return s;
  }

  get active(): ProjectStore | null {
    return this.view.activeId ? this.project(this.view.activeId) : null;
  }

  private updateStatus(id: string, v: ProjectView) {
    const prev = this.view.status[id];
    const next = { busy: v.busy, approvals: v.approvals.length };
    if (prev && prev.busy === next.busy && prev.approvals === next.approvals) return;
    if (next.approvals > (prev?.approvals ?? 0)) {
      notifyAway(id, `${v.state?.project ?? "A project"} needs your approval`, `${v.approvals[v.approvals.length - 1]?.toolName ?? "A tool"} is waiting`);
    }
    this.set({ status: { ...this.view.status, [id]: next } });
    const total = Object.values(this.view.status).reduce((n, s) => n + s.approvals, 0);
    try {
      desktop?.setBadge?.(total);
    } catch {
      /* optional */
    }
  }

  private pruneStores(projects: Project[], children: ChildInfo[]) {
    const live = new Set([...projects.map((p) => p.id), ...children.map((c) => c.id)]);
    for (const id of [...this.stores.keys()]) if (!live.has(id)) this.stores.delete(id);
  }

  setProjects(projects: Project[]) {
    this.pruneStores(projects, this.view.children);
    const patch: Partial<AppView> = { projects };
    const id = this.view.activeId;
    if (!id || !(projects.some((p) => p.id === id) || this.child(id))) {
      const saved = storage.get<string | null>("activeProject", null);
      const pick = projects.find((p) => p.id === saved) ?? [...projects].sort((a, b) => b.lastOpened - a.lastOpened)[0];
      patch.activeId = pick?.id ?? null;
    }
    patch.ready = true;
    const changed = patch.activeId !== undefined && patch.activeId !== this.view.activeId;
    this.set(patch);
    if (changed && patch.activeId) this.activate(patch.activeId, true);
  }

  child(id: string | null | undefined): ChildInfo | undefined {
    return id ? this.view.children.find((c) => c.id === id) : undefined;
  }

  /** The project a view belongs to: itself, or a child session's parent. */
  projectOf(id: string | null | undefined): string | null {
    return this.child(id)?.parentId ?? id ?? null;
  }

  setChildren(children: ChildInfo[]) {
    const active = this.child(this.view.activeId);
    this.pruneStores(this.view.projects, children);
    this.set({ children });
    // The open child was stopped: go back to the session that started it.
    if (active && !this.child(active.id)) this.activate(active.parentId);
  }

  async refreshChildren() {
    const list = await tryCall<ChildInfo[] | null>("children.list", {}, null);
    if (list) this.setChildren(list);
  }

  async activate(id: string, force = false) {
    if (!force && id === this.view.activeId) return;
    storage.set("activeProject", id);
    this.set({ activeId: id });
    // A loaded store is kept current by its events, so switching back to it shows it as is. Reloading would
    // rebuild every row (new ids), which remounts the transcript and makes it flash.
    const s = this.project(id);
    if (!force && s.getSnapshot().loaded && !s.stale) return;
    try {
      await s.load();
    } catch (err: any) {
      toast(err?.message ?? String(err));
    }
  }

  handleBatch = (events: WireEvent[]) => {
    for (const e of events) {
      try {
        this.handle(e);
      } catch (err) {
        console.warn("event handler failed", e?.t, err);
      }
    }
  };

  private handle(e: WireEvent) {
    if (e.t === "children") {
      if (Array.isArray(e.children)) this.setChildren(e.children as ChildInfo[]);
    } else if (e.t === "hello" || e.t === "projects") {
      if (e.t === "hello") this.refreshChildren().catch(() => {});
      if (Array.isArray(e.projects)) this.setProjects(e.projects);
      if (e.t === "hello") for (const s of this.stores.values()) s.stale = true;
      if (e.t === "hello" && this.view.activeId) {
        // (Re)connected: resync the active project; other events may have been missed.
        this.project(this.view.activeId).load().catch(() => {});
      }
    } else if (e.p) {
      this.project(e.p).handle(e);
    } else if (e.t !== "hello") {
      // Global events without a project (oauth, lan…); route project-less transcript events to the active one.
      if (e.t !== "oauth" && this.active) this.active.handle(e);
    }
    const set = this.eventListeners.get(e.t);
    if (set) for (const fn of set) fn(e);
  }

  on(type: string, fn: Listener) {
    let set = this.eventListeners.get(type);
    if (!set) this.eventListeners.set(type, (set = new Set()));
    set.add(fn);
    return () => void set!.delete(fn);
  }

  toast(text: string) {
    const t = { id: ++seq, text };
    this.set({ toasts: [...this.view.toasts.slice(-2), t] });
    setTimeout(() => this.set({ toasts: this.view.toasts.filter((x) => x.id !== t.id) }), 3800);
  }

  async refreshProjects() {
    const list = await tryCall<Project[] | null>("projects.list", {}, null);
    if (list) this.setProjects(list);
  }
}

export const app = new AppStore();

/** System notification (only while the window is unfocused unless `always`); clicking it opens that project. */
function notifyAway(projectId: string, title: string, body: string, always = false) {
  if (typeof document === "undefined" || (!always && document.hasFocus())) return;
  const text = body.replace(/[`*_#>]+/g, "").replace(/\s+/g, " ").trim();
  Promise.resolve(desktop?.notify?.(title, text.length > 180 ? `${text.slice(0, 179)}…` : text))
    .then((clicked) => {
      if (clicked) app.activate(projectId);
    })
    .catch(() => {});
}
export const toast = (text: string) => app.toast(text);

export function useApp(): AppView {
  return useSyncExternalStore(app.subscribe, app.getSnapshot);
}

const EMPTY_STORE = new ProjectStore("");
export function useProject(id: string | null): ProjectView {
  const s = id ? app.project(id) : EMPTY_STORE;
  return useSyncExternalStore(s.subscribe, s.getSnapshot);
}
export function useProjectMeta(id: string | null): ProjectView {
  const s = id ? app.project(id) : EMPTY_STORE;
  return useSyncExternalStore(s.subscribeMeta, s.getMetaSnapshot);
}
