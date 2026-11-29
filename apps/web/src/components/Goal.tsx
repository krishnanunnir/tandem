import { useState } from "react";
import { Icon } from "../icons";
import { act, applyState, ui } from "../actions";
import type { GoalState, State } from "../types";
import { cx } from "../util";
import { Modal } from "./common";

const ACTIVE = new Set(["running", "active", "working", "pending", "checking"]);

export function GoalCard({ goal }: { goal: GoalState }) {
  const [open, setOpen] = useState(true);
  const met = goal.criteria.filter((c) => c.met).length;
  const active = ACTIVE.has(goal.status);
  return (
    <div className={cx("goal-card", `g-${goal.status}`)}>
      <div className="goal-head">
        <span className="ic">
          <Icon name="target" />
        </span>
        <button className="goal-obj" onClick={() => setOpen((o) => !o)} title={goal.objective}>
          <span className="lbl">Goal</span>
          <span className="txt">{goal.objective}</span>
        </button>
        <span className="goal-meta">
          {goal.criteria.length > 0 && (
            <span>
              {met}/{goal.criteria.length} met
            </span>
          )}
          {goal.round != null && (
            <span>
              round {goal.round}
              {goal.maxRounds ? `/${goal.maxRounds}` : ""}
            </span>
          )}
          <span className={cx("status-pill", `s-${goal.status}`)}>{goal.status}</span>
        </span>
        {active ? (
          <button
            className="btn-sm"
            onClick={async () => {
              const st = await act<State>("goal.stop", {}, "Goal stopped");
              if (st) applyState(st);
            }}
          >
            Stop
          </button>
        ) : (
          <button className="icon-btn sm" title="Edit goal" onClick={() => ui({ t: "goal" })}>
            <Icon name="edit" />
          </button>
        )}
      </div>
      {open && goal.criteria.length > 0 && (
        <ul className="goal-crit">
          {goal.criteria.map((c, i) => (
            <li key={i} className={c.met ? "met" : ""}>
              <span className="box">{c.met && <Icon name="check" />}</span>
              {c.text}
            </li>
          ))}
        </ul>
      )}
      {open && goal.note && <div className="goal-note">{goal.note}</div>}
    </div>
  );
}

export function GoalModal({ initial, onClose }: { initial?: GoalState | null; onClose: () => void }) {
  const [objective, setObjective] = useState(initial?.objective ?? "");
  const [criteria, setCriteria] = useState<string[]>(initial?.criteria?.length ? initial.criteria.map((c) => c.text) : ["", ""]);
  const [maxRounds, setMaxRounds] = useState(initial?.maxRounds ?? 8);
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    const crit = criteria.map((c) => c.trim()).filter(Boolean);
    if (!objective.trim()) return;
    setBusy(true);
    const st = await act<State>("goal.set", { objective: objective.trim(), criteria: crit, maxRounds }, "Goal started");
    setBusy(false);
    if (st) {
      applyState(st);
      onClose();
    }
  };
  return (
    <Modal onClose={onClose} label="Set a goal" className="form-modal">
      <h2>Work toward a goal</h2>
      <div className="sub">Harness keeps working in rounds, checking each acceptance criterion, until they're all met or it runs out of rounds.</div>
      <label className="field">
        <span>Objective</span>
        <textarea className="input" rows={3} autoFocus value={objective} onChange={(e) => setObjective(e.target.value)} placeholder="e.g. Add a dark mode toggle to the settings page" />
      </label>
      <div className="field">
        <span>Acceptance criteria</span>
        {criteria.map((c, i) => (
          <div className="row-input" key={i}>
            <span className="num">{i + 1}</span>
            <input
              className="input"
              value={c}
              placeholder={i === 0 ? "e.g. The toggle persists across reloads" : "Another criterion"}
              onChange={(e) => setCriteria(criteria.map((x, k) => (k === i ? e.target.value : x)))}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  setCriteria([...criteria.slice(0, i + 1), "", ...criteria.slice(i + 1)]);
                }
              }}
            />
            <button className="icon-btn sm" title="Remove" onClick={() => setCriteria(criteria.filter((_, k) => k !== i))} disabled={criteria.length <= 1}>
              <Icon name="x" />
            </button>
          </div>
        ))}
        <button className="btn-sm ghost add" onClick={() => setCriteria([...criteria, ""])}>
          <Icon name="plus" /> Add criterion
        </button>
      </div>
      <label className="field inline">
        <span>Max rounds</span>
        <input className="input small" type="number" min={1} max={50} value={maxRounds} onChange={(e) => setMaxRounds(Math.max(1, Math.min(50, +e.target.value || 1)))} />
      </label>
      <div className="close-row">
        <button className="btn" onClick={onClose}>
          Cancel
        </button>
        <button className="btn primary" disabled={!objective.trim() || busy} onClick={submit}>
          Start goal
        </button>
      </div>
    </Modal>
  );
}

export function OrchestrateModal({ onClose }: { onClose: () => void }) {
  const [objective, setObjective] = useState("");
  const [workers, setWorkers] = useState([
    { title: "", task: "" },
    { title: "", task: "" },
  ]);
  const [busy, setBusy] = useState(false);
  const valid = objective.trim() && workers.some((w) => w.task.trim());
  const submit = async () => {
    setBusy(true);
    const list = workers.filter((w) => w.task.trim()).map((w, i) => ({ title: w.title.trim() || `Worker ${i + 1}`, task: w.task.trim() }));
    const r = await act<{ runId: string }>("orchestrate.start", { objective: objective.trim(), workers: list }, `Started ${list.length} workers`);
    setBusy(false);
    if (r) {
      onClose();
      ui({ t: "workpanel", tab: "agents" });
    }
  };
  return (
    <Modal onClose={onClose} label="Orchestrate" className="form-modal wide-form">
      <h2>Orchestrate workers</h2>
      <div className="sub">Describe the overall objective, then split it into tasks. Each worker runs in its own child session, in parallel; progress shows in the Agents tab.</div>
      <label className="field">
        <span>Objective</span>
        <textarea className="input" rows={2} autoFocus value={objective} onChange={(e) => setObjective(e.target.value)} placeholder="e.g. Migrate the API layer to the new client" />
      </label>
      <div className="field">
        <span>Workers</span>
        {workers.map((w, i) => (
          <div className="worker-row" key={i}>
            <span className="num">{i + 1}</span>
            <div className="worker-fields">
              <input className="input" value={w.title} placeholder="Title" onChange={(e) => setWorkers(workers.map((x, k) => (k === i ? { ...x, title: e.target.value } : x)))} />
              <textarea className="input" rows={2} value={w.task} placeholder="What should this worker do?" onChange={(e) => setWorkers(workers.map((x, k) => (k === i ? { ...x, task: e.target.value } : x)))} />
            </div>
            <button className="icon-btn sm" title="Remove worker" disabled={workers.length <= 1} onClick={() => setWorkers(workers.filter((_, k) => k !== i))}>
              <Icon name="x" />
            </button>
          </div>
        ))}
        <button className="btn-sm ghost add" disabled={workers.length >= 12} onClick={() => setWorkers([...workers, { title: "", task: "" }])}>
          <Icon name="plus" /> Add worker
        </button>
      </div>
      <div className="close-row">
        <button className="btn" onClick={onClose}>
          Cancel
        </button>
        <button className="btn primary" disabled={!valid || busy} onClick={submit}>
          Start {workers.filter((w) => w.task.trim()).length || ""} workers
        </button>
      </div>
    </Modal>
  );
}
