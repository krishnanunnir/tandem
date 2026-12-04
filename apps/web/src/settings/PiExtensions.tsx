import { useState } from "react";
import { Icon } from "../icons";
import { toast } from "../store";
import type { ProjectView } from "../store";
import { call } from "../transport";
import { Switch, askConfirm } from "../components/common";
import { useCall } from "./useCall";

interface ExtensionItem {
  path: string;
  shortPath: string;
  name: string;
  scope: "user" | "project";
  origin: "package" | "top-level";
  source?: string;
  enabled: boolean;
  active: boolean;
  tools: string[];
  commands: { name: string; description: string }[];
  shortcuts: string[];
  events: string[];
}

interface PackageItem {
  source: string;
  scope: "user" | "project";
  filtered: boolean;
  installedPath?: string;
  shortInstalledPath?: string;
}

interface ExtensionErr {
  path: string;
  event?: string;
  error: string;
  ts?: number;
  kind: "load" | "runtime" | "diagnostic";
}

interface ExtensionsData {
  extensions: ExtensionItem[];
  packages: PackageItem[];
  errors: ExtensionErr[];
  trusted: boolean;
}

export function PiExtensionsPane({ view }: { view: ProjectView }) {
  const res = useCall<ExtensionsData>("extensions.list", { projectId: view.id }, [view.id]);
  const [busy, setBusy] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [source, setSource] = useState("");
  const [scope, setScope] = useState<"user" | "project">("user");

  const run = async (key: string, method: string, params: object, okMsg?: string) => {
    setBusy(key);
    try {
      const next = await call<ExtensionsData>(method, { projectId: view.id, ...params });
      res.setData(next);
      if (okMsg) toast(okMsg);
      return true;
    } catch (e: any) {
      toast(e?.message ?? String(e));
      return false;
    } finally {
      setBusy(null);
    }
  };

  const data = res.data;
  const exts = data?.extensions ?? [];
  const pkgs = data?.packages ?? [];
  const errs = data?.errors ?? [];

  return (
    <div className="pi-ext-pane">
      <div className="pi-ext-hd">
        <div>
          <h3 style={{ margin: 0 }}>Extensions</h3>
          <p className="muted" style={{ margin: "4px 0 0" }}>
            Pi extensions add tools, <code>/commands</code>, hooks, and interactive UI. User extensions live in <code>~/.pi/agent/extensions</code> or packages; project extensions live in <code>.pi/extensions</code> for trusted projects.
          </p>
        </div>
        <div className="pi-ext-actions">
          <button
            className="btn"
            disabled={!!busy}
            onClick={() => run("reload", "extensions.reload", {}, "Extensions reloaded")}
            title="Reload extensions and commands"
          >
            <Icon name="refresh" />
            <span>{busy === "reload" ? "Reloading…" : "Reload"}</span>
          </button>
        </div>
      </div>

      {res.loading && !data && <div className="muted">Loading extensions…</div>}
      {res.error && <div className="err-text">{res.error}</div>}

      {errs.length > 0 && (
        <div className="pi-ext-errs" role="alert">
          <div className="pi-ext-errs-h">
            <Icon name="alert" />
            <span>{errs.length} extension issue{errs.length === 1 ? "" : "s"}</span>
          </div>
          {errs.map((e, i) => (
            <div className="pi-ext-err-row" key={i}>
              <span className="mono">{e.path}{e.event ? ` (${e.event})` : ""}</span>
              <span>{e.error}</span>
            </div>
          ))}
        </div>
      )}

      <div className="pi-ext-sec">
        <div className="pi-ext-sec-h">
          <span>Loaded extensions</span>
          <span className="muted">{exts.filter((e) => e.enabled).length} of {exts.length} active</span>
        </div>
        {data && exts.length === 0 && (
          <p className="muted">No extensions found. Add a file to <code>~/.pi/agent/extensions</code> or install a pi package below.</p>
        )}
        {exts.map((ext) => {
          const caps: { label: string; title: string }[] = [];
          if (ext.tools.length) caps.push({ label: `${ext.tools.length} tool${ext.tools.length === 1 ? "" : "s"}`, title: ext.tools.join(", ") });
          if (ext.commands.length) caps.push({ label: `${ext.commands.length} cmd${ext.commands.length === 1 ? "" : "s"}`, title: ext.commands.map((c) => "/" + c.name).join(", ") });
          if (ext.events.length) caps.push({ label: `${ext.events.length} hook${ext.events.length === 1 ? "" : "s"}`, title: ext.events.join(", ") });
          return (
            <div className="ext-row" key={ext.path}>
              <div className="nm">
                <div className="pi-ext-name-row">
                  <span>{ext.name}</span>
                  <span className="tag">{ext.scope}</span>
                  {ext.origin === "package" && <span className="tag">pkg</span>}
                </div>
                <div className="st mono">{ext.shortPath}</div>
                {caps.length > 0 && (
                  <div className="pi-ext-caps">
                    {caps.map((c) => (
                      <span className="pi-ext-cap" key={c.label} title={c.title}>{c.label}</span>
                    ))}
                  </div>
                )}
              </div>
              <Switch
                on={ext.enabled}
                disabled={!!busy}
                label={`Toggle ${ext.name}`}
                onClick={() => {
                  const next = !ext.enabled;
                  void run(`toggle:${ext.path}`, "extensions.toggle", { path: ext.path, enabled: next }, next ? `Enabled ${ext.name}` : `Disabled ${ext.name}`);
                }}
              />
            </div>
          );
        })}
      </div>

      <div className="pi-ext-sec">
        <div className="pi-ext-sec-h">
          <span>Packages</span>
          <div className="pi-ext-actions">
            {pkgs.length > 0 && (
              <button
                className="btn-sm ghost"
                disabled={!!busy}
                onClick={() => run("update-all", "packages.update", {}, "Packages updated")}
              >
                {busy === "update-all" ? "Updating…" : "Update all"}
              </button>
            )}
            <button className="btn-sm" disabled={!!busy} onClick={() => setAdding((v) => !v)}>
              <Icon name="plus" />
              <span>{adding ? "Close" : "Install package"}</span>
            </button>
          </div>
        </div>

        {adding && (
          <form
            className="pi-pkg-form"
            onSubmit={async (e) => {
              e.preventDefault();
              if (!source.trim()) return;
              const ok = await run("install", "packages.install", { source: source.trim(), scope }, `Installed ${source.trim()}`);
              if (ok) {
                setSource("");
                setAdding(false);
              }
            }}
          >
            <input
              value={source}
              onChange={(e) => setSource(e.target.value)}
              placeholder="npm:@scope/pkg, git:github.com/user/repo, or /local/path"
              spellCheck={false}
              autoFocus
            />
            <div className="pi-pkg-form-bar">
              <div className="pi-pkg-scope">
                <button type="button" className={`btn-sm ${scope === "user" ? "" : "ghost"}`} onClick={() => setScope("user")}>
                  User
                </button>
                <button
                  type="button"
                  className={`btn-sm ${scope === "project" ? "" : "ghost"}`}
                  disabled={!data?.trusted}
                  title={data?.trusted ? "Install into this project's .pi/settings.json" : "Trust this project to install project packages"}
                  onClick={() => setScope("project")}
                >
                  Project
                </button>
              </div>
              <button type="submit" className="btn primary" disabled={!!busy || !source.trim()}>
                {busy === "install" ? "Installing…" : "Install"}
              </button>
            </div>
          </form>
        )}

        {data && pkgs.length === 0 && !adding && (
          <p className="muted">No pi packages configured in <code>settings.json</code>.</p>
        )}
        {pkgs.map((pkg) => (
          <div className="ext-row" key={`${pkg.scope}:${pkg.source}`}>
            <div className="nm">
              <div className="pi-ext-name-row">
                <span className="mono">{pkg.source}</span>
                <span className="tag">{pkg.scope}</span>
                {pkg.filtered && <span className="tag">filtered</span>}
              </div>
              {pkg.shortInstalledPath && <div className="st mono">{pkg.shortInstalledPath}</div>}
            </div>
            <div className="pi-ext-actions">
              <button
                className="icon-btn"
                disabled={!!busy}
                title={`Update ${pkg.source}`}
                aria-label={`Update ${pkg.source}`}
                onClick={() => run(`upd:${pkg.source}`, "packages.update", { source: pkg.source }, `Updated ${pkg.source}`)}
              >
                <Icon name="refresh" />
              </button>
              <button
                className="icon-btn"
                disabled={!!busy}
                title={`Remove ${pkg.source}`}
                aria-label={`Remove ${pkg.source}`}
                onClick={async () => {
                  if (!(await askConfirm({ title: `Remove package ${pkg.source}?`, body: "It will be removed from pi's settings.json and reloaded.", confirmLabel: "Remove", tone: "danger" }))) return;
                  await run(`rm:${pkg.source}`, "packages.remove", { source: pkg.source, scope: pkg.scope }, `Removed ${pkg.source}`);
                }}
              >
                <Icon name="trash" />
              </button>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
