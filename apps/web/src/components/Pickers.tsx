import { useEffect, useMemo, useRef, useState } from "react";
import { Icon } from "../icons";
import { MODE_INFO, MODE_ORDER, applyState, act, compact, loadModels, openSettings, setMode, ui } from "../actions";
import { app, toast, useApp } from "../store";
import type { ModelsList, Mode, Project, State } from "../types";
import { call } from "../transport";
import { cx, fmtTokens } from "../util";
import { Popover, askConfirm } from "./common";
import { ApprovalChip, OrbitalSpinner } from "./Status";
import { openFolder } from "./Sidebar";

export function confirmBypass(): Promise<boolean> {
  return askConfirm({
    title: "Bypass all permission checks?",
    body: "Use this only in an isolated sandbox or throwaway checkout.",
    bullets: [
      "Shell commands run immediately without asking",
      "File edits and deletions apply automatically",
      "You can switch back anytime with Shift+Tab",
    ],
    confirmLabel: "Hold to enable bypass",
    tone: "danger",
    icon: "bolt",
    holdToConfirm: true,
  });
}

export function ModePopover({ anchor, mode, onClose }: { anchor: HTMLElement; mode: Mode; onClose: () => void }) {
  return (
    <Popover anchor={anchor} onClose={onClose} width={340}>
      <div className="pop-h">
        Permission mode <span>Shift+Tab cycles</span>
      </div>
      <div className="pop-list">
        {MODE_ORDER.map((m) => (
          <button
            key={m}
            className={cx("pop-i", mode === m && "sel")}
            onClick={async () => {
              onClose();
              if (m === "bypass" && !(await confirmBypass())) return;
              setMode(m);
            }}
          >
            {mode === m ? <Icon name="check" className="ck" /> : <span className="sp" />}
            <span>
              <div>{MODE_INFO[m].label}</div>
              <div className="muted" style={{ fontSize: 12, whiteSpace: "normal" }}>
                {MODE_INFO[m].desc}
              </div>
            </span>
          </button>
        ))}
        <div className="pop-sep" />
        <button
          className="pop-i"
          onClick={() => {
            onClose();
            ui({ t: "orchestrate" });
          }}
        >
          <Icon name="orchestrate" className="ck muted-ic" />
          <span>
            <div>Orchestrate…</div>
            <div className="muted" style={{ fontSize: 12, whiteSpace: "normal" }}>
              Split work across parallel workers.
            </div>
          </span>
        </button>
      </div>
    </Popover>
  );
}

export function ModelPopover({ anchor, state, onClose }: { anchor: HTMLElement; state: State; onClose: () => void }) {
  const [data, setData] = useState<ModelsList | null>(null);
  const [f, setF] = useState("");
  const [sel, setSel] = useState(0);
  const [thinking, setThinking] = useState(state.thinking);
  const input = useRef<HTMLInputElement>(null);
  const listEl = useRef<HTMLDivElement>(null);
  useEffect(() => {
    loadModels(true).then(setData);
    setTimeout(() => input.current?.focus(), 0);
  }, []);
  useEffect(() => {
    listEl.current?.querySelector(".sel")?.scrollIntoView({ block: "nearest" });
  }, [sel]);
  const providers = useMemo(() => new Map((data?.providers ?? []).map((p) => [p.id, p])), [data]);
  const items = useMemo(() => {
    if (!data) return [];
    const q = f.trim().toLowerCase();
    const curP = state.model?.provider;
    const ms = data.models.filter((m) => !q || `${m.name} ${m.id} ${m.provider}`.toLowerCase().includes(q));
    ms.sort((a, b) => Number(b.available) - Number(a.available) || Number(b.provider === curP) - Number(a.provider === curP) || a.provider.localeCompare(b.provider) || a.name.localeCompare(b.name));
    return q ? ms.slice(0, 80) : ms.filter((m) => m.available);
  }, [data, f, state.model?.provider]);

  const pick = async (i: number) => {
    const m = items[i];
    if (!m) return;
    onClose();
    if (!m.available) return openSettings("models", m.provider);
    const st = await act<State>("model.set", { provider: m.provider, id: m.id }, `Model: ${m.name}`);
    if (st) applyState(st);
  };

  let lastP: string | null = null;
  return (
    <Popover anchor={anchor} onClose={onClose} width={360} align="right">
      <div className="pop-search">
        <input
          ref={input}
          placeholder="Search models"
          spellCheck={false}
          value={f}
          onChange={(e) => (setF(e.target.value), setSel(0))}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") (e.preventDefault(), setSel((s) => Math.min(s + 1, items.length - 1)));
            if (e.key === "ArrowUp") (e.preventDefault(), setSel((s) => Math.max(s - 1, 0)));
            if (e.key === "Enter") (e.preventDefault(), pick(sel));
          }}
        />
      </div>
      <div className="pop-list" ref={listEl}>
        {!data && <div className="sb-empty">Loading models…</div>}
        {data && !items.length && (
          <div className="sb-empty">
            {f ? "No models match" : "No models available yet."}{" "}
            <button className="btn-sm" onClick={() => (onClose(), openSettings("models"))}>
              Add an API key
            </button>
          </div>
        )}
        {items.map((m, i) => {
          const head =
            m.provider !== lastP ? (
              <div className="pop-h" key={"h" + m.provider}>
                {providers.get(m.provider)?.name || m.provider}
                {!m.available && <button onClick={() => (onClose(), openSettings("models", m.provider))}>Add key</button>}
              </div>
            ) : null;
          lastP = m.provider;
          const cur = state.model?.provider === m.provider && state.model?.id === m.id;
          return [
            head,
            <button key={m.provider + "/" + m.id} className={cx("pop-i", i === sel && "sel", !m.available && "off")} onMouseEnter={() => setSel(i)} onClick={() => pick(i)}>
              {cur ? <Icon name="check" className="ck" /> : <span className="sp" />}
              <span className="txt">{m.name}</span>
              <span className="sub">
                {m.contextWindow ? fmtTokens(m.contextWindow) : ""}
                {m.reasoning ? " · reasoning" : ""}
              </span>
            </button>,
          ];
        })}
      </div>
      {!!state.thinkingLevels?.length && (
        <div className="pop-foot">
          <div className="seg-l">Thinking</div>
          <div className="seg">
            {state.thinkingLevels.map((l) => (
              <button
                key={l}
                className={l === thinking ? "on" : ""}
                onClick={async () => {
                  const st = await act<State>("thinking.set", { level: l });
                  if (st) {
                    applyState(st);
                    setThinking(l);
                  }
                }}
              >
                {l}
              </button>
            ))}
          </div>
        </div>
      )}
    </Popover>
  );
}

export function ContextPopover({ anchor, state, onClose }: { anchor: HTMLElement; state: State; onClose: () => void }) {
  const c = state.context;
  return (
    <Popover anchor={anchor} onClose={onClose} width={300} align="right">
      <div className="pop-h">Context window</div>
      <div style={{ padding: "4px 10px 10px", fontSize: 13.5 }}>
        {c ? `${fmtTokens(c.tokens || 0)} of ${fmtTokens(c.contextWindow || 0)} tokens used (${(c.percent || 0).toFixed(0)}%)` : "No usage yet"}
        {state.stats && (
          <div className="muted" style={{ marginTop: 4 }}>
            Session: {fmtTokens(state.stats.tokens || 0)} tokens · {state.stats.toolCalls || 0} tool calls
            {state.stats.cost ? ` · $${state.stats.cost.toFixed(3)}` : ""}
          </div>
        )}
        <div className="muted" style={{ marginTop: 4 }}>
          Automatic compaction: {state.autoCompaction ? "on" : "off"}
        </div>
      </div>
      <button className="pop-i" onClick={() => (onClose(), compact())}>
        <Icon name="compress" />
        <span>Compact now</span>
        <span className="sub">summarises older turns</span>
      </button>
    </Popover>
  );
}

export function ContextRing({ state, onClick }: { state: State; onClick: (el: HTMLElement) => void }) {
  const c = state.context;
  if (!c || !c.tokens) return null;
  const pct = c.percent != null ? Math.min(100, c.percent) : 0;
  return (
    <button
      className={cx("ctx", pct >= 70 && pct < 90 && "hi", pct >= 90 && "crit")}
      title={`Context: ${fmtTokens(c.tokens || 0)} / ${fmtTokens(c.contextWindow || 0)} tokens (${pct.toFixed(0)}%) · click to compact`}
      onClick={(e) => onClick(e.currentTarget)}
    >
      <svg viewBox="0 0 20 20">
        <circle className="bg" cx="10" cy="10" r="7.5" fill="none" strokeWidth="2.4" />
        <circle className="fg" cx="10" cy="10" r="7.5" fill="none" strokeWidth="2.4" strokeDasharray="47.12" strokeDashoffset={47.12 * (1 - pct / 100)} />
      </svg>
    </button>
  );
}

/** Project folder for the composer: pick a folder once, then switch between recent ones in one click. */
export function FolderButton() {
  const { projects, activeId, status } = useApp();
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const cur = projects.find((p) => p.id === activeId);
  return (
    <>
      <button
        className="folder-btn"
        title={cur ? (cur.scratch ? "Chatting without a project folder" : cur.path) : "Open a project folder"}
        aria-haspopup="listbox"
        aria-expanded={!!anchor}
        onClick={(e) => setAnchor((a) => (a ? null : e.currentTarget))}
      >
        <Icon name={cur?.scratch ? "spark" : "folder"} />
        <span className="nm">{cur ? (cur.scratch ? "No folder" : cur.name) : "Choose folder"}</span>
        <Icon name="chevdown" className="chev" />
      </button>
      {anchor && <FolderPopover anchor={anchor} projects={projects} activeId={activeId} status={status} onClose={() => setAnchor(null)} />}
    </>
  );
}

async function openNoFolder() {
  try {
    const rec = await call<Project>("projects.openScratch");
    await app.refreshProjects();
    if (rec?.id) app.activate(rec.id);
  } catch (e: any) {
    toast(e?.message ?? String(e));
  }
}

function FolderPopover({ anchor, projects, activeId, status, onClose }: { anchor: HTMLElement; projects: Project[]; activeId: string | null; status: Record<string, { busy: boolean; approvals: number }>; onClose: () => void }) {
  const [f, setF] = useState("");
  const [sel, setSel] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const listEl = useRef<HTMLDivElement>(null);
  useEffect(() => void setTimeout(() => (input.current ?? listEl.current)?.focus(), 0), []);
  useEffect(() => {
    listEl.current?.querySelector(".sel")?.scrollIntoView({ block: "nearest" });
  }, [sel]);
  const scratchProj = useMemo(() => projects.find((p) => p.scratch), [projects]);
  const isScratchActive = !!scratchProj && scratchProj.id === activeId;
  const q = f.trim().toLowerCase();
  const showNoFolder = !q || "no folder scratch general chat".includes(q);
  const items = useMemo(
    () => projects.filter((p) => !p.scratch && (!q || `${p.name} ${p.path}`.toLowerCase().includes(q))),
    [projects, q],
  );
  // Ordering: optional "No folder" (index 0), then matching folders, then "Open a folder".
  const offset = showNoFolder ? 1 : 0;
  const openIdx = offset + items.length;
  const count = openIdx + 1;
  const pick = (i: number) => {
    onClose();
    if (showNoFolder && i === 0) void openNoFolder();
    else if (i >= openIdx) void openFolder();
    else app.activate(items[i - offset].id);
  };
  const onNavKey = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") (e.preventDefault(), setSel((s) => Math.min(s + 1, count - 1)));
    else if (e.key === "ArrowUp") (e.preventDefault(), setSel((s) => Math.max(s - 1, 0)));
    else if (e.key === "Enter") (e.preventDefault(), pick(sel));
  };
  const home = (p: string) => p.replace(/^\/Users\/[^/]+|^\/home\/[^/]+/, "~");
  return (
    <Popover anchor={anchor} onClose={onClose} width={300}>
      <div className="pop-search">
        <input
          ref={input}
          placeholder="Search folders…"
          spellCheck={false}
          value={f}
          onChange={(e) => (setF(e.target.value), setSel(0))}
          onKeyDown={onNavKey}
        />
      </div>
      <div className="pop-list" ref={listEl} role="listbox" aria-label="Project folders">
        {showNoFolder && (
          <>
            <button
              role="option"
              aria-selected={isScratchActive}
              className={cx("pop-i folder-i no-folder-i", sel === 0 && "sel")}
              onMouseEnter={() => setSel(0)}
              onClick={() => pick(0)}
            >
              <Icon name="spark" className="nf-ic" />
              <span className="folder-txt">
                <span className="txt">No folder</span>
                <span className="path">Chat without a project folder</span>
              </span>
              {scratchProj && status[scratchProj.id]?.approvals ? (
                <ApprovalChip count={status[scratchProj.id].approvals} />
              ) : scratchProj && status[scratchProj.id]?.busy ? (
                <OrbitalSpinner size="sm" label="Working" />
              ) : null}
              {isScratchActive && <Icon name="check" className="ck" />}
            </button>
            {items.length > 0 && <div className="pop-div" />}
          </>
        )}
        {items.length > 0 && <div className="pop-h">Recent</div>}
        {f && !items.length && !showNoFolder && <div className="sb-empty">No folders match</div>}
        {items.map((p, idx) => {
          const i = idx + offset;
          return (
            <div key={p.id} className="pop-folder-row">
              <button role="option" aria-selected={p.id === activeId} className={cx("pop-i folder-i", i === sel && "sel")} onMouseEnter={() => setSel(i)} onClick={() => pick(i)} title={p.path}>
                <span className="folder-txt">
                  <span className="txt">{p.name}</span>
                  <span className="path">{"\u200e" + home(p.path) + "\u200e"}</span>
                </span>
                {status[p.id]?.approvals ? <ApprovalChip count={status[p.id].approvals} /> : status[p.id]?.busy ? <OrbitalSpinner size="sm" label="Working" /> : null}
                {p.id === activeId && <Icon name="check" className="ck" />}
              </button>
              <button
                className="icon-btn xs pop-folder-rm"
                title={`Remove ${p.name} from Tandem`}
                aria-label={`Remove ${p.name}`}
                onClick={async (e) => {
                  e.stopPropagation();
                  const ok = await askConfirm({
                    title: `Remove ${p.name}?`,
                    body: "This removes the folder from Tandem’s list. Your files and sessions on disk are not deleted.",
                    confirmLabel: "Remove folder",
                    tone: "danger",
                    icon: "trash",
                  });
                  if (!ok) return;
                  const list = await act<Project[]>("projects.remove", { id: p.id });
                  if (list) app.setProjects(list);
                }}
              >
                <Icon name="x" />
              </button>
            </div>
          );
        })}
        <div className="pop-div" />
        <button className={cx("pop-i", sel === openIdx && "sel")} onMouseEnter={() => setSel(openIdx)} onClick={() => pick(openIdx)}>
          <Icon name="folderPlus" />
          <span className="txt">Open a folder</span>
        </button>
      </div>
    </Popover>
  );
}
