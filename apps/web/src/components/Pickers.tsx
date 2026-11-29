import { useEffect, useMemo, useRef, useState } from "react";
import { Icon } from "../icons";
import { MODE_INFO, MODE_ORDER, applyState, act, compact, loadModels, openSettings, setMode, ui } from "../actions";
import type { ModelsList, Mode, State } from "../types";
import { cx, fmtTokens } from "../util";
import { Popover } from "./common";

export function confirmBypass() {
  return confirm("Bypass permissions lets every command and edit run without asking. Continue?");
}

export function ModePopover({ anchor, mode, onClose }: { anchor: HTMLElement; mode: Mode; onClose: () => void }) {
  return (
    <Popover anchor={anchor} onClose={onClose} width={340}>
      <div className="pop-h">
        Permission mode <span>⇧⇥ cycles</span>
      </div>
      <div className="pop-list">
        {MODE_ORDER.map((m) => (
          <button
            key={m}
            className={cx("pop-i", mode === m && "sel")}
            onClick={() => {
              onClose();
              if (m === "bypass" && !confirmBypass()) return;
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
            ui({ t: "goal" });
          }}
        >
          <Icon name="target" className="ck muted-ic" />
          <span>
            <div>Goal…</div>
            <div className="muted" style={{ fontSize: 12, whiteSpace: "normal" }}>
              Keep working in rounds until acceptance criteria are met.
            </div>
          </span>
        </button>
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
  useEffect(() => {
    loadModels(true).then(setData);
    setTimeout(() => input.current?.focus(), 0);
  }, []);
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
      <div className="pop-list">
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
