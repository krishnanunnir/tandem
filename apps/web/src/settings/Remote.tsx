import { useEffect, useMemo, useState } from "react";
import { Icon } from "../icons";
import { app, toast } from "../store";
import { call } from "../transport";
import { copyText, fmtAgo } from "../util";
import { Switch } from "../components/common";
import { useCall } from "./useCall";
import { Unavailable } from "./Settings";
import { qrSvg } from "../qr";

/** `<lan url>?pair=<code>`: scanning it on a phone opens the LAN UI and pairs in one step. */
function pairUrl(base: string, code: string): string {
  try {
    const u = new URL(base);
    u.searchParams.set("pair", code);
    return u.toString();
  } catch {
    return `${base}${base.includes("?") ? "&" : "?"}pair=${encodeURIComponent(code)}`;
  }
}

function PairQr({ url }: { url: string }) {
  const svg = useMemo(
    () => qrSvg(url, { ecc: "M", margin: 4, dark: "#141413", light: "#fff" }).replace("<svg ", '<svg width="100%" height="100%" '),
    [url],
  );
  return (
    <div
      role="img"
      aria-label={`QR code for ${url}`}
      title={url}
      style={{ width: 168, height: 168, flex: "none", background: "#fff", borderRadius: 12, overflow: "hidden", lineHeight: 0 }}
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  );
}

interface LanStatus {
  enabled: boolean;
  port?: number;
  urls: string[];
  code: string;
  expiresAt: number;
  devices: { id: string; name: string; created?: number; lastSeen?: number; approvals?: boolean }[];
}

/** Optional loopback MCP server so other agents (Claude Code, Cursor, pi…) can drive Tandem. */
function McpControlSection() {
  const ctl = useCall<{ enabled: boolean; url: string; configFile: string }>("mcpControl.status");
  const [busy, setBusy] = useState(false);
  if (ctl.unavailable) return null;
  const s = ctl.data;
  const toggle = async () => {
    setBusy(true);
    try {
      ctl.setData(await call(s?.enabled ? "mcpControl.disable" : "mcpControl.enable"));
    } catch (e: any) {
      toast(e.message);
    }
    setBusy(false);
  };
  return (
    <>
      <h3>Agent control (MCP)</h3>
      <div className="toggle-row">
        <div className="grow">
          Let other agents drive Tandem
          <span className="muted">Runs an MCP server on this machine only (127.0.0.1) with tools to list projects, send prompts and read transcripts. Approvals still appear here.</span>
        </div>
        <Switch on={!!s?.enabled} disabled={busy || !s} label="Enable MCP control server" onClick={toggle} />
      </div>
      {s?.enabled && (
        <div className="kv">
          <span>Client config (with token)</span>
          <span className="v">
            {s.configFile}{" "}
            <button className="btn-sm" onClick={() => copyText(s.configFile)}>Copy path</button>
          </span>
        </div>
      )}
    </>
  );
}

export function RemotePane() {
  const lan = useCall<LanStatus>("lan.status");
  const [, tick] = useState(0);
  const [busy, setBusy] = useState(false);
  useEffect(() => app.on("lan", (e) => e.status && lan.setData(e.status)), []);
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, []);
  const run = async (method: string, params: object = {}) => {
    setBusy(true);
    try {
      lan.setData(await call<LanStatus>(method, params));
    } catch (e: any) {
      toast(e.message);
    }
    setBusy(false);
  };
  if (lan.unavailable) return <><h3>Remote access</h3><Unavailable what="Remote access" /></>;
  const s = lan.data;
  const left = s ? Math.max(0, Math.round((s.expiresAt - Date.now()) / 1000)) : 0;
  return (
    <>
      <h3>Remote access</h3>
      <div className="toggle-row">
        <div className="grow">
          Use Tandem from another device
          <span className="muted">Serve this UI on your local network so a phone, tablet or another computer can pair and work with your projects.</span>
        </div>
        <Switch on={!!s?.enabled} disabled={busy || !s} label="Enable remote access" onClick={() => run(s?.enabled ? "lan.disable" : "lan.enable")} />
      </div>
      <div className="banner warn-inline">
        <Icon name="alert" />
        <span className="grow">Local network only. Anyone on this network who gets a pairing code can control the agent on this machine, so only enable it on networks you trust.</span>
      </div>
      {s?.enabled && (
        <>
          <h3>Addresses</h3>
          {s.urls.length ? (
            s.urls.map((u) => (
              <div className="kv" key={u}>
                <span className="mono">{u}</span>
                <button className="btn-sm" onClick={() => (copyText(u), toast("Copied"))}>
                  <Icon name="copy" /> Copy
                </button>
              </div>
            ))
          ) : (
            <p className="muted">No network addresses found.</p>
          )}
          <h3>Pairing code</h3>
          <div className="pair-code-box">
            {s.code && left > 0 ? (
              <>
                {s.urls[0] && (
                  <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 6 }}>
                    <PairQr url={pairUrl(s.urls[0], s.code)} />
                    <div className="muted small" style={{ flex: "none" }}>Scan with a phone camera to pair</div>
                  </div>
                )}
                <div className="pair-code" aria-label={`Pairing code ${s.code}`}>
                  {s.code.slice(0, 3)}
                  <span className="gap" />
                  {s.code.slice(3)}
                </div>
                <div className="muted">
                  Expires in {Math.floor(left / 60)}:{String(left % 60).padStart(2, "0")}
                </div>
              </>
            ) : (
              <div className="muted">The code expired.</div>
            )}
            <button className="btn-sm" disabled={busy} onClick={() => run("lan.newCode")}>
              <Icon name="refresh" /> New code
            </button>
          </div>
        </>
      )}
      <McpControlSection />
      <h3>Paired devices</h3>
      <p className="muted small" style={{ margin: "0 0 6px" }}>
        Paired devices can browse projects and sessions, chat, attach files, queue and stop turns, and switch models. Settings, keys, plugins, modes, permission rules and plan or goal approvals stay on this computer.
      </p>
      {!s?.devices?.length ? (
        <p className="muted">No devices paired.</p>
      ) : (
        s.devices.map((d) => (
          <div className="ext-row" key={d.id}>
            <Icon name="monitor" className="ext-ic" />
            <div className="nm">
              <div>{d.name || "Device"}</div>
              <div className="st">
                {d.lastSeen ? `Last seen ${fmtAgo(d.lastSeen)}` : d.created ? `Paired ${fmtAgo(d.created)}` : ""}
              </div>
            </div>
            <label className="dev-perm" title="Allow once or deny Bash, Write and Edit requests from this device">
              <span>Can approve tool calls</span>
              <Switch on={!!d.approvals} label={`Let ${d.name || "this device"} approve tool calls`} onClick={() => run("lan.setDeviceApprovals", { id: d.id, enabled: !d.approvals })} />
            </label>
            <button className="btn-sm" onClick={() => confirm(`Revoke ${d.name || "this device"}? It will need to pair again.`) && run("lan.revoke", { id: d.id })}>
              Revoke
            </button>
          </div>
        ))
      )}
    </>
  );
}
