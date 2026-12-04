import { useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties } from "react";
import { Icon } from "../icons";
import { resizeTui, respondUi, sendTuiInput } from "../actions";
import type { UiPromptReq } from "../types";
import { cx, MOD } from "../util";
import { layers } from "./common";

// ------------------------------------------------------------ timeout hook

function useCountdown(createdAt: number, timeout?: number) {
  const [left, setLeft] = useState<number | null>(() => (timeout ? Math.max(0, Math.ceil((createdAt + timeout - Date.now()) / 1000)) : null));
  useEffect(() => {
    if (!timeout) return setLeft(null);
    const tick = () => setLeft(Math.max(0, Math.ceil((createdAt + timeout - Date.now()) / 1000)));
    tick();
    const id = setInterval(tick, 500);
    return () => clearInterval(id);
  }, [createdAt, timeout]);
  return left;
}

// ------------------------------------------------------------ ANSI SGR parser

const ANSI_16 = [
  "#1e1e2e", "#e06c75", "#98c379", "#e5c07b", "#61afef", "#c678dd", "#56b6c2", "#dcdfe4",
  "#5c6370", "#ff7b86", "#a9dc76", "#ffd866", "#78dce8", "#ab9df2", "#78dce8", "#ffffff",
];

function ansi256(n: number): string {
  if (n < 16) return ANSI_16[n] ?? "#dcdfe4";
  if (n >= 232) {
    const g = 8 + (n - 232) * 10;
    return `rgb(${g},${g},${g})`;
  }
  const idx = n - 16;
  const r = Math.floor(idx / 36);
  const g = Math.floor((idx % 36) / 6);
  const b = idx % 6;
  const step = (v: number) => (v === 0 ? 0 : 55 + v * 40);
  return `rgb(${step(r)},${step(g)},${step(b)})`;
}

interface AnsiSpan {
  text: string;
  style: CSSProperties;
}

function parseAnsiLine(line: string): AnsiSpan[] {
  const out: AnsiSpan[] = [];
  const rx = /\x1b\[([0-9;]*)m/g;
  let fg: string | undefined;
  let bg: string | undefined;
  let bold = false;
  let dim = false;
  let italic = false;
  let underline = false;
  let inverse = false;
  let strike = false;

  const currentStyle = (): CSSProperties => {
    const s: CSSProperties = {};
    const effFg = inverse ? bg ?? "#18181b" : fg;
    const effBg = inverse ? fg ?? "#e4e4e7" : bg;
    if (effFg) s.color = effFg;
    if (effBg) s.backgroundColor = effBg;
    if (bold) s.fontWeight = 600;
    if (dim) s.opacity = 0.6;
    if (italic) s.fontStyle = "italic";
    if (underline || strike) s.textDecoration = [underline && "underline", strike && "line-through"].filter(Boolean).join(" ");
    return s;
  };

  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = rx.exec(line))) {
    if (m.index > last) out.push({ text: line.slice(last, m.index), style: currentStyle() });
    last = rx.lastIndex;
    const codes = (m[1] || "0").split(";").map((c) => parseInt(c || "0", 10));
    for (let i = 0; i < codes.length; i++) {
      const c = codes[i];
      if (c === 0) {
        fg = bg = undefined;
        bold = dim = italic = underline = inverse = strike = false;
      } else if (c === 1) bold = true;
      else if (c === 2) dim = true;
      else if (c === 3) italic = true;
      else if (c === 4) underline = true;
      else if (c === 7) inverse = true;
      else if (c === 9) strike = true;
      else if (c === 22) bold = dim = false;
      else if (c === 23) italic = false;
      else if (c === 24) underline = false;
      else if (c === 27) inverse = false;
      else if (c === 29) strike = false;
      else if (c === 39) fg = undefined;
      else if (c === 49) bg = undefined;
      else if (c >= 30 && c <= 37) fg = ANSI_16[c - 30];
      else if (c >= 90 && c <= 97) fg = ANSI_16[c - 90 + 8];
      else if (c >= 40 && c <= 47) bg = ANSI_16[c - 40];
      else if (c >= 100 && c <= 107) bg = ANSI_16[c - 100 + 8];
      else if (c === 38 && codes[i + 1] === 5 && codes[i + 2] !== undefined) {
        fg = ansi256(codes[i + 2]);
        i += 2;
      } else if (c === 48 && codes[i + 1] === 5 && codes[i + 2] !== undefined) {
        bg = ansi256(codes[i + 2]);
        i += 2;
      } else if (c === 38 && codes[i + 1] === 2 && codes[i + 4] !== undefined) {
        fg = `rgb(${codes[i + 2]},${codes[i + 3]},${codes[i + 4]})`;
        i += 4;
      } else if (c === 48 && codes[i + 1] === 2 && codes[i + 4] !== undefined) {
        bg = `rgb(${codes[i + 2]},${codes[i + 3]},${codes[i + 4]})`;
        i += 4;
      }
    }
  }
  if (last < line.length) out.push({ text: line.slice(last), style: currentStyle() });
  return out;
}

function keyEventToAnsi(e: React.KeyboardEvent): string | null {
  if (e.metaKey) return null;
  if (e.key === "Enter") return e.shiftKey ? "\x1b[13;2u" : "\r";
  if (e.key === "Escape") return "\x1b";
  if (e.key === "Tab") return e.shiftKey ? "\x1b[Z" : "\t";
  if (e.key === "Backspace") return "\x7f";
  if (e.key === "Delete") return "\x1b[3~";
  if (e.key === "ArrowUp") return "\x1b[A";
  if (e.key === "ArrowDown") return "\x1b[B";
  if (e.key === "ArrowRight") return "\x1b[C";
  if (e.key === "ArrowLeft") return "\x1b[D";
  if (e.key === "Home") return "\x1b[H";
  if (e.key === "End") return "\x1b[F";
  if (e.key === "PageUp") return "\x1b[5~";
  if (e.key === "PageDown") return "\x1b[6~";
  if (e.ctrlKey && e.key.length === 1) {
    const code = e.key.toUpperCase().charCodeAt(0) - 64;
    if (code >= 1 && code <= 26) return String.fromCharCode(code);
  }
  if (e.altKey && e.key.length === 1) return "\x1b" + e.key;
  if (!e.ctrlKey && e.key.length === 1) return e.key;
  return null;
}

// ------------------------------------------------------------ sub-cards

function ConfirmPrompt({ req, top }: { req: Extract<UiPromptReq, { kind: "confirm" }>; top: boolean }) {
  const left = useCountdown(req.createdAt, req.timeout);

  useEffect(() => {
    if (!top) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || layers.modals || layers.popovers) return;
      const a = document.activeElement;
      if (a && /INPUT|TEXTAREA|SELECT/.test(a.tagName)) return;
      if (e.key === "Enter") {
        e.preventDefault();
        respondUi(req.id, { confirmed: true });
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        respondUi(req.id, { cancelled: true, confirmed: false });
      }
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [req.id, top]);

  return (
    <div className={cx("perm prompt-card", top && "top")} role="group" aria-label={req.title}>
      <div className="perm-head">
        <span className="ic"><Icon name="alert" /></span>
        <div className="perm-title-col">
          <div className="t">{req.title}</div>
          {req.message && <div className="s">{req.message}</div>}
        </div>
        {left !== null && <span className="perm-tag mono">{left}s</span>}
      </div>
      <div className="perm-bar">
        <div className="perm-left">
          <button className="perm-btn ghost" onClick={() => respondUi(req.id, { cancelled: true, confirmed: false })}>
            Cancel <span className="k mono">Esc</span>
          </button>
        </div>
        <div className="perm-right">
          <button className="perm-btn pri" onClick={() => respondUi(req.id, { confirmed: true })}>
            Confirm <span className="k mono">⏎</span>
          </button>
        </div>
      </div>
    </div>
  );
}

function SelectPrompt({ req, top }: { req: Extract<UiPromptReq, { kind: "select" }>; top: boolean }) {
  const [sel, setSel] = useState(0);
  const left = useCountdown(req.createdAt, req.timeout);
  const selRef = useRef(sel);
  selRef.current = sel;

  useEffect(() => {
    if (!top) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || layers.modals || layers.popovers) return;
      const a = document.activeElement;
      if (a && /INPUT|TEXTAREA|SELECT/.test(a.tagName)) return;
      const n = req.options.length;
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setSel((s) => (s + 1) % Math.max(1, n));
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setSel((s) => (s - 1 + Math.max(1, n)) % Math.max(1, n));
      } else if (e.key === "Enter" && n > 0) {
        e.preventDefault();
        respondUi(req.id, { value: req.options[selRef.current] });
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        respondUi(req.id, { cancelled: true });
      } else if (/^[1-9]$/.test(e.key)) {
        const idx = Number(e.key) - 1;
        if (idx < n) {
          e.preventDefault();
          respondUi(req.id, { value: req.options[idx] });
        }
      }
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [req.id, req.options, top]);

  return (
    <div className={cx("perm prompt-card", top && "top")} role="group" aria-label={req.title}>
      <div className="perm-head">
        <span className="ic"><Icon name="command" /></span>
        <div className="perm-title-col">
          <div className="t">{req.title}</div>
          <div className="s">Choose an option</div>
        </div>
        {left !== null && <span className="perm-tag mono">{left}s</span>}
      </div>
      <div className="prompt-opts" role="listbox">
        {req.options.map((opt, i) => (
          <button
            key={i}
            role="option"
            aria-selected={i === sel}
            className={cx("prompt-opt", i === sel && "sel")}
            onMouseEnter={() => setSel(i)}
            onClick={() => respondUi(req.id, { value: opt })}
          >
            <span className="prompt-opt-n mono">{i + 1}</span>
            <span className="prompt-opt-lbl">{opt}</span>
          </button>
        ))}
      </div>
      <div className="perm-bar">
        <div className="perm-left">
          <button className="perm-btn ghost" onClick={() => respondUi(req.id, { cancelled: true })}>
            Cancel <span className="k mono">Esc</span>
          </button>
        </div>
        <div className="perm-right">
          {req.options.length > 0 && (
            <button className="perm-btn pri" onClick={() => respondUi(req.id, { value: req.options[sel] })}>
              Choose <span className="k mono">⏎</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

function InputPrompt({ req, top }: { req: Extract<UiPromptReq, { kind: "input" }>; top: boolean }) {
  const [val, setVal] = useState("");
  const left = useCountdown(req.createdAt, req.timeout);

  return (
    <div className={cx("perm prompt-card", top && "top")} role="group" aria-label={req.title}>
      <div className="perm-head">
        <span className="ic"><Icon name="edit" /></span>
        <div className="perm-title-col">
          <div className="t">{req.title}</div>
        </div>
        {left !== null && <span className="perm-tag mono">{left}s</span>}
      </div>
      <div className="prompt-body">
        <input
          autoFocus={top}
          className="prompt-input"
          value={val}
          placeholder={req.placeholder || "Type your response…"}
          onChange={(e) => setVal(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              respondUi(req.id, { value: val });
            } else if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              respondUi(req.id, { cancelled: true });
            }
          }}
        />
      </div>
      <div className="perm-bar">
        <div className="perm-left">
          <button className="perm-btn ghost" onClick={() => respondUi(req.id, { cancelled: true })}>
            Cancel <span className="k mono">Esc</span>
          </button>
        </div>
        <div className="perm-right">
          <button className="perm-btn pri" onClick={() => respondUi(req.id, { value: val })}>
            Submit <span className="k mono">⏎</span>
          </button>
        </div>
      </div>
    </div>
  );
}

function EditorPrompt({ req, top }: { req: Extract<UiPromptReq, { kind: "editor" }>; top: boolean }) {
  const [val, setVal] = useState(req.prefill ?? "");

  return (
    <div className={cx("perm prompt-card", top && "top")} role="group" aria-label={req.title}>
      <div className="perm-head">
        <span className="ic"><Icon name="edit" /></span>
        <div className="perm-title-col">
          <div className="t">{req.title}</div>
          <div className="s">Multi-line editor</div>
        </div>
      </div>
      <div className="prompt-body">
        <textarea
          autoFocus={top}
          className="prompt-textarea mono"
          rows={8}
          value={val}
          onChange={(e) => setVal(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              respondUi(req.id, { value: val });
            } else if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              respondUi(req.id, { cancelled: true });
            }
          }}
        />
      </div>
      <div className="perm-bar">
        <div className="perm-left">
          <button className="perm-btn ghost" onClick={() => respondUi(req.id, { cancelled: true })}>
            Cancel <span className="k mono">Esc</span>
          </button>
        </div>
        <div className="perm-right">
          <button className="perm-btn pri" onClick={() => respondUi(req.id, { value: val })}>
            Save <span className="k mono">{MOD}⏎</span>
          </button>
        </div>
      </div>
    </div>
  );
}

function QuestionsPrompt({ req, top }: { req: Extract<UiPromptReq, { kind: "questions" }>; top: boolean }) {
  const total = req.questions.length;
  const [step, setStep] = useState(0);
  const [answers, setAnswers] = useState<string[]>(() => req.questions.map(() => ""));
  const [selected, setSelected] = useState<string[][]>(() => req.questions.map(() => []));
  const inputRef = useRef<HTMLTextAreaElement>(null);

  const q = req.questions[step] ?? req.questions[0];

  const finalAnswer = (idx: number) => {
    const picked = selected[idx] ?? [];
    const custom = (answers[idx] ?? "").trim();
    if (picked.length && custom) return `${picked.join(", ")} — ${custom}`;
    if (picked.length) return picked.join(", ");
    return custom;
  };

  const hasAnswer = (idx: number) => finalAnswer(idx).length > 0;
  const answeredCount = req.questions.filter((_, i) => hasAnswer(i)).length;

  const toggleOption = (opt: string) => {
    setSelected((prev) =>
      prev.map((arr, i) => {
        if (i !== step) return arr;
        if (q.multi) return arr.includes(opt) ? arr.filter((x) => x !== opt) : [...arr, opt];
        return arr[0] === opt ? [] : [opt];
      }),
    );
  };

  const submitAll = () => {
    respondUi(req.id, { answers: req.questions.map((_, i) => finalAnswer(i)) });
  };

  useEffect(() => {
    if (top && !q.options?.length) {
      requestAnimationFrame(() => inputRef.current?.focus());
    }
  }, [step, top, q.options?.length]);

  return (
    <div className={cx("perm prompt-card", top && "top")} role="group" aria-label="Questions from agent">
      <div className="perm-head">
        <span className="ic"><Icon name="help" /></span>
        <div className="perm-title-col">
          <div className="t">{total === 1 ? "Question" : `Questions (${answeredCount}/${total} answered)`}</div>
          {total > 1 && (
            <div className="q-tabs" role="tablist">
              {req.questions.map((_, i) => (
                <button
                  key={i}
                  role="tab"
                  aria-selected={i === step}
                  className={cx("q-tab", i === step && "on", hasAnswer(i) && "done")}
                  onClick={() => setStep(i)}
                >
                  {hasAnswer(i) && <Icon name="check" />}
                  <span>Q{i + 1}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      </div>

      <div className="prompt-body">
        <div className="q-text">{q.text}</div>
        {q.context && <div className="q-ctx">{q.context}</div>}

        {q.options && q.options.length > 0 && (
          <div className="prompt-opts">
            {q.options.map((opt, oi) => {
              const on = (selected[step] ?? []).includes(opt);
              return (
                <button key={oi} type="button" className={cx("prompt-opt", on && "sel")} onClick={() => toggleOption(opt)}>
                  <span className="prompt-opt-n mono">{on ? "✓" : oi + 1}</span>
                  <span className="prompt-opt-lbl">{opt}</span>
                </button>
              );
            })}
          </div>
        )}

        <textarea
          ref={inputRef}
          className="prompt-textarea"
          rows={q.options?.length ? 2 : 3}
          value={answers[step] ?? ""}
          placeholder={q.options?.length ? "Or type a custom answer / extra note…" : "Type your answer…"}
          onChange={(e) => setAnswers((prev) => prev.map((a, i) => (i === step ? e.target.value : a)))}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              respondUi(req.id, { cancelled: true });
              return;
            }
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              submitAll();
              return;
            }
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              if (step < total - 1) setStep((s) => s + 1);
              else submitAll();
            }
          }}
        />
      </div>

      <div className="perm-bar">
        <div className="perm-left">
          <button className="perm-btn ghost" onClick={() => respondUi(req.id, { cancelled: true })}>
            Cancel <span className="k mono">Esc</span>
          </button>
          {total > 1 && step > 0 && (
            <button className="perm-btn sec" onClick={() => setStep((s) => s - 1)}>
              Previous
            </button>
          )}
        </div>
        <div className="perm-right">
          {step < total - 1 ? (
            <button className="perm-btn pri" onClick={() => setStep((s) => s + 1)}>
              Next <span className="k mono">⏎</span>
            </button>
          ) : (
            <button className="perm-btn pri" onClick={submitAll}>
              Submit {total > 1 ? "answers" : "answer"} <span className="k mono">⏎</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

function VirtualTuiPrompt({ req, top }: { req: Extract<UiPromptReq, { kind: "custom" }>; top: boolean }) {
  const screenRef = useRef<HTMLDivElement>(null);
  const lastSize = useRef({ cols: req.cols, rows: req.rows });

  useEffect(() => {
    if (top) requestAnimationFrame(() => screenRef.current?.focus());
  }, [top, req.id]);

  useEffect(() => {
    const el = screenRef.current;
    if (!el) return;
    const measure = () => {
      const w = el.clientWidth - 24;
      if (w <= 0) return;
      const cols = Math.max(40, Math.min(160, Math.floor(w / 7.6)));
      const rows = 24;
      if (Math.abs(cols - lastSize.current.cols) >= 2) {
        lastSize.current = { cols, rows };
        resizeTui(req.id, cols, rows);
      }
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [req.id]);

  const parsedLines = useMemo(() => (req.lines || []).map(parseAnsiLine), [req.lines]);

  return (
    <div className={cx("perm prompt-card tui-card", top && "top")} role="group" aria-label={req.title || "Extension terminal UI"}>
      <div className="perm-head">
        <span className="ic"><Icon name="terminal" /></span>
        <div className="perm-title-col">
          <div className="t">{req.title || "Extension UI"}</div>
          <div className="s">Interactive extension view · click inside to type</div>
        </div>
        <button className="perm-btn ghost" onClick={() => respondUi(req.id, { cancelled: true })}>
          Close
        </button>
      </div>
      <div
        ref={screenRef}
        tabIndex={0}
        className="tui-screen mono"
        onKeyDown={(e) => {
          const seq = keyEventToAnsi(e);
          if (seq === null) return;
          e.preventDefault();
          e.stopPropagation();
          sendTuiInput(req.id, seq);
        }}
        onPaste={(e) => {
          const text = e.clipboardData?.getData("text/plain");
          if (text) {
            e.preventDefault();
            sendTuiInput(req.id, text);
          }
        }}
      >
        {parsedLines.map((spans, li) => (
          <div className="tui-line" key={li}>
            {spans.length === 0 ? "\u00a0" : spans.map((sp, si) => <span key={si} style={sp.style}>{sp.text}</span>)}
          </div>
        ))}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ export

export function PromptCard({ req, top }: { req: UiPromptReq; top: boolean }) {
  switch (req.kind) {
    case "confirm":
      return <ConfirmPrompt req={req} top={top} />;
    case "select":
      return <SelectPrompt req={req} top={top} />;
    case "input":
      return <InputPrompt req={req} top={top} />;
    case "editor":
      return <EditorPrompt req={req} top={top} />;
    case "questions":
      return <QuestionsPrompt req={req} top={top} />;
    case "custom":
      return <VirtualTuiPrompt req={req} top={top} />;
  }
}
