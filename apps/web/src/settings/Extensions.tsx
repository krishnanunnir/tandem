import { useMemo, useState } from "react";
import { Icon } from "../icons";
import { app, toast } from "../store";
import type { ProjectView } from "../store";
import type { PluginInfo } from "../types";
import { call } from "../transport";
import { cx, fmtAgo } from "../util";
import { Switch } from "../components/common";
import { useCall } from "./useCall";
import { Unavailable } from "./Settings";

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

  if (mcp.unavailable) return <><h3>MCP servers</h3><Unavailable what="MCP server management" /></>;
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
        return (
          <div className="ext-row" key={s.scope + s.name}>
            <span className={cx("ext-dot", `s-${s.status}`)} title={s.status} />
            <div className="nm">
              <div>
                {s.name} <span className="tag">{s.scope}</span>
              </div>
              <div className="st mono">{s.url || [s.command, ...(s.args ?? [])].filter(Boolean).join(" ") || s.note}</div>
              {s.error && <div className="err-text small">{s.error}</div>}
            </div>
            <span className="faint small">
              {s.status}
              {tools ? ` · ${tools} tools` : ""}
            </span>
            {!placeholder && s.enabled !== undefined && <Switch on={s.enabled !== false} label={`Enable ${s.name}`} onClick={() => run("mcp.setEnabled", { name: s.name, scope: s.scope, enabled: s.enabled === false })} />}
            {!placeholder && (
              <button className="icon-btn" title="Remove" onClick={() => confirm(`Remove the MCP server ${s.name}?`) && run("mcp.remove", { name: s.name, scope: s.scope }, "Removed")}>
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

// ------------------------------------------------------------------ Plugins

interface MarketItem {
  id: string;
  name: string;
  description?: string;
  source: string;
  installed?: boolean;
}

export function PluginsPane() {
  const plugins = useCall<PluginInfo[]>("plugins.list");
  const market = useCall<MarketItem[]>("plugins.marketplace");
  const [source, setSource] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const run = async (method: string, params: object, ok?: string) => {
    setBusy(method + JSON.stringify(params));
    try {
      plugins.setData(await call<PluginInfo[]>(method, params));
      market.reload();
      if (ok) toast(ok);
    } catch (e: any) {
      toast(e.message);
    }
    setBusy(null);
  };
  if (plugins.unavailable) return <><h3>Plugins</h3><Unavailable what="Plugin management" /></>;
  return (
    <>
      <h3>Installed</h3>
      {plugins.loading && !plugins.data && <div className="muted">Loading…</div>}
      {plugins.data?.length === 0 && <p className="muted">No plugins installed.</p>}
      {plugins.data?.map((p) => {
        const c = p.contributes ?? {};
        const bits = [c.commands?.length && `${c.commands.length} commands`, c.panels?.length && `${c.panels.length} panels`, c.themes?.length && `${c.themes.length} themes`, c.skills && "skills", c.extensions?.length && "extensions", c.mcpServers && Object.keys(c.mcpServers).length && "MCP"].filter(Boolean);
        return (
          <div className="ext-row" key={p.id}>
            <Icon name="puzzle" className="ext-ic" />
            <div className="nm">
              <div>
                {p.name} {p.version && <span className="faint small">v{p.version}</span>}
                {(p as any).runsCode && <span className="tag warn" title="Runs code on your machine">runs code</span>}
              </div>
              {p.description && <div className="st">{p.description}</div>}
              {bits.length > 0 && <div className="st faint">{bits.join(" · ")}</div>}
            </div>
            <Switch
              on={p.enabled}
              label={`Enable ${p.name}`}
              onClick={() => {
                if (!p.enabled && (p as any).runsCode && !confirm(`${p.name} runs code on your machine (extensions or MCP servers). Enable it?`)) return;
                run("plugins.setEnabled", { id: p.id, enabled: !p.enabled });
              }}
            />
            <button className="icon-btn" title="Uninstall" onClick={() => confirm(`Uninstall ${p.name}?`) && run("plugins.uninstall", { id: p.id }, "Uninstalled")}>
              <Icon name="trash" />
            </button>
          </div>
        );
      })}
      <h3>Marketplace</h3>
      {market.unavailable && <p className="muted">The marketplace isn't available in this backend.</p>}
      {market.data?.length === 0 && <p className="muted">No plugins listed.</p>}
      {market.data?.map((m) => (
        <div className="ext-row" key={m.id}>
          <Icon name="puzzle" className="ext-ic" />
          <div className="nm">
            <div>{m.name}</div>
            {m.description && <div className="st">{m.description}</div>}
          </div>
          {m.installed ? (
            <span className="tag ok">Installed</span>
          ) : (
            <button className="btn-sm" disabled={!!busy} onClick={() => run("plugins.install", { source: m.source }, `Installed ${m.name}`)}>
              Install
            </button>
          )}
        </div>
      ))}
      <h3>Install from a path or git URL</h3>
      <div className="url-row">
        <input className="input mono" value={source} onChange={(e) => setSource(e.target.value)} placeholder="/path/to/plugin, plugin.piplug or https://github.com/…" spellCheck={false} />
        <button className="btn" disabled={!source.trim() || !!busy} onClick={async () => (await run("plugins.install", { source: source.trim() }, "Installed"), setSource(""))}>
          Install
        </button>
      </div>
      <p className="muted small">Plugins can add slash commands, skills, prompt templates, themes, work-panel pages and MCP servers. Those that run code are installed disabled.</p>
    </>
  );
}

// ------------------------------------------------------------------ Import

interface ScanItem {
  source: "claude-code" | "codex" | "opencode" | string;
  path: string;
  cwd: string;
  title: string;
  modified: number;
  messages: number;
  imported?: boolean;
  matchesProject?: boolean;
}

const SOURCE_NAME: Record<string, string> = { "claude-code": "Claude Code", codex: "Codex", opencode: "OpenCode" };

export function ImportPane({ view }: { view: ProjectView }) {
  const scan = useCall<ScanItem[]>("import.scan", { projectId: view.id }, [view.id]);
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const cwd = view.state?.cwd;
  const groups = useMemo(() => {
    const items = (scan.data ?? []).map((i) => ({ ...i, matchesProject: i.matchesProject ?? i.cwd === cwd }));
    const by = new Map<string, ScanItem[]>();
    for (const i of items) by.set(i.source, [...(by.get(i.source) ?? []), i]);
    for (const [k, v] of by) by.set(k, v.sort((a, b) => Number(!!b.matchesProject) - Number(!!a.matchesProject) || b.modified - a.modified));
    return [...by.entries()];
  }, [scan.data, cwd]);
  const key = (i: ScanItem) => i.source + "\u0000" + i.path;
  const toggle = (i: ScanItem) => setSel((s) => { const n = new Set(s); n.has(key(i)) ? n.delete(key(i)) : n.add(key(i)); return n; });

  if (scan.unavailable) return <><h3>Import sessions</h3><Unavailable what="Session import" /></>;
  return (
    <>
      <h3>Import sessions</h3>
      <p className="muted" style={{ margin: "0 0 8px" }}>
        Bring conversations from Claude Code, Codex and OpenCode into pi sessions you can continue here. Sessions from this project are listed first.
      </p>
      {scan.loading && !scan.data && <div className="muted">Scanning…</div>}
      {scan.error && <div className="err-text">{scan.error}</div>}
      {scan.data?.length === 0 && <p className="muted">No sessions from other agents were found on this machine.</p>}
      {groups.map(([source, items]) => (
        <div key={source} className="imp-group">
          <div className="ch-gh">
            {SOURCE_NAME[source] ?? source} <span className="faint">{items.length}</span>
            <button className="link" onClick={() => setSel((s) => { const n = new Set(s); const all = items.filter((i) => !i.imported).every((i) => n.has(key(i))); items.filter((i) => !i.imported).forEach((i) => (all ? n.delete(key(i)) : n.add(key(i)))); return n; })}>
              Toggle all
            </button>
          </div>
          {items.map((i) => (
            <label key={key(i)} className={cx("imp-row", i.imported && "done")}>
              <input type="checkbox" checked={sel.has(key(i))} disabled={i.imported} onChange={() => toggle(i)} />
              <span className="nm">
                <span className="t">{i.title || "Untitled"}</span>
                <span className="st mono" title={i.cwd}>{i.cwd}</span>
              </span>
              <span className="faint small">
                {i.matchesProject && <span className="tag ok">this project</span>}
                {i.imported && <span className="tag">imported</span>} {i.messages} msgs · {fmtAgo(i.modified)}
              </span>
            </label>
          ))}
        </div>
      ))}
      {!!scan.data?.length && (
        <div className="row-end sticky-foot">
          <span className="faint small">{sel.size} selected</span>
          <button
            className="btn primary"
            disabled={!sel.size || busy}
            onClick={async () => {
              setBusy(true);
              try {
                const items = [...sel].map((k) => { const [source, path] = k.split("\u0000"); return { source, path }; });
                const r = await call<{ imported: { path: string; title: string; skipped?: boolean }[]; failed?: any[] }>("import.run", { items, projectId: view.id });
                const n = r?.imported?.filter((x) => !x.skipped).length ?? 0;
                toast(`Imported ${n} session${n === 1 ? "" : "s"}${r?.failed?.length ? ` · ${r.failed.length} failed` : ""}`);
                setSel(new Set());
                scan.reload();
                app.active?.bumpSessions();
              } catch (e: any) {
                toast(e.message);
              }
              setBusy(false);
            }}
          >
            Import selected
          </button>
        </div>
      )}
    </>
  );
}
