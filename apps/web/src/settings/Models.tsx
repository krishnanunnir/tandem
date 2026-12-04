import { useEffect, useMemo, useRef, useState } from "react";
import { Icon } from "../icons";
import { loadModels, refreshState, setModelsCache } from "../actions";
import { app, toast } from "../store";
import type { ModelsList, ProviderInfo } from "../types";
import { call, desktop } from "../transport";
import { copyText, cx } from "../util";
import { askConfirm } from "../components/common";

type Flow = { flowId: string; provider: string; url?: string; message?: string; prompt?: { message?: string; type?: string }; done?: boolean; error?: string };

function applyOAuth(flow: Flow, e: any, onDone: () => void): Flow {
  const next: Flow = { ...flow };
  if (e.kind === "url") next.url = e.url;
  if (e.kind === "prompt") next.prompt = { message: e.message, type: e.promptType };
  if (e.kind === "progress") next.message = e.message;
  if (e.kind === "done") {
    next.done = true;
    next.prompt = undefined;
    next.message = undefined;
    onDone();
    refreshState();
  }
  if (e.kind === "error") next.error = e.message || "Sign-in failed";
  return next;
}

function OAuthFlow({ flow, onClose }: { flow: Flow; onClose: () => void }) {
  const [value, setValue] = useState("");
  return (
    <div className="oauth-box">
      {flow.url && (
        <div className="oauth-url">
          <div className="muted">Open this page to sign in:</div>
          <div className="url-row">
            <code>{flow.url}</code>
            <button className="btn-sm" onClick={() => (desktop?.openExternal ? desktop.openExternal(flow.url!) : window.open(flow.url, "_blank", "noopener"))}>
              <Icon name="external" /> Open
            </button>
            <button className="btn-sm" onClick={() => (copyText(flow.url!), toast("Link copied"))}>
              <Icon name="copy" /> Copy
            </button>
          </div>
        </div>
      )}
      {flow.message && <div className="muted">{flow.message}</div>}
      {flow.prompt && !flow.done && (
        <form
          className="url-row"
          onSubmit={async (e) => {
            e.preventDefault();
            await call("providers.oauthRespond", { flowId: flow.flowId, value }).catch((err) => toast(err.message));
            setValue("");
          }}
        >
          <input className="input" autoFocus value={value} onChange={(e) => setValue(e.target.value)} placeholder={flow.prompt.message || "Paste the code"} type={flow.prompt.type === "secret" ? "password" : "text"} />
          <button className="btn primary">Continue</button>
        </form>
      )}
      {flow.error && <div className="err-text">{flow.error}</div>}
      {flow.done && <div className="ok-text"><Icon name="check" /> Signed in</div>}
      <div className="row-end">
        <button
          className="btn-sm"
          onClick={() => {
            if (!flow.done && !flow.error) call("providers.oauthCancel", { flowId: flow.flowId }).catch(() => {});
            onClose();
          }}
        >
          {flow.done || flow.error ? "Close" : "Cancel"}
        </button>
      </div>
    </div>
  );
}

function ProviderRow({ p, count, onData, flow, setFlow, focus }: { p: ProviderInfo; count: number; onData: (d: ModelsList) => void; flow?: Flow; setFlow: (f: Flow | null) => void; focus: boolean }) {
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const oauth = p.authTypes?.includes("oauth");
  const done = (d: ModelsList | null) => {
    if (d) {
      setModelsCache(d);
      onData(d);
      refreshState();
    }
  };
  const save = async () => {
    if (!key.trim()) return;
    setBusy(true);
    try {
      done(await call<ModelsList>("providers.setKey", { provider: p.id, key: key.trim() }));
      setKey("");
      toast("Key saved");
    } catch (e: any) {
      toast(e.message);
    }
    setBusy(false);
  };
  return (
    <div className="prov-wrap">
      <div className="prov">
        <div className="nm">
          <div>
            {p.name}
            {p.custom && <span className="tag">custom</span>}
          </div>
          <div className={cx("st", p.configured && "ok")}>
            {p.configured && <span className="st-dot t-ok" />}
            <span>{p.stored ? (p.oauth ? "Signed in" : "Key saved") : p.configured ? "Detected from environment" : "Not configured"} · {count} model{count === 1 ? "" : "s"}</span>
          </div>
        </div>
        {oauth && !p.stored && (
          <button
            className="btn"
            onClick={async () => {
              try {
                const r = await call<{ flowId: string }>("providers.oauthStart", { provider: p.id });
                setFlow({ flowId: r.flowId, provider: p.id, message: "Starting sign-in…" });
              } catch (e: any) {
                toast(e.message);
              }
            }}
          >
            Sign in
          </button>
        )}
        {p.stored ? (
          <button
            className="btn"
            onClick={async () => {
              const ok = await askConfirm({
                title: p.oauth ? `Sign out of ${p.name}?` : `Remove ${p.name} key?`,
                body: `Removes the saved credential for ${p.name} from ~/.pi/agent/auth.json.`,
                confirmLabel: p.oauth ? "Sign out" : "Remove",
                tone: "danger",
                icon: "key",
              });
              if (!ok) return;
              try {
                done(await call<ModelsList>("providers.removeKey", { provider: p.id }));
                toast("Removed");
              } catch (e: any) {
                toast(e.message);
              }
            }}
          >
            {p.oauth ? "Sign out" : "Remove"}
          </button>
        ) : (
          <>
            <input type="password" autoFocus={focus} placeholder={p.configured ? "Override with a key" : "Paste API key"} autoComplete="off" spellCheck={false} value={key} onChange={(e) => setKey(e.target.value)} onKeyDown={(e) => e.key === "Enter" && save()} aria-label={`${p.name} API key`} />
            <button className="btn" disabled={busy || !key.trim()} onClick={save}>
              Save
            </button>
          </>
        )}
        {p.custom && (
          <button
            className="icon-btn"
            title="Remove custom provider"
            onClick={async () => {
              const ok = await askConfirm({
                title: `Remove ${p.name}?`,
                body: "Removes this custom provider configuration from Tandem.",
                confirmLabel: "Remove",
                tone: "danger",
                icon: "trash",
              });
              if (!ok) return;
              try {
                done(await call<ModelsList>("providers.removeCustom", { id: p.id }));
              } catch (e: any) {
                toast(e.message);
              }
            }}
          >
            <Icon name="trash" />
          </button>
        )}
      </div>
      {flow && <OAuthFlow flow={flow} onClose={() => setFlow(null)} />}
    </div>
  );
}

const PRESETS = [
  { name: "Ollama", baseUrl: "http://localhost:11434/v1", api: "openai-completions" },
  { name: "LM Studio", baseUrl: "http://localhost:1234/v1", api: "openai-completions" },
];

function CustomProvider({ onData }: { onData: (d: ModelsList) => void }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [api, setApi] = useState("openai-completions");
  const [apiKey, setApiKey] = useState("");
  const [models, setModels] = useState<{ id: string; on: boolean }[]>([]);
  const [manual, setManual] = useState("");
  const [busy, setBusy] = useState(false);
  if (!open)
    return (
      <button className="btn-sm ghost add" onClick={() => setOpen(true)}>
        <Icon name="plus" /> Add custom provider
      </button>
    );
  const discover = async () => {
    if (!baseUrl.trim()) return;
    setBusy(true);
    try {
      const r = await call<{ models: { id: string }[] }>("providers.discover", { baseUrl: baseUrl.trim(), apiKey: apiKey.trim() || undefined });
      const found = (r?.models ?? []).map((m) => ({ id: m.id, on: true }));
      setModels(found);
      toast(found.length ? `Found ${found.length} models` : "No models found");
    } catch (e: any) {
      toast(e.message);
    }
    setBusy(false);
  };
  const save = async () => {
    const list = models.filter((m) => m.on).map((m) => ({ id: m.id }));
    if (!name.trim() || !baseUrl.trim() || !list.length) return;
    setBusy(true);
    try {
      const id = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "custom";
      const d = await call<ModelsList>("providers.addCustom", { id, name: name.trim(), baseUrl: baseUrl.trim(), api, apiKey: apiKey.trim() || undefined, models: list });
      setModelsCache(d);
      onData(d);
      refreshState();
      toast(`Added ${name.trim()}`);
      setOpen(false);
      setName("");
      setBaseUrl("");
      setApiKey("");
      setModels([]);
    } catch (e: any) {
      toast(e.message);
    }
    setBusy(false);
  };
  return (
    <div className="card form-card">
      <div className="card-h">
        Add a custom provider
        <span className="presets">
          {PRESETS.map((p) => (
            <button key={p.name} className="btn-sm" onClick={() => (setName(p.name), setBaseUrl(p.baseUrl), setApi(p.api))}>
              {p.name}
            </button>
          ))}
        </span>
      </div>
      <div className="grid2">
        <label className="field">
          <span>Name</span>
          <input className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="My provider" />
        </label>
        <label className="field">
          <span>API type</span>
          <select className="input" value={api} onChange={(e) => setApi(e.target.value)}>
            <option value="openai-completions">openai-completions</option>
            <option value="openai-responses">openai-responses</option>
            <option value="anthropic-messages">anthropic-messages</option>
          </select>
        </label>
      </div>
      <label className="field">
        <span>Base URL</span>
        <input className="input mono" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder="https://api.example.com/v1" spellCheck={false} />
      </label>
      <label className="field">
        <span>API key (optional)</span>
        <input className="input mono" type="password" value={apiKey} onChange={(e) => setApiKey(e.target.value)} placeholder="sk-…" autoComplete="off" />
      </label>
      <div className="field">
        <span>
          Models{" "}
          <button className="btn-sm" disabled={busy || !baseUrl.trim()} onClick={discover}>
            <Icon name="search" /> Discover models
          </button>
        </span>
        {models.length > 0 && (
          <div className="check-list">
            {models.map((m, i) => (
              <label key={m.id} className="check">
                <input type="checkbox" checked={m.on} onChange={() => setModels(models.map((x, k) => (k === i ? { ...x, on: !x.on } : x)))} />
                <span className="mono">{m.id}</span>
              </label>
            ))}
          </div>
        )}
        <div className="url-row">
          <input
            className="input mono"
            value={manual}
            onChange={(e) => setManual(e.target.value)}
            placeholder="Add a model id manually"
            onKeyDown={(e) => {
              if (e.key === "Enter" && manual.trim()) {
                e.preventDefault();
                setModels([...models, { id: manual.trim(), on: true }]);
                setManual("");
              }
            }}
          />
          <button className="btn-sm" disabled={!manual.trim()} onClick={() => (setModels([...models, { id: manual.trim(), on: true }]), setManual(""))}>
            Add
          </button>
        </div>
      </div>
      <div className="row-end">
        <button className="btn" onClick={() => setOpen(false)}>
          Cancel
        </button>
        <button className="btn primary" disabled={busy || !name.trim() || !baseUrl.trim() || !models.some((m) => m.on)} onClick={save}>
          Add provider
        </button>
      </div>
    </div>
  );
}

/** Per-model settings, stored as pi modelOverrides (shared with the pi CLI). */
function ModelSettings({ data }: { data: ModelsList }) {
  const available = useMemo(() => data.models.filter((m) => m.available), [data]);
  const [key, setKey] = useState("");
  const [vals, setVals] = useState<{ temperature: string; maxTokens: string; contextWindow: string }>({ temperature: "", maxTokens: "", contextWindow: "" });
  const [busy, setBusy] = useState(false);
  const sel = available.find((m) => `${m.provider}/${m.id}` === key);
  useEffect(() => {
    if (!sel) return;
    call<any>("models.getOverride", { provider: sel.provider, id: sel.id })
      .then((o) => setVals({ temperature: o?.samplingParams?.temperature?.toString() ?? "", maxTokens: o?.maxTokens?.toString() ?? "", contextWindow: o?.contextWindow?.toString() ?? "" }))
      .catch(() => setVals({ temperature: "", maxTokens: "", contextWindow: "" }));
  }, [key]);
  if (!available.length) return <p className="muted">Configure a provider to tune its models.</p>;
  const save = async () => {
    if (!sel) return;
    setBusy(true);
    try {
      await call("models.setOverride", { provider: sel.provider, id: sel.id, temperature: vals.temperature, maxTokens: vals.maxTokens, contextWindow: vals.contextWindow });
      toast("Model settings saved");
      refreshState();
    } catch (e: any) {
      toast(e.message);
    } finally {
      setBusy(false);
    }
  };
  const field = (k: keyof typeof vals, label: string, placeholder: string) => (
    <label className="kv" style={{ gap: 12 }}>
      <span>{label}</span>
      <input className="mono" style={{ width: 140, border: "0.5px solid var(--border-strong)", borderRadius: 8, padding: "5px 9px", background: "transparent" }} inputMode="decimal" placeholder={placeholder} value={vals[k]} onChange={(e) => setVals({ ...vals, [k]: e.target.value })} />
    </label>
  );
  return (
    <div>
      <select value={key} onChange={(e) => setKey(e.target.value)} style={{ width: "100%", padding: "7px 9px", borderRadius: 9, border: "0.5px solid var(--border-strong)", background: "transparent", marginBottom: 6 }}>
        <option value="">Choose a model…</option>
        {available.map((m) => (
          <option key={`${m.provider}/${m.id}`} value={`${m.provider}/${m.id}`}>
            {m.provider} · {m.name}
          </option>
        ))}
      </select>
      {sel && (
        <>
          {field("temperature", "Temperature (0–2, OpenAI-compatible APIs)", "default")}
          {field("maxTokens", "Max output tokens", "default")}
          {field("contextWindow", "Context window", sel.contextWindow ? String(sel.contextWindow) : "default")}
          <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 10 }}>
            <button className="btn primary" disabled={busy} onClick={save}>Save</button>
          </div>
        </>
      )}
    </div>
  );
}

export function ModelsPane({ focus }: { focus?: string }) {
  const [data, setData] = useState<ModelsList | null>(null);
  const [f, setF] = useState(focus ?? "");
  const [flows, setFlows] = useState<Record<string, Flow>>({});

  useEffect(() => {
    loadModels(true).then(setData);
  }, []);
  const early = useRef(new Map<string, any[]>());
  useEffect(
    () =>
      app.on("oauth", (e) => {
        setFlows((all) => {
          const entry = Object.values(all).find((x) => x.flowId === e.flowId);
          if (!entry) {
            // Events can beat the oauthStart response; replay them once the flow is known.
            early.current.set(e.flowId, [...(early.current.get(e.flowId) ?? []), e]);
            return all;
          }
          return { ...all, [entry.provider]: applyOAuth(entry, e, () => loadModels(true).then((d) => d && setData(d))) };
        });
      }),
    [],
  );
  const setFlowFor = (id: string, fl: Flow | null) =>
    setFlows((all) => {
      const n = { ...all };
      if (fl) {
        let cur = fl;
        for (const e of early.current.get(fl.flowId) ?? []) cur = applyOAuth(cur, e, () => loadModels(true).then((d) => d && setData(d)));
        early.current.delete(fl.flowId);
        n[id] = cur;
      } else delete n[id];
      return n;
    });

  const counts = useMemo(() => {
    const c: Record<string, number> = {};
    for (const m of data?.models ?? []) c[m.provider] = (c[m.provider] || 0) + 1;
    return c;
  }, [data]);
  const provs = useMemo(
    () =>
      (data?.providers ?? [])
        .filter((p) => counts[p.id] || p.custom || p.stored)
        .sort((a, b) => Number(b.stored) - Number(a.stored) || Number(b.configured) - Number(a.configured) || a.name.localeCompare(b.name)),
    [data, counts],
  );
  const q = f.trim().toLowerCase();

  if (!data) return <div className="muted" style={{ padding: "20px 0" }}>Loading…</div>;
  return (
    <>
      <h3>Providers</h3>
      <p className="set-note">
        Stored in <code>~/.pi/agent/auth.json</code> (mode <code>0600</code>), shared with the <code>pi</code> CLI. Environment variables like <code>ANTHROPIC_API_KEY</code> also work.
      </p>
      <div className="sb-search" style={{ margin: "4px 0 8px" }}>
        <Icon name="search" />
        <input placeholder="Filter providers" value={f} onChange={(e) => setF(e.target.value)} />
      </div>
      {provs
        .filter((p) => !q || (p.name + p.id).toLowerCase().includes(q))
        .map((p) => (
          <ProviderRow key={p.id} p={p} count={counts[p.id] || 0} onData={setData} flow={flows[p.id]} focus={!!focus && p.id === focus} setFlow={(fl) => setFlowFor(p.id, fl)} />
        ))}
      <h3>Custom & local models</h3>
      <p className="muted" style={{ margin: "0 0 10px" }}>Any OpenAI- or Anthropic-compatible endpoint, including Ollama and LM Studio on this machine.</p>
      <CustomProvider onData={setData} />
      <h3>Model settings</h3>
      <p className="muted" style={{ margin: "0 0 10px" }}>Saved as pi model overrides, so the pi CLI uses them too. Leave a field empty for the default.</p>
      <ModelSettings data={data} />
    </>
  );
}
