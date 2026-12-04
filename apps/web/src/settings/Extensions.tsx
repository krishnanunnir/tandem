import { useState } from "react";
import { Icon } from "../icons";
import { toast } from "../store";
import type { ProjectView } from "../store";
import { call } from "../transport";
import { Switch, askConfirm } from "../components/common";
import { StatusPill } from "../components/Status";
import type { StatusTone } from "../components/Status";
import { useCall } from "./useCall";

function mcpStatus(status: string, tools: number): { tone: StatusTone; label: string } {
  if (/^(connected|ok|ready)$/i.test(status)) return { tone: "ok", label: tools ? `${tools} tools` : "Connected" };
  if (/^(pending|connecting)$/i.test(status)) return { tone: "running", label: "Connecting" };
  if (/^(error|failed)$/i.test(status)) return { tone: "err", label: "Failed" };
  return { tone: "idle", label: status || "Idle" };
}

// ------------------------------------------------------------------ Skills

export function SkillsPane({ view }: { view: ProjectView }) {
  const skills = view.state?.skills;
  const trust = view.state?.trust;
  return (
    <>
      <h3>Skills</h3>
      <p className="muted" style={{ margin: "0 0 8px" }}>
        A skill is a folder with a <code>SKILL.md</code>. The agent loads one when a task fits its description; run one yourself by typing <code>/name</code> in the composer, with arguments after it. User skills live in <code>~/.claude/skills</code> (and pi's <code>~/.pi/agent/skills</code>); project skills in <code>.claude/skills</code> load only for trusted projects.
      </p>
      {trust?.needed && !trust.trusted && <p className="muted small">This project is not trusted, so its skills are not loaded.</p>}
      {skills?.length === 0 && <p className="muted">No skills found.</p>}
      {skills?.map((s) => (
        <div className="ext-row" key={s.path}>
          <div className="nm">
            <div>
              /{s.name} <span className="tag">{s.scope}</span>
              {s.userOnly && <span className="tag" title="disable-model-invocation: only you can run it">manual</span>}
            </div>
            <div className="small clamp2" title={s.description}>{s.description}</div>
            <div className="st mono">{s.path}</div>
          </div>
        </div>
      ))}
    </>
  );
}

// ------------------------------------------------------------------ MCP

interface McpServer {
  name: string;
  scope: "user" | "project";
  command?: string;
  args?: string[];
  url?: string;
  status: string;
  tools: number | string[];
  error?: string;
  enabled?: boolean;
  note?: string;
}

function splitArgs(s: string): string[] {
  const out: string[] = [];
  const rx = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = rx.exec(s))) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

export function McpPane({ view }: { view: ProjectView }) {
  const mcp = useCall<McpServer[]>("mcp.list", { projectId: view.id }, [view.id]);
  const [adding, setAdding] = useState(false);
  const [form, setForm] = useState({ name: "", scope: "user", kind: "stdio", command: "", args: "", env: "", url: "", headers: "" });
  const set = (k: string, v: string) => setForm((f) => ({ ...f, [k]: v }));
  const run = async (method: string, params: object, ok?: string) => {
    try {
      mcp.setData(await call<McpServer[]>(method, { projectId: view.id, ...params }));
      if (ok) toast(ok);
      return true;
    } catch (e: any) {
      toast(e.message);
      return false;
    }
  };
  const kv = (s: string) => Object.fromEntries(s.split("\n").map((l) => l.trim()).filter(Boolean).map((l) => { const i = l.search(/[=:]/); return i < 0 ? [l, ""] : [l.slice(0, i).trim(), l.slice(i + 1).trim()]; }));

  return (
    <>
      <h3>MCP servers</h3>
      <p className="muted" style={{ margin: "0 0 8px" }}>
        Model Context Protocol servers add tools to the agent. User servers apply to every project; project servers live in <code>.pi/mcp.json</code> and load only for trusted projects.
      </p>
      {mcp.loading && !mcp.data && <div className="muted">Loading…</div>}
      {mcp.error && <div className="err-text">{mcp.error}</div>}
      {mcp.data?.length === 0 && <p className="muted">No MCP servers configured.</p>}
      {mcp.data?.map((s) => {
        const tools = Array.isArray(s.tools) ? s.tools.length : s.tools;
        const placeholder = s.name.startsWith("(");
        const st = mcpStatus(s.status, tools);
        return (
          <div className="ext-row" key={s.scope + s.name}>
            <div className="nm">
              <div>
                {s.name} <span className="tag">{s.scope}</span>
              </div>
              <div className="st mono">{s.url || [s.command, ...(s.args ?? [])].filter(Boolean).join(" ") || s.note}</div>
              {s.error && <div className="err-text small">{s.error}</div>}
            </div>
            <StatusPill tone={st.tone} icon="dot" title={s.status}>
              {st.label}
            </StatusPill>
            {!placeholder && s.enabled !== undefined && <Switch on={s.enabled !== false} label={`Enable ${s.name}`} onClick={() => run("mcp.setEnabled", { name: s.name, scope: s.scope, enabled: s.enabled === false })} />}
            {!placeholder && (
              <button
                className="icon-btn"
                title="Remove"
                onClick={async () => {
                  const ok = await askConfirm({
                    title: `Remove ${s.name}?`,
                    body: "Removes this MCP server from your configuration.",
                    confirmLabel: "Remove",
                    tone: "danger",
                    icon: "trash",
                  });
                  if (ok) run("mcp.remove", { name: s.name, scope: s.scope }, "Removed");
                }}
              >
                <Icon name="trash" />
              </button>
            )}
          </div>
        );
      })}
      {!adding ? (
        <button className="btn-sm ghost add" onClick={() => setAdding(true)}>
          <Icon name="plus" /> Add server
        </button>
      ) : (
        <div className="card form-card">
          <div className="grid2">
            <label className="field">
              <span>Name</span>
              <input className="input" value={form.name} onChange={(e) => set("name", e.target.value)} placeholder="github" />
            </label>
            <label className="field">
              <span>Scope</span>
              <select className="input" value={form.scope} onChange={(e) => set("scope", e.target.value)}>
                <option value="user">User (all projects)</option>
                <option value="project">This project</option>
              </select>
            </label>
          </div>
          <div className="seg" style={{ margin: "4px 0 10px" }}>
            <button className={form.kind === "stdio" ? "on" : ""} onClick={() => set("kind", "stdio")}>Command (stdio)</button>
            <button className={form.kind === "url" ? "on" : ""} onClick={() => set("kind", "url")}>URL (HTTP)</button>
          </div>
          {form.kind === "stdio" ? (
            <>
              <label className="field">
                <span>Command</span>
                <input className="input mono" value={form.command} onChange={(e) => set("command", e.target.value)} placeholder="npx" />
              </label>
              <label className="field">
                <span>Arguments</span>
                <input className="input mono" value={form.args} onChange={(e) => set("args", e.target.value)} placeholder="-y @modelcontextprotocol/server-github" />
              </label>
              <label className="field">
                <span>Environment (KEY=value per line)</span>
                <textarea className="input mono" rows={2} value={form.env} onChange={(e) => set("env", e.target.value)} placeholder="GITHUB_TOKEN=…" />
              </label>
            </>
          ) : (
            <>
              <label className="field">
                <span>URL</span>
                <input className="input mono" value={form.url} onChange={(e) => set("url", e.target.value)} placeholder="https://mcp.example.com/mcp" />
              </label>
              <label className="field">
                <span>Headers (Name: value per line)</span>
                <textarea className="input mono" rows={2} value={form.headers} onChange={(e) => set("headers", e.target.value)} placeholder="Authorization: Bearer …" />
              </label>
            </>
          )}
          <div className="row-end">
            <button className="btn" onClick={() => setAdding(false)}>Cancel</button>
            <button
              className="btn primary"
              disabled={!form.name.trim() || (form.kind === "stdio" ? !form.command.trim() : !form.url.trim())}
              onClick={async () => {
                const params: any = { name: form.name.trim(), scope: form.scope };
                if (form.kind === "stdio") {
                  params.command = form.command.trim();
                  params.args = splitArgs(form.args);
                  if (form.env.trim()) params.env = kv(form.env);
                } else {
                  params.url = form.url.trim();
                  if (form.headers.trim()) params.headers = kv(form.headers);
                }
                if (await run("mcp.add", params, `Added ${params.name}`)) {
                  setAdding(false);
                  setForm({ name: "", scope: "user", kind: "stdio", command: "", args: "", env: "", url: "", headers: "" });
                }
              }}
            >
              Add server
            </button>
          </div>
        </div>
      )}
    </>
  );
}
