import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Icon } from "../icons";
import { markdown } from "../markdown";
import { hydrateViz } from "../viz";
import { useTheme } from "../theme";
import { app, useProject } from "../store";
import type { Item } from "../store";
import type { ApprovalReq } from "../types";
import { act, approve, openSettings, sendText, setMode, ui } from "../actions";
import { copyText, cx, fmtDuration } from "../util";
import { CopyButton } from "./common";
import { composer } from "./composerApi";
import { CommandGroup, ExploreGroup, isExploreRun, ToolRow, toolRuns } from "./Tools";
import { activitySummary, blocks, htmlRendersOf, viewedImagePaths } from "../steps";
import type { Step } from "../steps";
import { ApprovalCard } from "./Approval";
import { PromptCard } from "./PromptCard";
import { Hero } from "./Hero";
import { HtmlRenderFrame } from "./HtmlRenderFrame";
import { openLightbox } from "./Lightbox";
import { OrbitalSpinner, StatusGlyph } from "./Status";
import { ViewedImagesStrip } from "./ViewedImages";

// ---------------------------------------------------------------- rows

const UserRow = memo(function UserRow({ it }: { it: Extract<Item, { kind: "user" }> }) {
  const extra = it.imageCount - it.images.length;
  return (
    <div className="msg-user turn done-row">
      <div className="bubble">
        {it.images.length > 0 && (
          <div className="bubble-imgs">
            {it.images.map((src, i) => (
              <img
                key={i}
                src={src}
                alt={`attachment ${i + 1}`}
                onClick={() => openLightbox(it.images.map((s, k) => ({ src: s, name: `Attachment ${k + 1}` })), i)}
              />
            ))}
          </div>
        )}
        {it.text}
        {extra > 0 && <div className="bubble-imgnote"><Icon name="image" />{extra} image{extra > 1 ? "s" : ""}</div>}
      </div>
    </div>
  );
});

const ThinkingRow = memo(function ThinkingRow({ it }: { it: Extract<Item, { kind: "thinking" }> }) {
  const [open, setOpen] = useState(false);
  return (
    <div className={cx("think turn", !it.done && "live", open && "open", it.done && "done-row")}>
      <button className="think-head" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        <Icon name="brain" />
        <span className="lbl">{it.done ? (it.secs ? `Thought for ${it.secs}s` : "Thoughts") : "Thinking…"}</span>
        <Icon name="chev" className="chev" />
      </button>
      <div className="think-body">
        <div>{open && <div className="think-text">{it.text}</div>}</div>
      </div>
    </div>
  );
});

const TextRow = memo(function TextRow({ it, planMode }: { it: Extract<Item, { kind: "text" }>; planMode: boolean }) {
  const [saved, setSaved] = useState<string | null>(null);
  const md = useRef<HTMLDivElement>(null);
  const { theme } = useTheme();
  const html = useMemo(() => markdown(it.text), [it.text]);
  useEffect(() => {
    if (it.done && md.current) hydrateViz(md.current, theme);
  }, [it.done, html, theme]);
  return (
    <div className={cx("msg-assistant turn", it.done && "done-row")}>
      <div ref={md} className={cx("md", !it.done && "streaming")} dangerouslySetInnerHTML={{ __html: html }} />
      {it.done && planMode && it.text.length > 40 && (
        <div className="msg-actions show">
          <button
            className="btn-sm"
            disabled={!!saved}
            onClick={async () => {
              const title = /^#+\s*(.+)$/m.exec(it.text)?.[1]?.slice(0, 80);
              const r = await act<{ path: string }>("plan.save", { markdown: it.text, title }, "Plan saved");
              if (r) {
                setSaved(r.path);
                app.active?.bumpSessions();
              }
            }}
          >
            <Icon name="plan" /> {saved ? "Saved" : "Save plan"}
          </button>
          {saved && (
            <button className="btn-sm ghost" onClick={() => ui({ t: "workpanel", tab: "plan" })}>
              Open in Plan tab
            </button>
          )}
        </div>
      )}
    </div>
  );
});

const ToolsRow = memo(function ToolsRow({ it }: { it: Extract<Item, { kind: "tools" }> }) {
  const done = it.tools.every((t) => t.state === "ok" || t.state === "fail" || t.state === "denied");
  return (
    <div className={cx("tools turn", done && "done-row")}>
      {toolRuns(it.tools).map((run) =>
        // A command waiting for approval stays on its own row so it is never hidden.
        run[0].name === "bash" && !run.some((t) => t.state === "waiting") ? (
          <CommandGroup key={run[0].id} tools={run} />
        ) : isExploreRun(run) ? (
          <ExploreGroup key={run[0].id} tools={run} />
        ) : (
          run.map((t) => <ToolRow key={t.id} t={t} />)
        ),
      )}
    </div>
  );
});

/** A dead OAuth refresh token ("OAuth refresh failed for anthropic", invalid_grant): returns the provider id ("" if unknown). */
function expiredSignIn(text: string): string | null {
  const m = /OAuth refresh failed for ([\w.-]+)/.exec(text);
  return m ? m[1] : /invalid_grant/.test(text) ? "" : null;
}

const NoticeRow = memo(function NoticeRow({ it }: { it: Extract<Item, { kind: "notice" }> }) {
  const provider = it.level === "err" ? expiredSignIn(it.text) : null;
  const [details, setDetails] = useState(false);
  const name = provider ? provider.charAt(0).toUpperCase() + provider.slice(1).replace(/-/g, " ") + " " : "";
  return (
    <div className={cx("notice turn", it.level === "err" ? "err" : "info")}>
      <Icon name={it.level === "err" ? "alert" : "pause"} />
      <span className="notice-text">
        {provider === null ? it.text : `Your ${name}sign-in expired.`}
        {provider !== null && details && <span className="notice-details">{it.text}</span>}
      </span>
      {provider !== null && (
        <>
          <button className="btn-sm" onClick={() => openSettings("models", provider || undefined)}>
            Sign in again
          </button>
          <button className="btn-sm" aria-expanded={details} onClick={() => setDetails((d) => !d)}>
            Details
          </button>
        </>
      )}
      {it.retry && (
        <button
          className="btn-sm"
          onClick={() => {
            app.active?.dismissNotice(it.id);
            sendText(it.retry!);
          }}
        >
          Retry
        </button>
      )}
    </div>
  );
});

const BashRow = memo(function BashRow({ it }: { it: Extract<Item, { kind: "bash" }> }) {
  const failed = it.exitCode != null && it.exitCode !== 0;
  return (
    <div className={cx("bash-msg turn", !it.running && "done-row")}>
      <div className={cx("cmd-surface", failed && "err")}>
        <div className="cmd-surf-head">
          <span className="cmd-surf-prompt" aria-hidden="true">$</span>
          <code className="cmd-surf-cmd">{it.command}</code>
          <span className="cmd-surf-meta">
            {it.excluded && <span className="bash-tag" title="Output was not sent to the model (!! prefix)">not in context</span>}
            {it.running ? (
              <span className="cmd-surf-exit">running…</span>
            ) : it.cancelled ? (
              <span className="cmd-surf-exit">cancelled</span>
            ) : it.exitCode != null ? (
              <span className={cx("cmd-surf-exit", failed && "err")}>exit {it.exitCode}</span>
            ) : null}
          </span>
        </div>
        {(it.output || !it.running) && (
          <div className="cmd-surf-body">
            <pre className="cmd-surf-out">{it.output || "(no output)"}</pre>
          </div>
        )}
      </div>
    </div>
  );
});

const NoteRow = memo(function NoteRow({ it }: { it: Extract<Item, { kind: "note" }> }) {
  return (
    <div className="compact-note turn">
      <span>{it.label}</span>
      <button onClick={() => ui({ t: "text", title: it.title, text: it.summary })}>{it.action ?? "summary"}</button>
    </div>
  );
});

const CustomRow = memo(function CustomRow({ it }: { it: Extract<Item, { kind: "custom" }> }) {
  const html = useMemo(() => markdown(it.text), [it.text]);
  return (
    <div className="msg-assistant turn done-row">
      <div className="md" dangerouslySetInnerHTML={{ __html: html }} />
    </div>
  );
});

const MetaRow = memo(function MetaRow({ it }: { it: Extract<Item, { kind: "meta" }> }) {
  return (
    <div className="turn-meta turn">
      <CopyButton text={it.copy} label={false} className="icon-btn" title="Copy last answer" />
      {it.bits.map((b, i) => (
        <span key={i} className="bit">
          {i > 0 && <span className="sep" />}
          <span>{b}</span>
        </span>
      ))}
    </div>
  );
});

/** A run of thinking and tool steps as one line ("Ran 6 commands, read 2 files"), like Claude. */
const Activity = memo(function Activity({ steps }: { steps: Step[] }) {
  const [open, setOpen] = useState(false);
  const tools = useMemo(() => steps.flatMap((s) => (s.kind === "tools" ? s.tools : [])), [steps]);
  const live = steps.some((s) => (s.kind === "thinking" ? !s.done : s.tools.some((t) => t.state === "running" || t.state === "waiting")));
  const viewedImages = useMemo(() => viewedImagePaths(tools), [tools]);
  const renders = useMemo(() => htmlRendersOf(tools), [tools]);
  const extras = (
    <>
      {viewedImages.length > 0 && <ViewedImagesStrip paths={viewedImages} />}
      {renders.map((r) => (
        <HtmlRenderFrame key={r.id} render={r} />
      ))}
    </>
  );
  if (steps.length === 1 || !tools.length) {
    return (
      <>
        {steps.map((s) => (
          <Row key={s.id} it={s} planMode={false} />
        ))}
        {extras}
      </>
    );
  }
  const { text, failed, ms } = activitySummary(tools);
  const last = steps[steps.length - 1];
  return (
    <>
      <div className={cx("activity turn", open && "open", !live && "done-row")}>
        <button className="act-head" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
          <StatusGlyph tone={live ? "running" : failed ? "err" : "ok"} size="sm" />
          <span className="act-txt">{text}</span>
          {failed > 0 && (
            <>
              <span className="act-sep" aria-hidden="true">·</span>
              <span className="act-err">{failed} failed</span>
            </>
          )}
          {!live && ms > 0 && (
            <>
              <span className="act-sep" aria-hidden="true">·</span>
              <span className="act-ms">{fmtDuration(ms)}</span>
            </>
          )}
          <Icon name="chev" className="chev" />
        </button>
        {open ? (
          <div className="act-body">
            {steps.map((s) => (
              <Row key={s.id} it={s} planMode={false} />
            ))}
          </div>
        ) : (
          live && (
            <div className="act-body">
              <Row it={last} planMode={false} />
            </div>
          )
        )}
      </div>
      {extras}
    </>
  );
});

function Row({ it, planMode }: { it: Item; planMode: boolean }) {
  switch (it.kind) {
    case "user":
      return <UserRow it={it} />;
    case "thinking":
      return <ThinkingRow it={it} />;
    case "text":
      return <TextRow it={it} planMode={planMode} />;
    case "tools":
      return <ToolsRow it={it} />;
    case "notice":
      return <NoticeRow it={it} />;
    case "bash":
      return <BashRow it={it} />;
    case "note":
      return <NoteRow it={it} />;
    case "custom":
      return <CustomRow it={it} />;
    case "meta":
      return <MetaRow it={it} />;
  }
}

// ---------------------------------------------------------------- live area

const VERBS = ["Thinking", "Pondering", "Reasoning", "Exploring", "Considering", "Working", "Tinkering", "Crafting", "Mulling", "Synthesizing", "Untangling", "Brewing"];

function Working({ start, label }: { start: number | null; label?: string }) {
  const [, tick] = useState(0);
  const [verb, setVerb] = useState(() => Math.floor(Math.random() * VERBS.length));
  useEffect(() => {
    const t1 = setInterval(() => tick((n) => n + 1), 1000);
    const t2 = setInterval(() => setVerb((v) => (v + 1) % VERBS.length), 3200);
    return () => (clearInterval(t1), clearInterval(t2));
  }, []);
  const secs = start ? Math.max(0, Math.round((Date.now() - start) / 1000)) : 0;
  const clock = `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}`;
  return (
    <div className="working" role="status">
      <OrbitalSpinner size="sm" />
      <span className="verb">{label ?? VERBS[verb]}…</span>
      <span className="meta">
        <span>{clock}</span>
        <span className="sep" aria-hidden="true">·</span>
        <span className="hint" title="Press Esc to interrupt">Esc to stop</span>
      </span>
    </div>
  );
}

function PlanBar() {
  return (
    <div className="plan-bar turn">
      <div className="t">
        <Icon name="plan" /> Ready to build this plan?
      </div>
      <div className="d">Plan mode kept the workspace read-only. Choose how Tandem should carry it out.</div>
      <div className="row">
        <button
          className="btn primary"
          onClick={async () => {
            app.active?.hidePlanBar();
            await setMode("acceptEdits", false);
            sendText("The plan is approved. Implement it now, step by step, and verify the result.");
          }}
        >
          Approve · auto-accept edits
        </button>
        <button
          className="btn"
          onClick={async () => {
            app.active?.hidePlanBar();
            await setMode("ask", false);
            sendText("The plan is approved. Implement it now, step by step, and verify the result.");
          }}
        >
          Approve · ask before each edit
        </button>
        <button
          className="btn"
          onClick={() => {
            app.active?.hidePlanBar();
            composer.focus();
          }}
        >
          Keep planning
        </button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- transcript

export function Transcript({ projectId }: { projectId: string }) {
  const view = useProject(projectId);
  const scroller = useRef<HTMLDivElement>(null);
  const col = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const [showJump, setShowJump] = useState(false);
  const planMode = view.state?.mode === "plan";
  const empty = view.loaded && view.items.length === 0 && !view.busy;

  // Follow the bottom while content grows: one read + one write per frame, from a ResizeObserver.
  useEffect(() => {
    const sc = scroller.current;
    const c = col.current;
    if (!sc || !c) return;
    const ro = new ResizeObserver(() => {
      if (stick.current) sc.scrollTop = sc.scrollHeight;
    });
    ro.observe(c);
    return () => ro.disconnect();
  }, []);
  useLayoutEffect(() => {
    stick.current = true;
    setShowJump(false);
    const sc = scroller.current;
    if (sc) sc.scrollTop = sc.scrollHeight;
  }, [view.epoch, view.id]);

  const onScroll = useCallback(() => {
    const sc = scroller.current!;
    const near = sc.scrollHeight - sc.scrollTop - sc.clientHeight < 80;
    stick.current = near;
    setShowJump((s) => (s === !near ? s : !near));
  }, []);

  const onClick = useCallback((e: React.MouseEvent) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>("[data-copy-code]");
    if (!b || b.dataset.copied === "1") return;
    const code = b.closest(".codeblock")?.querySelector("pre")?.textContent ?? "";
    copyText(code);
    const prev = b.innerHTML;
    b.dataset.copied = "1";
    b.textContent = "Copied";
    setTimeout(() => {
      b.innerHTML = prev;
      delete b.dataset.copied;
    }, 1200);
  }, []);

  // "Save plan" goes under the last text block of each turn only.
  const finalTexts = useMemo(() => {
    const ids = new Set<string>();
    if (!planMode) return ids;
    let last: string | null = null;
    for (const it of view.items) {
      if (it.kind === "user") {
        if (last) ids.add(last);
        last = null;
      } else if (it.kind === "text") last = it.id;
    }
    if (last && !view.busy) ids.add(last);
    return ids;
  }, [view.items, planMode, view.busy]);

  const prevBlocks = useRef<(Item | Step[])[]>([]);
  const itemBlocks = useMemo(() => {
    const next = blocks(view.items, prevBlocks.current);
    prevBlocks.current = next;
    return next;
  }, [view.items]);
  const approvals: ApprovalReq[] = view.approvals;
  const top = approvals[approvals.length - 1];
  const prompts = view.prompts;
  const topPrompt = prompts[prompts.length - 1];
  const workingLabel = view.compacting ? "Compacting context" : view.extUi?.workingMessage || undefined;

  return (
    <div className="scroll-wrap">
      <div className="scroller" ref={scroller} onScroll={onScroll} onClick={onClick}>
        <div className="col" ref={col}>
          {empty && <Hero key={`${view.id}:${view.epoch}`} state={view.state} />}
          {itemBlocks.map((b) => (Array.isArray(b) ? <Activity key={"a" + b[0].id} steps={b} /> : <Row key={b.id} it={b} planMode={finalTexts.has(b.id)} />))}
          {view.planBar && !view.busy && <PlanBar />}
          {approvals.map((a) => (
            <ApprovalCard key={a.id} req={a} top={a === top && prompts.length === 0} onDecide={(action, fb) => approve(a.id, action, fb)} />
          ))}
          {prompts.map((p) => (
            <PromptCard key={p.id} req={p} top={p === topPrompt} />
          ))}
          {(view.busy || view.compacting) && approvals.length === 0 && prompts.length === 0 && <Working start={view.turnStart} label={workingLabel} />}
        </div>
      </div>
      <button
        className={cx("jump", showJump && "show")}
        title="Jump to latest"
        aria-label="Jump to latest"
        onClick={() => {
          const sc = scroller.current!;
          sc.scrollTo({ top: sc.scrollHeight, behavior: "smooth" });
          stick.current = true;
        }}
      >
        <Icon name="down" />
      </button>
    </div>
  );
}
