/**
 * Providers beyond API keys: custom OpenAI/Anthropic-compatible endpoints
 * (Ollama, LM Studio, gateways) persisted in pi's models.json so the pi CLI
 * sees them too, model discovery, and interactive OAuth / subscription sign-in
 * streamed to the UI as `oauth` events.
 */

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ApiError, registerMethod } from "../api.ts";
import { writeFileAtomic } from "../fsutil.ts";
import type { App } from "../app.ts";

const APIS = new Set(["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"]);

function modelsFile(app: App) {
  return path.join(app.agentDir, "models.json");
}

function readModelsJson(app: App): any {
  try {
    return JSON.parse(fs.readFileSync(modelsFile(app), "utf8")) ?? {};
  } catch {
    return {};
  }
}

function writeModelsJson(app: App, data: any) {
  const file = modelsFile(app);
  writeFileAtomic(file, JSON.stringify(data, null, 2) + "\n");
}

function httpUrl(v: unknown): string {
  if (typeof v !== "string") throw new ApiError("bad_request", "baseUrl required");
  let u: URL;
  try {
    u = new URL(v.trim());
  } catch {
    throw new ApiError("bad_request", "baseUrl is not a valid URL");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new ApiError("bad_request", "baseUrl must be http(s)");
  return u.toString().replace(/\/+$/, "");
}

/** Ask an OpenAI-compatible (or Ollama) server which models it serves. */
export async function discoverModels(baseUrl: string): Promise<{ id: string }[]> {
  const attempts = [`${baseUrl}/models`, `${baseUrl.replace(/\/v1$/, "")}/api/tags`];
  let lastErr = "";
  for (const url of attempts) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(5000), headers: { accept: "application/json" } });
      if (!r.ok) {
        lastErr = `${url}: HTTP ${r.status}`;
        continue;
      }
      const j: any = await r.json();
      const list = Array.isArray(j?.data) ? j.data.map((m: any) => m.id) : Array.isArray(j?.models) ? j.models.map((m: any) => m.name ?? m.model) : [];
      const ids = list.filter((x: unknown) => typeof x === "string" && x).slice(0, 500);
      if (ids.length) return ids.map((id: string) => ({ id }));
    } catch (err: any) {
      lastErr = `${url}: ${err?.message ?? err}`;
    }
  }
  throw new ApiError("discover_failed", `No models found (${lastErr || "empty list"})`);
}

const flows = new Map<string, { ac: AbortController; pending?: { resolve: (v: string) => void; reject: (e: Error) => void } }>();

export function registerProviders() {
  registerMethod("providers.discover", async (p) => ({ models: await discoverModels(httpUrl(p.baseUrl)) }));

  registerMethod("providers.addCustom", async (p, app) => {
    const id = typeof p.id === "string" ? p.id.trim().toLowerCase() : "";
    if (!/^[a-z0-9][a-z0-9-]{1,40}$/.test(id)) throw new ApiError("bad_request", "id: 2-41 lowercase letters, digits or '-'");
    if (app.modelRuntime.getProvider(id) && !app.customProviders()[id]) throw new ApiError("exists", `${id} is a built-in provider`);
    const api = String(p.api ?? "openai-completions");
    if (!APIS.has(api)) throw new ApiError("bad_request", `api must be one of ${[...APIS].join(", ")}`);
    const baseUrl = httpUrl(p.baseUrl);
    const models = (Array.isArray(p.models) ? p.models : [])
      .slice(0, 200)
      .map((m: any) => ({
        id: String(m?.id ?? "").trim(),
        ...(m?.name ? { name: String(m.name).slice(0, 120) } : {}),
        ...(Number(m?.contextWindow) > 0 ? { contextWindow: Math.round(Number(m.contextWindow)) } : {}),
        ...(m?.reasoning ? { reasoning: true } : {}),
        // pi needs these on every model; local servers are free.
        input: m?.images ? ["text", "image"] : ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        maxTokens: Number(m?.maxTokens) > 0 ? Math.round(Number(m.maxTokens)) : 8192,
      }))
      .filter((m: any) => m.id);
    if (!models.length) throw new ApiError("bad_request", "add at least one model");
    const name = String(p.name ?? id).trim().slice(0, 80) || id;
    // Local servers usually ignore the key, but pi needs one to treat the provider as configured.
    const apiKey = typeof p.apiKey === "string" && p.apiKey.trim() ? p.apiKey.trim() : "local";
    const config = { name, baseUrl, api, apiKey, models };

    try {
      app.modelRuntime.unregisterProvider(id);
    } catch {
      /* not registered yet */
    }
    try {
      app.modelRuntime.registerProvider(id, config as any);
    } catch (err: any) {
      throw new ApiError("bad_request", String(err?.message ?? err));
    }
    const data = readModelsJson(app);
    data.providers = { ...(data.providers ?? {}), [id]: config };
    writeModelsJson(app, data);
    app.store.setSetting("customProviders", { ...app.customProviders(), [id]: { name, baseUrl, api } });
    await app.refreshStates();
    return app.listModels();
  });

  registerMethod("providers.removeCustom", async (p, app) => {
    const id = String(p.id ?? "");
    if (!app.customProviders()[id]) throw new ApiError("not_found", "not a custom provider");
    const data = readModelsJson(app);
    if (data.providers) delete data.providers[id];
    writeModelsJson(app, data);
    const rest = { ...app.customProviders() };
    delete rest[id];
    app.store.setSetting("customProviders", rest);
    try {
      app.modelRuntime.unregisterProvider(id);
    } catch {
      /* ignore */
    }
    await app.refreshStates();
    return app.listModels();
  });

  /** Per-model settings (temperature, output limit, context window) as pi modelOverrides. */
  registerMethod("models.getOverride", (p, app) => {
    const data = readModelsJson(app);
    return data.providers?.[String(p.provider)]?.modelOverrides?.[String(p.id)] ?? {};
  });
  registerMethod("models.setOverride", async (p, app) => {
    const provider = String(p.provider ?? "");
    const id = String(p.id ?? "");
    if (!app.modelRuntime.getModel(provider, id)) throw new ApiError("not_found", `unknown model ${provider}/${id}`);
    const o: Record<string, unknown> = {};
    const num = (v: unknown, lo: number, hi: number) => (v === null || v === undefined || v === "" ? undefined : Math.min(Math.max(Number(v), lo), hi));
    const maxTokens = num(p.maxTokens, 1, 2_000_000);
    const contextWindow = num(p.contextWindow, 1024, 10_000_000);
    const temperature = num(p.temperature, 0, 2);
    if (maxTokens !== undefined && !Number.isNaN(maxTokens)) o.maxTokens = Math.round(maxTokens);
    if (contextWindow !== undefined && !Number.isNaN(contextWindow)) o.contextWindow = Math.round(contextWindow);
    if (temperature !== undefined && !Number.isNaN(temperature)) o.samplingParams = { temperature };
    const data = readModelsJson(app);
    data.providers ??= {};
    data.providers[provider] ??= {};
    data.providers[provider].modelOverrides ??= {};
    if (Object.keys(o).length) data.providers[provider].modelOverrides[id] = o;
    else delete data.providers[provider].modelOverrides[id];
    if (!Object.keys(data.providers[provider].modelOverrides).length) delete data.providers[provider].modelOverrides;
    if (!Object.keys(data.providers[provider]).length) delete data.providers[provider];
    writeModelsJson(app, data);
    await app.modelRuntime.refresh?.({} as any).catch(() => {});
    await app.refreshStates();
    return o;
  });

  registerMethod("providers.oauthStart", async (p, app) => {
    const provider = String(p.provider ?? "");
    if (!app.modelRuntime.getProvider(provider)) throw new ApiError("not_found", `unknown provider ${provider}`);
    const flowId = randomUUID();
    const ac = new AbortController();
    const flow: { ac: AbortController; pending?: any } = { ac };
    flows.set(flowId, flow);
    const send = (ev: Record<string, unknown>) => app.emit({ t: "oauth", flowId, provider, ...ev });
    app.modelRuntime
      .login(provider, "oauth" as any, {
        signal: ac.signal,
        notify: (e: any) => {
          if (e.type === "auth_url") send({ kind: "url", url: e.url, message: e.instructions });
          else if (e.type === "device_code") send({ kind: "url", url: e.verificationUri, code: e.userCode, message: "Enter this code on the sign-in page" });
          else send({ kind: "progress", message: e.message, links: e.links });
        },
        prompt: (pr: any) =>
          new Promise<string>((resolve, reject) => {
            flow.pending = { resolve, reject };
            send({ kind: "prompt", promptType: pr.type, message: pr.message, placeholder: pr.placeholder, options: pr.options });
            pr.signal?.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
          }),
      } as any)
      .then(async () => {
        await app.modelRuntime.settleCredentialWrites();
        send({ kind: "done", message: "Signed in" });
        await app.refreshStates();
      })
      .catch((err: any) => send({ kind: "error", message: String(err?.message ?? err) }))
      .finally(() => flows.delete(flowId));
    return { flowId };
  });

  registerMethod("providers.oauthRespond", (p) => {
    const flow = flows.get(String(p.flowId ?? ""));
    if (!flow?.pending) throw new ApiError("not_found", "no pending prompt for this sign-in");
    const pending = flow.pending;
    flow.pending = undefined;
    pending.resolve(String(p.value ?? ""));
    return { ok: true };
  });

  registerMethod("providers.oauthCancel", (p) => {
    const flow = flows.get(String(p.flowId ?? ""));
    flow?.pending?.reject(new Error("cancelled"));
    flow?.ac.abort();
    return { ok: !!flow };
  });
}
