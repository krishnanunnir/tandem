import { useEffect, useState } from "react";
import { Icon } from "../icons";
import { act, applyState } from "../actions";
import { app, toast } from "../store";
import type { ProjectView } from "../store";
import type { PluginInfo, Project, State } from "../types";
import { VERSION, call, tryCall } from "../transport";
import { applyPluginTheme, setTheme, useTheme } from "../theme";
import type { ThemePref } from "../theme";
import { MOD, cx, fmtTokens, storage } from "../util";
import { Switch } from "../components/common";
import { COMMANDS } from "../components/Composer";
import { useCall } from "./useCall";

export function ProjectPane({ view }: { view: ProjectView }) {
  const st = view.state;
  const wts = useCall<{ path: string; branch: string; current?: boolean }[]>("git.worktrees", { projectId: view.id }, [view.id]);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  if (!st) return null;
  return (
    <>
      <h3>Workspace</h3>
      <div className="kv"><span>Folder</span><span className="v">{st.cwd}</span></div>
      {st.branch && <div className="kv"><span>Branch</span><span className="v">{st.branch}</span></div>}
      <div className="kv"><span>Session file</span><span className="v">{st.sessionFile || "(in memory)"}</span></div>
      <div className="kv"><span>Active tools</span><span className="v">{(st.tools || []).join(", ")}</span></div>
      <h3>Project resources</h3>
      <div className="toggle-row">
        <div className="grow">
          Trust this project
          <span className="muted">Loads <code>.pi/</code> extensions, skills, prompt templates, MCP servers and settings. Extensions run code on your machine.</span>
        </div>
        <Switch
          on={!!st.trust?.trusted}
          label="Trust this project"
          onClick={async () => {
            const next = !st.trust?.trusted;
            if (next && !confirm("Trust this project? Its .pi extensions can run code on your machine.")) return;
            const d = await act<State>("trust.set", { trusted: next }, next ? "Project trusted" : "Project untrusted");
            if (d) applyState(d);
          }}
        />
      </div>
      <h3>Worktrees</h3>
      {wts.unavailable ? (
        <p className="muted">Worktrees aren't available in this backend.</p>
      ) : wts.error ? (
        <p className="muted">{/not a git/i.test(wts.error) ? "This folder isn't a git repository." : wts.error}</p>
      ) : (
        <>
          {wts.data?.map((w) => (
            <div className="ext-row" key={w.path}>
              <Icon name="branch" className="ext-ic" />
              <div className="nm">
                <div className="mono">{w.branch || "(detached)"}{w.current && <span className="tag ok">current</span>}</div>
                <div className="st mono">{w.path}</div>
              </div>
              {!w.current && (
                <button
                  className="btn-sm"
                  onClick={async () => {
                    try {
                      const rec = await call<Project>("projects.open", { path: w.path });
                      await app.refreshProjects();
                      app.activate(rec.id);
                    } catch (e: any) {
                      toast(e.message);
                    }
                  }}
                >
                  Open
                </button>
              )}
            </div>
          ))}
          <div className="url-row" style={{ marginTop: 8 }}>
            <input className="input mono" value={name} placeholder="new-branch-name" onChange={(e) => setName(e.target.value.replace(/\s+/g, "-"))} />
            <button
              className="btn"
              disabled={!name.trim() || busy}
              onClick={async () => {
                setBusy(true);
                try {
                  const rec = await call<Project>("git.worktree.create", { projectId: view.id, name: name.trim() });
                  toast(`Worktree ${name.trim()} created`);
                  setName("");
                  wts.reload();
                  await app.refreshProjects();
                  if (rec?.id && confirm("Switch to the new worktree now?")) app.activate(rec.id);
                } catch (e: any) {
                  toast(e.message);
                }
                setBusy(false);
              }}
            >
              <Icon name="plus" /> New worktree
            </button>
          </div>
          <p className="muted small">Each worktree is a separate checkout on its own branch, opened as its own project, so agents can work in parallel without stepping on each other.</p>
        </>
      )}
      <h3>Context</h3>
      <div className="kv"><span>Usage</span><span className="v">{st.context ? `${fmtTokens(st.context.tokens || 0)} / ${fmtTokens(st.context.contextWindow || 0)}` : "—"}</span></div>
      <div className="kv"><span>Automatic compaction</span><span className="v">{st.autoCompaction ? "on" : "off"}</span></div>
      <div className="kv"><span>Harness version</span><span className="v">{VERSION}</span></div>
    </>
  );
}

const THEMES: [ThemePref, string, string][] = [
  ["light", "Light", "sun"],
  ["dark", "Dark", "moon"],
  ["system", "System", "monitor"],
];

/** Desktop auto-update: channel (stable / beta) and a manual check. Hidden in the browser. */
function UpdatesSection() {
  const desktop = (window as any).harness?.desktop;
  const [channel, setChannel] = useState<string>("latest");
  const [status, setStatus] = useState<string>("");
  useEffect(() => {
    desktop?.getUpdateChannel?.().then((c: string) => setChannel(c || "latest"));
    return app.on("update", (e: any) =>
      setStatus(e.state === "ready" ? `Version ${e.version} is ready: restart to install` : e.state === "available" ? `Downloading ${e.version ?? "update"}…` : e.state === "downloading" ? `Downloading… ${e.percent ?? 0}%` : e.state === "none" ? "You're up to date" : e.state === "error" ? `Update check failed: ${e.message}` : e.state === "checking" ? "Checking…" : ""),
    );
  }, []);
  if (!desktop?.getUpdateChannel) return null;
  return (
    <>
      <h3>Updates</h3>
      <div className="seg" role="radiogroup" aria-label="Update channel" style={{ maxWidth: 320 }}>
        {[["latest", "Stable"], ["beta", "Beta"]].map(([k, label]) => (
          <button key={k} className={cx(channel === k && "on")} role="radio" aria-checked={channel === k} onClick={async () => setChannel(await desktop.setUpdateChannel(k))}>
            {label}
          </button>
        ))}
      </div>
      <p className="muted" style={{ margin: "8px 0" }}>
        {channel === "beta" ? "Beta receives pre-release builds before they reach Stable." : "Stable receives published releases only."}
      </p>
      <div style={{ display: "flex", gap: 10, alignItems: "center" }}>
        <button className="btn" onClick={() => (setStatus("Checking…"), desktop.checkUpdate())}>Check for updates</button>
        <span className="muted">{status}</span>
      </div>
    </>
  );
}

export function AppearancePane() {
  const { pref } = useTheme();
  const [plugins, setPlugins] = useState<PluginInfo[]>([]);
  const [active, setActive] = useState<string | null>(() => storage.get<{ id: string } | null>("pluginTheme", null)?.id ?? null);
  useEffect(() => {
    tryCall<PluginInfo[]>("plugins.list", {}, []).then((l) => setPlugins(Array.isArray(l) ? l : []));
  }, []);
  const themes = plugins.filter((p) => p.enabled).flatMap((p) => (p.contributes?.themes ?? []).map((t) => ({ ...t, plugin: p })));
  return (
    <>
      <h3>Theme</h3>
      <div className="theme-cards">
        {THEMES.map(([k, label, icon]) => (
          <button key={k} className={cx("theme-card", pref === k && "on")} onClick={() => setTheme(k)}>
            <span className={cx("swatch", `sw-${k}`)}>
              <span />
              <span />
            </span>
            <span className="lbl">
              <Icon name={icon} /> {label}
            </span>
          </button>
        ))}
      </div>
      <h3>Plugin themes</h3>
      {!themes.length ? (
        <p className="muted">Enable a plugin that contributes a theme (Settings → Plugins) to see it here.</p>
      ) : (
        <>
          <button className={cx("mode-card", !active && "on")} onClick={() => (applyPluginTheme(null), setActive(null))}>
            <Icon name="palette" />
            <span><div className="t">Harness default</div><div className="d">The built-in warm palette.</div></span>
          </button>
          {themes.map((t) => {
            const id = `${t.plugin.id}:${t.id}`;
            return (
              <button
                key={id}
                className={cx("mode-card", active === id && "on")}
                onClick={async () => {
                  try {
                    const css = /[{}]/.test(t.css ?? "") ? t.css! : (await call<{ content: string }>("plugins.asset", { id: t.plugin.id, kind: "theme", name: t.id })).content;
                    applyPluginTheme(id, css);
                    setActive(id);
                    if ((t as any).dark !== undefined) setTheme((t as any).dark ? "dark" : "light");
                  } catch (e: any) {
                    toast(e.message);
                  }
                }}
              >
                <Icon name="palette" />
                <span><div className="t">{t.name}</div><div className="d">from {t.plugin.name}</div></span>
              </button>
            );
          })}
        </>
      )}
      <UpdatesSection />
    </>
  );
}

export function ShortcutsPane() {
  const rows: [string, string[]][] = [
    ["Send", ["Enter"]], ["New line", ["Shift", "Enter"]], ["Queue while working", ["Enter"]], ["Steer the current turn", [MOD, "Enter"]],
    ["Interrupt", ["Esc"]], ["Cycle permission mode", ["Shift", "Tab"]], ["Command palette", [MOD, "K"]], ["Model & thinking", [MOD, "M"]],
    ["New session", [MOD, "Shift", "O"]], ["Toggle sidebar", [MOD, "B"]], ["Toggle work panel", [MOD, "J"]], ["Settings", [MOD, ","]], ["Focus the message box", ["/"]],
    ["Approve / always / deny", ["1", "2", "3"]], ["Mention a file", ["@"]], ["Commands", ["/"]],
  ];
  return (
    <>
      <h3>Keyboard</h3>
      {rows.map(([l, ks]) => (
        <div className="kv" key={l}>
          <span>{l}</span>
          <span className="v">{ks.map((k) => <span key={k} className="kbd">{k}</span>)}</span>
        </div>
      ))}
      <h3>Commands</h3>
      {COMMANDS.map((c) => (
        <div className="kv" key={c.cmd}>
          <span><code>{c.cmd}</code></span>
          <span className="v" style={{ fontFamily: "var(--font)" }}>{c.desc}</span>
        </div>
      ))}
      <p className="muted" style={{ marginTop: 12 }}>
        Other <code>/name</code> commands are passed to pi, so your pi prompt templates, skills and plugin commands work here too.
      </p>
    </>
  );
}
