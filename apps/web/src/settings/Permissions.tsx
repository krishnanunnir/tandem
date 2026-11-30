import { useMemo } from "react";
import { Icon } from "../icons";
import { MODE_INFO, MODE_ORDER, act, applyState, setMode } from "../actions";
import type { ProjectView } from "../store";
import { toast } from "../store";
import type { State } from "../types";
import { call } from "../transport";
import { cx } from "../util";
import { confirmBypass } from "../components/Pickers";
import { useCall } from "./useCall";
import { Unavailable } from "./Settings";

const ACTIONS = ["default", "allow", "ask", "deny"] as const;
const BUILTIN = ["read", "grep", "find", "ls", "edit", "write", "bash"];

export function PermissionsPane({ view }: { view: ProjectView }) {
  const st = view.state;
  const rules = st?.rules ?? { session: [], project: [] };
  const all: [string, string][] = [...rules.project.map((k) => [k, "project"] as [string, string]), ...rules.session.filter((k) => !rules.project.includes(k)).map((k) => [k, "session"] as [string, string])];
  const policy = useCall<{ tools: Record<string, string> }>("policy.get");
  const tools = useMemo(() => [...new Set([...BUILTIN, ...(st?.tools ?? []), ...Object.keys(policy.data?.tools ?? {})])], [st?.tools, policy.data]);

  return (
    <>
      <h3>Mode</h3>
      {MODE_ORDER.map((m) => (
        <button
          key={m}
          className={cx("mode-card", st?.mode === m && "on")}
          onClick={() => {
            if (m === "bypass" && !confirmBypass()) return;
            setMode(m, false);
          }}
        >
          <Icon name={MODE_INFO[m].icon} />
          <span>
            <div className="t">{MODE_INFO[m].label}</div>
            <div className="d">{MODE_INFO[m].desc}</div>
          </span>
        </button>
      ))}
      <h3>Always-allowed</h3>
      <p className="muted" style={{ margin: "0 0 8px" }}>
        Read-only commands inside the project, such as <code>ls</code>, <code>cat</code>, <code>grep</code>, <code>wc</code> and <code>git status</code> / <code>diff</code> / <code>log</code>, run without asking. Anything that writes, redirects to a file or reaches outside the project still asks.
      </p>
      {all.length ? (
        all.map(([k, s]) => (
          <div className="rule" key={k}>
            <span className="grow">{k}</span>
            <span className="scope">{s}</span>
            <button
              className="icon-btn"
              title="Remove"
              onClick={async () => {
                const d = await act<State>("rules.remove", { key: k });
                if (d) applyState(d);
              }}
            >
              <Icon name="trash" />
            </button>
          </div>
        ))
      ) : (
        <p className="muted">No saved rules. Choose “don't ask again” on a permission prompt to add one.</p>
      )}
      <h3>Per-tool policy</h3>
      {policy.unavailable ? (
        <Unavailable what="Per-tool policy" />
      ) : (
        <>
          <p className="muted" style={{ margin: "0 0 8px" }}>
            Override what happens for a tool regardless of mode. <b>Default</b> follows the permission mode above.
          </p>
          <div className="policy-table">
            {tools.map((t) => {
              const cur = policy.data?.tools?.[t] ?? "default";
              return (
                <div className="policy-row" key={t}>
                  <span className="mono">{t}</span>
                  <div className="seg small">
                    {ACTIONS.map((a) => (
                      <button
                        key={a}
                        className={cx(cur === a && "on", `p-${a}`)}
                        onClick={async () => {
                          try {
                            policy.setData(await call("policy.set", { tool: t, action: a === "default" ? null : a }));
                          } catch (e: any) {
                            toast(e.message);
                          }
                        }}
                      >
                        {a}
                      </button>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        </>
      )}
      <h3>Always protected</h3>
      <p className="muted">
        Except in bypass mode, Tandem always asks before touching files outside <code>{st?.cwd ?? "the project"}</code> (including through symlinks) and before writing <code>.git</code>, <code>.env*</code>, SSH keys and credential files — even if a tool is set to <b>allow</b>. Risky shell commands (force deletes, <code>sudo</code>, piping downloads into a shell, force pushes) can never be always-allowed, and compound commands never match a saved rule.
      </p>
    </>
  );
}
