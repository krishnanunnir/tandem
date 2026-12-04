import { useMemo, useState } from "react";
import { Icon } from "../icons";
import { useProject } from "../store";
import type { ProjectView } from "../store";
import { Empty, CopyButton } from "../components/common";
import { StatusGlyph, StatusPill } from "../components/Status";
import type { StatusTone } from "../components/Status";
import { bashExit, bashOutput } from "../components/Tools";
import { cx, fmtDuration } from "../util";

interface Run {
  id: string;
  command: string;
  output: string;
  exit: number | null;
  ms?: number;
  state: string;
  user?: boolean;
}

/** Every bash run in the current transcript, newest last. */
export default function Terminal({ view }: { view: ProjectView }) {
  const full = useProject(view.id);
  const runs = useMemo(() => {
    const out: Run[] = [];
    for (const it of full.items) {
      if (it.kind === "tools") {
        for (const t of it.tools) {
          if (t.name !== "bash") continue;
          const exit = t.state === "ok" ? bashExit(t.text) ?? 0 : bashExit(t.text);
          out.push({ id: t.id, command: String(t.args?.command ?? ""), output: bashOutput(t.text ?? t.partial ?? ""), exit, ms: t.ms, state: t.state });
        }
      } else if (it.kind === "bash") {
        out.push({ id: it.id, command: it.command, output: it.output, exit: it.exitCode ?? null, ms: it.ms, state: it.running ? "running" : it.cancelled ? "fail" : "ok", user: true });
      }
    }
    return out;
  }, [full.items]);
  const [open, setOpen] = useState<Set<string>>(new Set());

  if (!runs.length) return <Empty icon="terminal" title="No commands yet">Shell commands the agent runs in this session show up here with their full output.</Empty>;

  return (
    <div className="term">
      {runs.map((r, i) => {
        const isOpen = open.has(r.id) || (i === runs.length - 1 && !open.has("!" + r.id));
        const toggle = () =>
          setOpen((s) => {
            const n = new Set(s);
            if (i === runs.length - 1) n.has("!" + r.id) ? n.delete("!" + r.id) : n.add("!" + r.id);
            else n.has(r.id) ? n.delete(r.id) : n.add(r.id);
            return n;
          });
        const failed = r.state === "fail" || r.state === "denied" || (r.exit != null && r.exit !== 0);
        const tone: StatusTone = r.state === "running" ? "running" : r.state === "waiting" ? "warn" : failed ? "err" : "ok";
        return (
          <div key={r.id} className={cx("term-run", isOpen && "open", failed && "failed")}>
            <button className="term-head" onClick={toggle} aria-expanded={isOpen}>
              <Icon name="chev" className="chev" />
              <StatusGlyph tone={tone} size="sm" pulse={tone === "warn"} />
              <span className="prompt">$</span>
              <span className="cmd">{r.command}</span>
              <span className="term-meta">
                {r.state === "running" ? (
                  <StatusPill tone="running">Running</StatusPill>
                ) : r.state === "waiting" ? (
                  <StatusPill tone="warn" icon="dot">Needs approval</StatusPill>
                ) : r.state === "denied" ? (
                  <StatusPill tone="err" icon="glyph">Denied</StatusPill>
                ) : r.exit != null ? (
                  <StatusPill tone={r.exit === 0 ? "ok" : "err"} quiet={r.exit === 0} icon={r.exit === 0 ? "none" : "glyph"} mono>
                    {r.exit === 0 ? "0" : `Exit ${r.exit}`}
                  </StatusPill>
                ) : null}
                {r.ms != null && <span>{fmtDuration(r.ms)}</span>}
                {r.user && <span>you</span>}
              </span>
            </button>
            {isOpen && (
              <div className="term-out">
                <CopyButton text={r.output} className="copy-btn term-copy" />
                <pre>{r.output || (r.state === "running" ? "…" : "(no output)")}</pre>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
