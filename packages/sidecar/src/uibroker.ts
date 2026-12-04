/**
 * Extension UI broker: bridges pi's ExtensionUIContext (dialogs, notifications,
 * status items, working messages, widgets, editor text, and ctx.ui.custom()
 * virtual-TUI components) as well as Tandem's native ask_user Q&A prompts to
 * the web/desktop frontend over the Host wire event stream.
 */

import { randomUUID } from "node:crypto";
import { CURSOR_MARKER, getKeybindings } from "@earendil-works/pi-tui";
import type { ExtensionUIContext, ExtensionUIDialogOptions, ExtensionWidgetOptions } from "@earendil-works/pi-coding-agent";

const FAKE_CURSOR_START = "\x1b_pi:fc\x07";
const FAKE_CURSOR_END = "\x1b_pi:/fc\x07";

// Strip CSI, OSC, APC, and 2-byte ESC sequences for plain-text native UI surfaces.
const ANSI_RX = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|_[^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;

export function stripAnsi(s: string): string {
  return String(s ?? "").replace(ANSI_RX, "");
}

function normalizeTuiLine(line: string): string {
  return String(line ?? "")
    .replaceAll(CURSOR_MARKER, "")
    .replaceAll(FAKE_CURSOR_START, "\x1b[7m")
    .replaceAll(FAKE_CURSOR_END, "\x1b[27m");
}

// ------------------------------------------------------------------ wire types

export interface AskUserQuestion {
  text: string;
  context?: string;
  options?: string[];
  multi?: boolean;
}

export interface AskUserAnswer {
  question: string;
  answer: string;
}

export type UiPromptRequest =
  | { id: string; kind: "select"; title: string; options: string[]; timeout?: number; createdAt: number }
  | { id: string; kind: "confirm"; title: string; message: string; timeout?: number; createdAt: number }
  | { id: string; kind: "input"; title: string; placeholder?: string; timeout?: number; createdAt: number }
  | { id: string; kind: "editor"; title: string; prefill?: string; createdAt: number }
  | { id: string; kind: "questions"; questions: AskUserQuestion[]; toolCallId?: string; createdAt: number }
  | { id: string; kind: "custom"; title?: string; cols: number; rows: number; lines: string[]; createdAt: number };

export interface UiPromptResponse {
  cancelled?: boolean;
  value?: string;
  confirmed?: boolean;
  answers?: string[];
}

export interface UiWidget {
  key: string;
  lines: string[];
  placement: "aboveEditor" | "belowEditor";
}

export interface ExtensionUiState {
  statuses: Record<string, string>;
  workingMessage: string | null;
  widgets: UiWidget[];
  title: string | null;
}

export interface ExtensionErrorRecord {
  extensionPath: string;
  event: string;
  error: string;
  ts: number;
}

// ------------------------------------------------------------ fallback theme

const FG_CODES: Record<string, string> = {
  accent: "\x1b[38;2;138;173;244m",
  border: "\x1b[38;2;110;115;141m",
  borderAccent: "\x1b[38;2;138;173;244m",
  borderMuted: "\x1b[38;2;88;91;112m",
  success: "\x1b[38;2;166;218;149m",
  error: "\x1b[38;2;237;135;150m",
  warning: "\x1b[38;2;238;212;159m",
  muted: "\x1b[38;2;147;154;183m",
  dim: "\x1b[2m",
  text: "",
  thinkingText: "\x1b[38;2;147;154;183m",
  bashMode: "\x1b[38;2;245;169;127m",
  mdHeading: "\x1b[1;38;2;138;173;244m",
  mdLink: "\x1b[4;38;2;138;173;244m",
  mdLinkUrl: "\x1b[2m",
  mdCode: "\x1b[38;2;166;218;149m",
  mdCodeBlock: "\x1b[38;2;202;211;245m",
  mdCodeBlockBorder: "\x1b[38;2;88;91;112m",
  mdQuote: "\x1b[3;38;2;147;154;183m",
  mdQuoteBorder: "\x1b[38;2;88;91;112m",
  mdHr: "\x1b[38;2;88;91;112m",
  mdListBullet: "\x1b[38;2;138;173;244m",
  toolDiffAdded: "\x1b[38;2;166;218;149m",
  toolDiffRemoved: "\x1b[38;2;237;135;150m",
  toolDiffContext: "\x1b[38;2;147;154;183m",
  syntaxComment: "\x1b[38;2;128;135;162m",
  syntaxKeyword: "\x1b[38;2;198;160;246m",
  syntaxFunction: "\x1b[38;2;138;173;244m",
  syntaxVariable: "\x1b[38;2;202;211;245m",
  syntaxString: "\x1b[38;2;166;218;149m",
  syntaxNumber: "\x1b[38;2;245;169;127m",
  syntaxType: "\x1b[38;2;238;212;159m",
  syntaxOperator: "\x1b[38;2;145;215;227m",
  syntaxPunctuation: "\x1b[38;2;165;173;203m",
};

const BG_CODES: Record<string, string> = {
  selectedBg: "\x1b[48;2;54;58;79m",
  userMessageBg: "\x1b[48;2;42;45;62m",
  customMessageBg: "\x1b[48;2;42;45;62m",
  toolPendingBg: "\x1b[48;2;42;45;62m",
  toolSuccessBg: "\x1b[48;2;38;54;46m",
  toolErrorBg: "\x1b[48;2;62;38;44m",
};

function createFallbackTheme(): any {
  const getFgAnsi = (color: string) => FG_CODES[color] ?? "";
  const getBgAnsi = (color: string) => BG_CODES[color] ?? "";
  const fg = (color: string, text: string) => {
    const code = getFgAnsi(color);
    if (!code) return text;
    return code === "\x1b[2m" ? `${code}${text}\x1b[22m` : `${code}${text}\x1b[39m`;
  };
  const bg = (color: string, text: string) => {
    const code = getBgAnsi(color);
    return code ? `${code}${text}\x1b[49m` : text;
  };
  return {
    name: "tandem-virtual",
    appearance: "dark",
    colors: {},
    fg,
    bg,
    bold: (t: string) => `\x1b[1m${t}\x1b[22m`,
    italic: (t: string) => `\x1b[3m${t}\x1b[23m`,
    underline: (t: string) => `\x1b[4m${t}\x1b[24m`,
    inverse: (t: string) => `\x1b[7m${t}\x1b[27m`,
    strikethrough: (t: string) => `\x1b[9m${t}\x1b[29m`,
    style: (t: string, s: any) => {
      let out = t;
      if (s?.bold) out = `\x1b[1m${out}\x1b[22m`;
      if (s?.italic) out = `\x1b[3m${out}\x1b[23m`;
      if (s?.underline) out = `\x1b[4m${out}\x1b[24m`;
      if (s?.inverse) out = `\x1b[7m${out}\x1b[27m`;
      if (s?.strikethrough) out = `\x1b[9m${out}\x1b[29m`;
      if (s?.fg) out = fg(s.fg, out);
      if (s?.bg) out = bg(s.bg, out);
      return out;
    },
    getFgAnsi,
    getBgAnsi,
    getColorMode: () => "truecolor",
    getThinkingBorderColor: () => (t: string) => fg("borderAccent", t),
    getBashModeBorderColor: () => (t: string) => fg("bashMode", t),
  };
}

// ------------------------------------------------------------ virtual TUI

interface ActiveTuiSession {
  id: string;
  cols: number;
  rows: number;
  component: any;
  focused: any;
  overlays: { component: any; hidden: boolean }[];
  inputListeners: Set<(data: string) => { consume?: boolean; data?: string } | undefined>;
  renderTimer: ReturnType<typeof setTimeout> | null;
  lastLines: string[];
  disposed: boolean;
  finish: (result: unknown) => void;
  renderNow: () => void;
  scheduleRender: () => void;
  handleInput: (data: string) => void;
  resize: (cols: number, rows: number) => void;
}

// ------------------------------------------------------------------ broker

interface PendingEntry {
  req: UiPromptRequest;
  resolve: (res: UiPromptResponse) => void;
  cleanup: () => void;
}

export class UiBroker {
  private pending = new Map<string, PendingEntry>();
  private tuiSessions = new Map<string, ActiveTuiSession>();
  private inFlightCustoms = new Set<() => void>();
  private statuses = new Map<string, string>();
  private widgets = new Map<string, UiWidget>();
  private workingMsg: string | null = null;
  private windowTitle: string | null = null;
  private editorVal = "";
  private toolsExp = false;
  private errorLog: ExtensionErrorRecord[] = [];
  private fallbackTheme = createFallbackTheme();
  private emit: (ev: any) => void;

  constructor(emit: (ev: any) => void) {
    this.emit = emit;
  }

  pendingPrompts(): UiPromptRequest[] {
    return [...this.pending.values()].map((p) => ({ ...p.req }));
  }

  uiState(): ExtensionUiState {
    return {
      statuses: Object.fromEntries(this.statuses),
      workingMessage: this.workingMsg,
      widgets: [...this.widgets.values()],
      title: this.windowTitle,
    };
  }

  errors(): ExtensionErrorRecord[] {
    return this.errorLog.slice();
  }

  recordError(err: { extensionPath: string; event: string; error: string }) {
    const rec: ExtensionErrorRecord = {
      extensionPath: err.extensionPath,
      event: err.event,
      error: err.error,
      ts: Date.now(),
    };
    this.errorLog.push(rec);
    if (this.errorLog.length > 20) this.errorLog.shift();
    this.emit({ t: "ui_notify", message: `Extension error (${err.event}): ${stripAnsi(err.error)}`, level: "error" });
  }

  syncEditorText(text: string) {
    this.editorVal = text;
  }

  clearTransientState() {
    this.statuses.clear();
    this.widgets.clear();
    this.workingMsg = null;
    this.windowTitle = null;
    this.emit({ t: "ui_state", ui: this.uiState() });
  }

  /** Cancel every parked prompt and dispose every active virtual TUI component. */
  cancelAll() {
    for (const cancel of [...this.inFlightCustoms]) {
      cancel();
    }
    for (const [id, entry] of [...this.pending]) {
      this.pending.delete(id);
      entry.cleanup();
      const tui = this.tuiSessions.get(id);
      if (tui) {
        this.disposeTui(tui);
        this.tuiSessions.delete(id);
      }
      this.emit({ t: "ui_prompt_done", id });
      entry.resolve({ cancelled: true });
    }
  }

  /** Answer or cancel a parked prompt from the frontend. */
  respond(id: string, response: UiPromptResponse): boolean {
    const entry = this.pending.get(id);
    if (!entry) return false;
    this.pending.delete(id);
    entry.cleanup();
    const tui = this.tuiSessions.get(id);
    if (tui) {
      this.disposeTui(tui);
      this.tuiSessions.delete(id);
    }
    this.emit({ t: "ui_prompt_done", id });
    entry.resolve(response);
    return true;
  }

  /** Forward a key sequence to an active ctx.ui.custom() virtual-TUI component. */
  tuiInput(id: string, data: string): boolean {
    const tui = this.tuiSessions.get(id);
    if (!tui || tui.disposed) return false;
    tui.handleInput(data);
    return true;
  }

  /** Resize an active ctx.ui.custom() virtual-TUI viewport and re-render. */
  tuiResize(id: string, cols: number, rows: number): boolean {
    const tui = this.tuiSessions.get(id);
    if (!tui || tui.disposed) return false;
    tui.resize(Math.max(20, Math.min(240, Math.floor(cols))), Math.max(6, Math.min(80, Math.floor(rows))));
    return true;
  }

  /** Park a native multi-question ask_user card in Tandem's UI. */
  async askQuestions(
    questions: AskUserQuestion[],
    opts?: { signal?: AbortSignal; toolCallId?: string },
  ): Promise<{ cancelled: boolean; answers: AskUserAnswer[] }> {
    const clean = questions
      .map((q) => ({
        text: String(q.text ?? "").trim(),
        ...(q.context ? { context: String(q.context).trim() } : {}),
        ...(Array.isArray(q.options) && q.options.length ? { options: q.options.map((o) => String(o)) } : {}),
        ...(q.multi ? { multi: true } : {}),
      }))
      .filter((q) => q.text.length > 0);
    if (!clean.length) return { cancelled: false, answers: [] };

    const res = await this.park(
      {
        id: randomUUID(),
        kind: "questions",
        questions: clean,
        ...(opts?.toolCallId ? { toolCallId: opts.toolCallId } : {}),
        createdAt: Date.now(),
      },
      opts?.signal,
    );
    if (res.cancelled) return { cancelled: true, answers: [] };
    const raw = Array.isArray(res.answers) ? res.answers : [];
    const answers: AskUserAnswer[] = clean.map((q, i) => ({
      question: q.text,
      answer: String(raw[i] ?? "").trim(),
    }));
    return { cancelled: false, answers };
  }

  private park(req: UiPromptRequest, signal?: AbortSignal, timeout?: number): Promise<UiPromptResponse> {
    if (signal?.aborted) return Promise.resolve({ cancelled: true });
    return new Promise<UiPromptResponse>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onAbort = () => this.respond(req.id, { cancelled: true });
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
      if (timeout && timeout > 0) {
        timer = setTimeout(() => this.respond(req.id, { cancelled: true }), timeout);
      }
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        if (signal) signal.removeEventListener("abort", onAbort);
      };
      this.pending.set(req.id, { req, resolve, cleanup });
      this.emit({ t: "ui_prompt", req });
    });
  }

  private disposeTui(tui: ActiveTuiSession) {
    if (tui.disposed) return;
    tui.disposed = true;
    if (tui.renderTimer) {
      clearTimeout(tui.renderTimer);
      tui.renderTimer = null;
    }
    try {
      tui.component?.dispose?.();
    } catch {
      /* best effort */
    }
    for (const ov of tui.overlays) {
      try {
        ov.component?.dispose?.();
      } catch {
        /* best effort */
      }
    }
  }

  private startCustomTui<T>(
    factory: (tui: any, theme: any, keybindings: any, done: (result: T) => void) => any,
    options: { overlay?: boolean; blocked?: { message?: string }; onHandle?: (handle: any) => void } | undefined,
    theme: any,
  ): Promise<T> {
    const id = randomUUID();
    const initialCols = 80;
    const initialRows = 24;

    return new Promise<T>((resolve) => {
      let settled = false;
      let session: ActiveTuiSession | null = null;

      const finish = (result: unknown) => {
        if (settled) return;
        settled = true;
        this.inFlightCustoms.delete(cancelInFlight);
        this.pending.delete(id);
        this.tuiSessions.delete(id);
        if (session) this.disposeTui(session);
        this.emit({ t: "ui_prompt_done", id });
        resolve(result as T);
      };
      const cancelInFlight = () => finish(undefined);
      this.inFlightCustoms.add(cancelInFlight);

      const inputListeners = new Set<(data: string) => { consume?: boolean; data?: string } | undefined>();
      const overlays: { component: any; hidden: boolean }[] = [];

      const activeComponent = () => {
        for (let i = overlays.length - 1; i >= 0; i--) {
          if (!overlays[i].hidden) return overlays[i].component;
        }
        return session?.component;
      };

      const renderNow = () => {
        if (!session || session.disposed) return;
        session.renderTimer = null;
        const target = activeComponent();
        let lines: string[] = [];
        try {
          const raw = target?.render?.(session.cols) ?? [];
          lines = Array.isArray(raw) ? raw.map(normalizeTuiLine) : [];
        } catch (err: any) {
          lines = [`[TUI render error: ${err?.message ?? err}]`];
        }
        session.lastLines = lines;
        const pending = this.pending.get(id);
        if (pending && pending.req.kind === "custom") {
          pending.req.lines = lines;
          pending.req.cols = session.cols;
          pending.req.rows = session.rows;
        }
        this.emit({ t: "ui_tui_frame", id, lines, cols: session.cols, rows: session.rows });
      };

      const scheduleRender = () => {
        if (!session || session.disposed || session.renderTimer) return;
        session.renderTimer = setTimeout(renderNow, 16);
      };

      const virtualTerminal = {
        get columns() {
          return session?.cols ?? initialCols;
        },
        get rows() {
          return session?.rows ?? initialRows;
        },
        get kittyProtocolActive() {
          return false;
        },
        start() {},
        stop() {},
        drainInput: async () => {},
        write() {},
        moveBy() {},
        hideCursor() {},
        showCursor() {},
        clearLine() {},
        clearFromCursor() {},
        clearScreen() {},
        setTitle: (t: string) => {
          this.windowTitle = stripAnsi(t) || null;
          this.emit({ t: "ui_state", ui: this.uiState() });
        },
        setProgress() {},
        setProgramStatus() {},
      };

      const virtualTui: any = {
        terminal: virtualTerminal,
        requestRender: (_force?: boolean) => scheduleRender(),
        invalidate: () => {
          try {
            activeComponent()?.invalidate?.();
          } catch {
            /* ignore */
          }
          scheduleRender();
        },
        setFocus: (comp: any) => {
          if (!session) return;
          if (session.focused && typeof session.focused === "object" && "focused" in session.focused) {
            session.focused.focused = false;
          }
          session.focused = comp;
          if (comp && typeof comp === "object" && "focused" in comp) {
            comp.focused = true;
          }
          scheduleRender();
        },
        addInputListener: (fn: any) => {
          inputListeners.add(fn);
          return () => inputListeners.delete(fn);
        },
        showOverlay: (comp: any) => {
          const entry = { component: comp, hidden: false };
          overlays.push(entry);
          virtualTui.setFocus(comp);
          scheduleRender();
          return {
            hide: () => {
              const i = overlays.indexOf(entry);
              if (i >= 0) overlays.splice(i, 1);
              virtualTui.setFocus(activeComponent());
              scheduleRender();
            },
            setHidden: (h: boolean) => {
              entry.hidden = h;
              scheduleRender();
            },
            isHidden: () => entry.hidden,
            focus: () => virtualTui.setFocus(comp),
            unfocus: () => virtualTui.setFocus(session?.component),
            isFocused: () => session?.focused === comp,
          };
        },
        hideOverlay: () => {
          overlays.pop();
          virtualTui.setFocus(activeComponent());
          scheduleRender();
        },
        hasOverlay: () => overlays.some((o) => !o.hidden),
        start() {},
        stop() {},
      };

      const handleInput = (raw: string) => {
        if (!session || session.disposed) return;
        let data = raw;
        for (const listener of [...inputListeners]) {
          const res = listener(data);
          if (res?.consume) return;
          if (res?.data !== undefined) data = res.data;
        }
        const target = session.focused ?? activeComponent();
        try {
          target?.handleInput?.(data);
        } catch (err: any) {
          this.recordError({ extensionPath: "custom-ui", event: "handleInput", error: String(err?.message ?? err) });
        }
        scheduleRender();
      };

      const resize = (cols: number, rows: number) => {
        if (!session || session.disposed) return;
        session.cols = cols;
        session.rows = rows;
        try {
          activeComponent()?.invalidate?.();
        } catch {
          /* ignore */
        }
        renderNow();
      };

      const kb = getKeybindings();

      Promise.resolve()
        .then(() => factory(virtualTui, theme, kb, finish))
        .then((component) => {
          if (settled) {
            try {
              component?.dispose?.();
            } catch {
              /* ignore */
            }
            return;
          }
          if (!component || typeof component.render !== "function") {
            finish(undefined);
            return;
          }
          session = {
            id,
            cols: initialCols,
            rows: initialRows,
            component,
            focused: component,
            overlays,
            inputListeners,
            renderTimer: null,
            lastLines: [],
            disposed: false,
            finish,
            renderNow,
            scheduleRender,
            handleInput,
            resize,
          };
          if (typeof component === "object" && "focused" in component) {
            component.focused = true;
          }
          this.tuiSessions.set(id, session);

          let initialLines: string[] = [];
          try {
            const raw = component.render(initialCols) ?? [];
            initialLines = Array.isArray(raw) ? raw.map(normalizeTuiLine) : [];
          } catch (err: any) {
            initialLines = [`[TUI render error: ${err?.message ?? err}]`];
          }
          session.lastLines = initialLines;

          const req: UiPromptRequest = {
            id,
            kind: "custom",
            ...(options?.blocked?.message ? { title: stripAnsi(options.blocked.message) } : {}),
            cols: initialCols,
            rows: initialRows,
            lines: initialLines,
            createdAt: Date.now(),
          };
          this.pending.set(id, {
            req,
            resolve: () => finish(undefined),
            cleanup: () => {},
          });
          this.emit({ t: "ui_prompt", req });

          if (options?.onHandle) {
            try {
              options.onHandle({
                hide: () => finish(undefined),
                setHidden: () => {},
                isHidden: () => false,
                focus: () => {},
                unfocus: () => {},
                isFocused: () => true,
              });
            } catch {
              /* ignore */
            }
          }
        })
        .catch((err: any) => {
          this.recordError({ extensionPath: "custom-ui", event: "ui.custom", error: String(err?.message ?? err) });
          finish(undefined);
        });
    });
  }

  /** Create a pi ExtensionUIContext wired into this broker. */
  createExtensionUIContext(opts?: { getThemes?: () => any[] }): ExtensionUIContext {
    const broker = this;
    const activeTheme = () => opts?.getThemes?.()?.[0] ?? broker.fallbackTheme;

    return {
      async select(title: string, options: string[], dialogOpts?: ExtensionUIDialogOptions): Promise<string | undefined> {
        const res = await broker.park(
          {
            id: randomUUID(),
            kind: "select",
            title: stripAnsi(title),
            options: options.map((o) => stripAnsi(o)),
            ...(dialogOpts?.timeout ? { timeout: dialogOpts.timeout } : {}),
            createdAt: Date.now(),
          },
          dialogOpts?.signal,
          dialogOpts?.timeout,
        );
        if (res.cancelled) return undefined;
        // Return the original option string if the user picked a stripped match, preserving extension expectations.
        if (typeof res.value === "string") {
          const idx = options.findIndex((o) => stripAnsi(o) === res.value);
          return idx >= 0 ? options[idx] : res.value;
        }
        return undefined;
      },

      async confirm(title: string, message: string, dialogOpts?: ExtensionUIDialogOptions): Promise<boolean> {
        const res = await broker.park(
          {
            id: randomUUID(),
            kind: "confirm",
            title: stripAnsi(title),
            message: stripAnsi(message),
            ...(dialogOpts?.timeout ? { timeout: dialogOpts.timeout } : {}),
            createdAt: Date.now(),
          },
          dialogOpts?.signal,
          dialogOpts?.timeout,
        );
        return !res.cancelled && !!res.confirmed;
      },

      async input(title: string, placeholder?: string, dialogOpts?: ExtensionUIDialogOptions): Promise<string | undefined> {
        const res = await broker.park(
          {
            id: randomUUID(),
            kind: "input",
            title: stripAnsi(title),
            ...(placeholder ? { placeholder: stripAnsi(placeholder) } : {}),
            ...(dialogOpts?.timeout ? { timeout: dialogOpts.timeout } : {}),
            createdAt: Date.now(),
          },
          dialogOpts?.signal,
          dialogOpts?.timeout,
        );
        return res.cancelled ? undefined : res.value;
      },

      async editor(title: string, prefill?: string): Promise<string | undefined> {
        const res = await broker.park({
          id: randomUUID(),
          kind: "editor",
          title: stripAnsi(title),
          ...(prefill !== undefined ? { prefill } : {}),
          createdAt: Date.now(),
        });
        return res.cancelled ? undefined : res.value;
      },

      notify(message: string, type?: "info" | "warning" | "error") {
        broker.emit({ t: "ui_notify", message: stripAnsi(message), level: type ?? "info" });
      },

      onTerminalInput() {
        return () => {};
      },

      setStatus(key: string, text: string | undefined) {
        const clean = text === undefined ? undefined : stripAnsi(text).trim();
        if (!clean) broker.statuses.delete(key);
        else broker.statuses.set(key, clean);
        broker.emit({ t: "ui_state", ui: broker.uiState() });
      },

      setWorkingMessage(message?: string) {
        const clean = message ? stripAnsi(message).trim() : "";
        broker.workingMsg = clean || null;
        broker.emit({ t: "ui_state", ui: broker.uiState() });
      },

      setWorkingVisible() {},
      setWorkingIndicator() {},
      setHiddenThinkingLabel() {},

      setWidget(key: string, content: any, widgetOpts?: ExtensionWidgetOptions) {
        if (content === undefined) {
          broker.widgets.delete(key);
          broker.emit({ t: "ui_state", ui: broker.uiState() });
          return;
        }
        const placement = widgetOpts?.placement ?? "aboveEditor";
        if (Array.isArray(content)) {
          const lines = content.map((l) => stripAnsi(String(l))).filter((l) => l.length > 0);
          if (!lines.length) broker.widgets.delete(key);
          else broker.widgets.set(key, { key, lines, placement });
          broker.emit({ t: "ui_state", ui: broker.uiState() });
          return;
        }
        if (typeof content === "function") {
          try {
            const comp = content({ requestRender() {}, terminal: { columns: 80, rows: 10 } }, activeTheme());
            const rendered = comp?.render?.(80);
            comp?.dispose?.();
            if (Array.isArray(rendered)) {
              const lines = rendered.map((l: any) => stripAnsi(String(l)).trimEnd()).filter(Boolean);
              if (lines.length) {
                broker.widgets.set(key, { key, lines, placement });
                broker.emit({ t: "ui_state", ui: broker.uiState() });
              }
            }
          } catch {
            /* component widgets are best-effort in GUI mode */
          }
        }
      },

      setFooter() {},
      setHeader() {},

      setTitle(title: string) {
        const clean = stripAnsi(title).trim();
        broker.windowTitle = clean || null;
        broker.emit({ t: "ui_state", ui: broker.uiState() });
      },

      custom<T>(factory: any, options?: any): Promise<T> {
        return broker.startCustomTui<T>(factory, options, activeTheme());
      },

      pasteToEditor(text: string) {
        broker.editorVal = broker.editorVal ? broker.editorVal + text : text;
        broker.emit({ t: "ui_editor", text, mode: "paste" });
      },

      setEditorText(text: string) {
        broker.editorVal = text;
        broker.emit({ t: "ui_editor", text, mode: "set" });
      },

      getEditorText() {
        return broker.editorVal;
      },

      addAutocompleteProvider() {},
      setEditorComponent() {},
      getEditorComponent() {
        return undefined;
      },

      get theme() {
        return activeTheme();
      },

      getAllThemes() {
        return (opts?.getThemes?.() ?? []).map((t: any) => ({ name: t.name ?? "default", path: t.sourcePath }));
      },

      getTheme(name: string) {
        return (opts?.getThemes?.() ?? []).find((t: any) => t.name === name);
      },

      setTheme() {
        return { success: false, error: "Theme switching is controlled by Tandem's appearance setting" };
      },

      getToolsExpanded() {
        return broker.toolsExp;
      },

      setToolsExpanded(expanded: boolean) {
        broker.toolsExp = !!expanded;
      },
    } as ExtensionUIContext;
  }
}
