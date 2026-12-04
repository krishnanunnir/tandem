import { useEffect, useMemo, useRef, useState } from "react";
import { Icon } from "../icons";
import { pcall } from "../actions";
import type { ProjectView } from "../store";
import { markdown } from "../markdown";
import { hydrateViz } from "../viz";
import { useTheme } from "../theme";
import { Empty } from "../components/common";
import { composer } from "../components/composerApi";
import { basename, cx, fmtAgo } from "../util";

interface PlanFile {
  path: string;
  title: string;
  modified: number;
}

export default function Plan({ view }: { view: ProjectView }) {
  const [plans, setPlans] = useState<PlanFile[] | null>(null);
  const [sel, setSel] = useState<string | null>(null);
  const [text, setText] = useState<string | null>(null);
  const md = useRef<HTMLDivElement>(null);
  const { theme } = useTheme();

  useEffect(() => {
    setPlans(null);
    setSel(null);
    setText(null);
  }, [view.id]);

  useEffect(() => {
    let off = false;
    pcall<PlanFile[]>("plan.list")
      .then((r) => {
        if (off) return;
        const list = Array.isArray(r) ? [...r].sort((a, b) => b.modified - a.modified) : [];
        setPlans(list);
        setSel((cur) => (cur && list.some((p) => p.path === cur) ? cur : list[0]?.path ?? null));
      })
      .catch(() => !off && setPlans([]));
    return () => {
      off = true;
    };
  }, [view.id, view.sessionsVersion]);

  useEffect(() => {
    if (!sel) return setText(null);
    let off = false;
    setText(null);
    pcall<{ text: string }>("files.read", { path: sel })
      .then((r) => !off && setText(r?.text ?? ""))
      .catch((e) => !off && setText(`_${e.message}_`));
    return () => {
      off = true;
    };
  }, [view.id, sel]);

  const html = useMemo(() => (text === null ? "" : markdown(text)), [text]);
  useEffect(() => {
    if (text !== null && md.current) hydrateViz(md.current, theme);
  }, [text, html, theme]);

  if (!plans) return <div className="wp-empty">Loading…</div>;
  if (!plans.length)
    return (
      <Empty icon="plan" title="No saved plans">
        Switch to <b>Plan mode</b> (Shift+Tab), ask for a plan, then use <b>Save plan</b> under the answer. Plans are stored in <code>.pi/plan/</code>.
      </Empty>
    );

  return (
    <div className="plans">
      <div className="plan-list">
        {plans.map((p) => (
          <button key={p.path} className={cx("plan-item", sel === p.path && "on")} onClick={() => setSel(p.path)} title={p.path}>
            <Icon name="plan" />
            <span className="txt">{p.title || basename(p.path)}</span>
            <span className="sub">{p.modified ? fmtAgo(p.modified) : ""}</span>
          </button>
        ))}
      </div>
      {sel && (
        <div className="plan-view">
          <div className="wp-head">
            <span className="faint small mono">{sel}</span>
            <div className="grow" />
            <button
              className="btn-sm"
              disabled={!text}
              onClick={() => {
                composer.set(`Implement the plan in @${sel} step by step, and verify the result.`);
                composer.focus();
              }}
            >
              <Icon name="play" /> Implement
            </button>
          </div>
          {text === null ? <div className="wp-empty">Loading…</div> : <div ref={md} className="md plan-md" dangerouslySetInnerHTML={{ __html: html }} />}
        </div>
      )}
    </div>
  );
}
