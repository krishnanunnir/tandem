import { useState } from "react";
import { Icon } from "../icons";
import { act, ui } from "../actions";
import { Modal } from "./common";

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
