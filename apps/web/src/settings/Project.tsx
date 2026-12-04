import { useEffect, useState } from "react";
import { Icon } from "../icons";
import { act, applyState } from "../actions";
import { app, toast } from "../store";
import type { ProjectView } from "../store";
import type { Project, State } from "../types";
import { VERSION, call } from "../transport";
import { ACCENTS, setAccent, setTheme, useTheme } from "../theme";
import type { ThemePref } from "../theme";
import { MOD, cx, fmtTokens } from "../util";
import { Switch, askConfirm } from "../components/common";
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
            if (next) {
              const ok = await askConfirm({
                title: "Trust this project?",
                body: "Loads .pi extensions, skills, prompt templates, and MCP servers from this folder. Extensions can run code on your machine.",
                confirmLabel: "Trust project",
                tone: "warn",
                icon: "shield",
              });
              if (!ok) return;
            }
            const d = await act<State>("trust.set", { trusted: next }, next ? "Project trusted" : "Project untrusted");
            if (d) applyState(d);
          }}
        />
      </div>
      <h3>Worktrees</h3>
      {wts.error ? (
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
                  if (rec?.id) {
                    const ok = await askConfirm({
                      title: "Switch to new worktree?",
                      body: `Open ${rec.name} now in Tandem?`,
                      confirmLabel: "Switch now",
                      tone: "default",
                      icon: "branch",
                    });
                    if (ok) app.activate(rec.id);
                  }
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
      <div className="kv"><span>Tandem version</span><span className="v">{VERSION}</span></div>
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
        <button
          className="btn"
          onClick={async () => {
            setStatus("Checking…");
            const started = await desktop.checkUpdate?.().catch(() => false);
            if (!started) setStatus("Updates are available in packaged builds only");
          }}
        >
          Check for updates
        </button>
        <span className="muted">{status}</span>
      </div>
    </>
  );
}

export function AppearancePane() {
  const { pref, accent } = useTheme();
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
      <h3>Accent</h3>
      <div className="theme-cards">
        {ACCENTS.map(([k, label, hex]) => (
          <button key={k} className={cx("theme-card", accent === k && "on")} aria-pressed={accent === k} onClick={() => setAccent(k)}>
            <span className="swatch sw-accent" style={{ background: hex }} />
            <span className="lbl">{label}</span>
          </button>
        ))}
      </div>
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
