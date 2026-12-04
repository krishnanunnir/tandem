import { useMemo } from "react";
import { Icon } from "../icons";
import { act, openSession, ui } from "../actions";
import type { ProjectView } from "../store";
import type { AgentRecord } from "../types";
import { Empty } from "../components/common";
import { StatusGlyph, StatusPill } from "../components/Status";
import type { StatusTone } from "../components/Status";
import { cx, fmtAgo } from "../util";

const RUNNING = /run|start|work/i;
const QUEUED = /pend|queue/i;
const DONE = /done|complete|success|finished|ok/i;
const FAILED = /fail|error/i;
const STOPPED = /abort|cancel|stop/i;

function agentStatus(status: string): { tone: StatusTone; label: string | null } {
  if (RUNNING.test(status)) return { tone: "running", label: "Active" };
  if (QUEUED.test(status)) return { tone: "idle", label: "Queued" };
  if (DONE.test(status)) return { tone: "ok", label: null };
  if (FAILED.test(status)) return { tone: "err", label: "Failed" };
  if (STOPPED.test(status)) return { tone: "paused", label: "Stopped" };
  return { tone: "idle", label: status || null };
}

// The colors agent files may set (Claude Code's set).
const AGENT_COLOR: Record<string, string> = { red: "#d14343", blue: "#2f6fdb", green: "#2e9b55", yellow: "#c69a00", purple: "#8a4fd8", orange: "#e07a1f", pink: "#d6458f", cyan: "#1a9bb0" };

function AgentRow({ a }: { a: AgentRecord }) {
  const detail = a.summary || a.text;
  const { tone, label } = agentStatus(a.status);
  return (
    <button className={cx("ag-row", !a.sessionFile && "static", tone === "err" && "failed")} onClick={() => a.sessionFile && openSession(a.sessionFile)} title={a.sessionFile ? "Open this agent's session" : undefined} disabled={!a.sessionFile}>
      <StatusGlyph tone={tone} title={a.status} />
      <span className="ag-main">
        <span className="ag-title" style={a.color ? { color: AGENT_COLOR[a.color] } : undefined}>{a.title}</span>
        {detail && <span className="ag-detail">{detail.length > 220 ? detail.slice(0, 220) + "…" : detail}</span>}
      </span>
      <span className="ag-meta">
        {label && <StatusPill tone={tone}>{label}</StatusPill>}
        {a.tools != null && <span>{a.tools} tools</span>}
        <span>{fmtAgo(a.updated)}</span>
        {a.sessionFile && <Icon name="external" className="ag-open" />}
      </span>
    </button>
  );
}

export default function Agents({ view }: { view: ProjectView }) {
  const { subagents, runs } = useMemo(() => {
    const subagents = view.agents.filter((a) => a.kind === "subagent");
    const runs = new Map<string, AgentRecord[]>();
    for (const a of view.agents.filter((a) => a.kind === "worker")) {
      const k = a.runId ?? "run";
      runs.set(k, [...(runs.get(k) ?? []), a]);
    }
    return { subagents, runs: [...runs.entries()] };
  }, [view.agents]);

  if (!view.agents.length)
    return (
      <Empty icon="users" title="No agents yet">
        Subagents the model starts and workers from <b>/orchestrate</b> appear here. They work for this session and report back once. Child sessions are different: they are full sessions in the sidebar that you can open and talk to.
        <div style={{ marginTop: 12 }}>
          <button className="btn-sm" onClick={() => ui({ t: "orchestrate" })}>
            <Icon name="orchestrate" /> Orchestrate…
          </button>
        </div>
      </Empty>
    );

  return (
    <div className="agents">
      {runs.map(([runId, workers]) => {
        const running = workers.filter((w) => RUNNING.test(w.status)).length;
        const done = workers.filter((w) => DONE.test(w.status)).length;
        const failed = workers.filter((w) => FAILED.test(w.status)).length;
        const total = Math.max(1, workers.length);
        return (
          <div key={runId} className="ag-group">
            <div className="ch-gh">
              Orchestrator run{" "}
              <span className="faint">
                {done}/{workers.length} done
                {running > 0 ? ` · ${running} running` : ""}
                {failed > 0 ? ` · ${failed} failed` : ""}
              </span>
              {running > 0 && (
                <button className="link" onClick={() => act("orchestrate.stop", { runId }, "Stopping workers")}>
                  Stop
                </button>
              )}
            </div>
            <div className="ag-progress">
              {done > 0 && <span className="seg-ok" style={{ flex: done }} />}
              {running > 0 && <span className="seg-run" style={{ flex: running }} />}
              {failed > 0 && <span className="seg-err" style={{ flex: failed }} />}
              {total - done - running - failed > 0 && <span className="seg-rem" style={{ flex: total - done - running - failed }} />}
            </div>
            {workers.map((w) => (
              <AgentRow key={w.key} a={w} />
            ))}
          </div>
        );
      })}
      {subagents.length > 0 && (
        <div className="ag-group">
          <div className="ch-gh">
            Subagents <span className="faint">{subagents.length}</span>
          </div>
          {subagents.map((a) => (
            <AgentRow key={a.key} a={a} />
          ))}
        </div>
      )}
    </div>
  );
}
