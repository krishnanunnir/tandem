import { useEffect, useState } from "react";
import { Icon } from "../icons";
import { pcall } from "../actions";
import type { ProjectView } from "../store";
import { isUnavailable } from "../transport";
import { markdown } from "../markdown";
import { Empty } from "../components/common";
import { composer } from "../components/composerApi";
import { cx, fmtAgo } from "../util";

interface PlanFile {
  path: string;
  title: string;
  modified: number;
}

export default function Plan({ view }: { view: ProjectView }) {
  const [plans, setPlans] = useState<PlanFile[] | null>(null);
  const [state, setState] = useState<"ok" | "unavailable">("ok");
  const [sel, setSel] = useState<string | null>(null);
  const [text, setText] = useState<string | null>(null);

  useEffect(() => {
    pcall<PlanFile[]>("plan.list")
      .then((r) => {
        const list = Array.isArray(r) ? [...r].sort((a, b) => b.modified - a.modified) : [];
        setPlans(list);
        if (!sel && list[0]) setSel(list[0].path);
      })
      .catch((e) => (setPlans([]), isUnavailable(e) && setState("unavailable")));
  }, [view.id, view.sessionsVersion]);

  useEffect(() => {
    if (!sel) return setText(null);
    setText(null);
    pcall<{ text: string }>("files.read", { path: sel })
      .then((r) => setText(r?.text ?? ""))
      .catch((e) => setText(isUnavailable(e) ? "_Plan preview isn't available in this backend._" : `_${e.message}_`));
  }, [sel]);

  if (state === "unavailable") return <Empty icon="plan" title="Plans aren't available">This backend doesn't support saved plans yet.</Empty>;
  if (!plans) return <div className="wp-empty">Loading…</div>;
  if (!plans.length)
    return (
      <Empty icon="plan" title="No saved plans">
        Switch to <b>Plan mode</b> (⇧⇥), ask for a plan, then use <b>Save plan</b> under the answer. Plans are stored in <code>.pi/plan/</code>.
      </Empty>
    );

  return (
    <div className="plans">
      <div className="plan-list">
        {plans.map((p) => (
          <button key={p.path} className={cx("plan-item", sel === p.path && "on")} onClick={() => setSel(p.path)} title={p.path}>
            <Icon name="plan" />
            <span className="txt">{p.title || p.path.split("/").pop()}</span>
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
          {text === null ? <div className="wp-empty">Loading…</div> : <div className="md plan-md" dangerouslySetInnerHTML={{ __html: markdown(text) }} />}
        </div>
      )}
    </div>
  );
}
