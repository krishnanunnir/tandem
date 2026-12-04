/**
 * Pi extensions & packages integration:
 *  - Native `ask_user` tool (overrides TUI-only `ask_user` extensions with Tandem's interactive card)
 *  - Exposes extension slash commands, prompt templates, and live extension UI state in Host.state()
 *  - RPC endpoints for interactive UI prompts, virtual-TUI keystrokes, extension toggling/reload,
 *    and pi package install/update/remove via pi's DefaultPackageManager.
 */

import os from "node:os";
import path from "node:path";
import { DefaultPackageManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { ApiError, registerMethod } from "../api.ts";
import type { Params } from "../api.ts";
import type { App } from "../app.ts";
import type { Host } from "../host.ts";

export const ASK_USER_TOOL_NAME = "ask_user";

const QuestionSchema = Type.Object({
  text: Type.String({ description: "The question to ask the user." }),
  context: Type.Optional(Type.String({ description: "Optional brief context or explanation for the question." })),
  options: Type.Optional(
    Type.Array(Type.String(), {
      description: "Optional suggested choices. The user can also type a custom answer.",
    }),
  ),
  multi: Type.Optional(Type.Boolean({ description: "When options are provided, allow selecting multiple options." })),
});

const AskUserParams = Type.Object({
  questions: Type.Array(QuestionSchema, {
    minItems: 1,
    description: "One or more questions to present to the user in an interactive card.",
  }),
});

/** Native ask_user tool: parks a structured multi-question card in Tandem's UI. */
export function askUserTool(host: Host) {
  return {
    name: ASK_USER_TOOL_NAME,
    label: "Ask User",
    description:
      "Ask the user one or more targeted questions via an interactive card and wait for their answers. " +
      "Use when requirements are genuinely ambiguous or a decision requires user input. " +
      "Prefer brief questions with optional suggested choices.",
    parameters: AskUserParams,
    async execute(toolCallId: string, params: any, signal?: AbortSignal) {
      const qs = Array.isArray(params?.questions) ? params.questions : [];
      if (!qs.length) {
        return { content: [{ type: "text" as const, text: "No questions were provided." }], details: { cancelled: false, count: 0 } };
      }
      const res = await host.ui.askQuestions(qs, { signal, toolCallId });
      if (res.cancelled) {
        return {
          content: [{ type: "text" as const, text: "User cancelled the questions without answering." }],
          details: { cancelled: true, count: 0 },
        };
      }
      const formatted = res.answers
        .map((a, i) => `Q${i + 1}: ${a.question}\nA: ${a.answer || "(no answer)"}`)
        .join("\n\n");
      return {
        content: [{ type: "text" as const, text: formatted }],
        details: {
          cancelled: false,
          count: res.answers.length,
          answersJson: JSON.stringify(res.answers),
        },
      };
    },
  };
}

// ------------------------------------------------------------------ state

const shortHome = (p: string) => {
  const home = os.homedir();
  return p.startsWith(home + path.sep) ? "~" + p.slice(home.length) : p;
};

function isInternalExtension(ext: any): boolean {
  const p = String(ext?.path ?? "");
  if (!p) return true;
  if (ext?.hidden) return true;
  return p.startsWith("<inline:") || p.startsWith("builtin:");
}

const GENERIC_EXT_DIRS = new Set(["dist", "build", "src", "lib", "pi-extension", "extension", "extensions"]);

function extensionDisplayName(ext: any): string {
  const p = String(ext?.path ?? "");
  const base = path.basename(p);
  if (/^index\.[cm]?[jt]sx?$/i.test(base)) {
    let dir = path.dirname(p);
    let folder = path.basename(dir);
    if (GENERIC_EXT_DIRS.has(folder.toLowerCase())) {
      const parent = path.basename(path.dirname(dir));
      if (parent && parent !== "node_modules" && !GENERIC_EXT_DIRS.has(parent.toLowerCase())) {
        return parent;
      }
      const src = String(ext?.sourceInfo?.source ?? "").replace(/^(npm|git):/, "");
      const tail = src.split("/").filter(Boolean).pop();
      if (tail) return tail.replace(/\.git$/, "");
    }
    return folder || base;
  }
  return base.replace(/\.[cm]?[jt]sx?$/i, "") || p;
}

/** Contributed to Host.state() so composer, palette, and status surfaces stay in sync. */
export function extensionState(h: Host) {
  const s: any = h.session;
  const commands: { name: string; description: string; source: "extension" | "prompt" }[] = [];
  const seen = new Set<string>();

  const registered: any[] = s.extensionRunner?.getRegisteredCommands?.() ?? [];
  for (const c of registered) {
    if (!c?.name || seen.has(c.name)) continue;
    seen.add(c.name);
    commands.push({
      name: String(c.name),
      description: String(c.description ?? ""),
      source: "extension",
    });
  }

  const prompts: any[] = s.resourceLoader?.getPrompts?.()?.prompts ?? [];
  for (const p of prompts) {
    if (!p?.name || seen.has(p.name)) continue;
    seen.add(p.name);
    commands.push({
      name: String(p.name),
      description: String(p.description ?? ""),
      source: "prompt",
    });
  }

  const loaded: any[] = (s.resourceLoader?.getExtensions?.()?.extensions ?? []).filter((e: any) => !isInternalExtension(e));

  return {
    commands,
    ui: h.ui.uiState(),
    extensionCount: loaded.length,
  };
}

// ------------------------------------------------------------------ management

const targetHost = (p: Params, app: App) =>
  app.host(typeof p.projectId === "string" ? p.projectId : undefined).catch(() => undefined);

function disabledSet(app: App): Set<string> {
  const raw: unknown = (app.store.data.settings.plugins as any)?.disabled;
  const arr = Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string" && x.length > 0) : [];
  return new Set(arr.map((x) => path.resolve(x)));
}

function setDisabledList(app: App, set: Set<string>) {
  const cur = (app.store.data.settings.plugins as any) ?? {};
  app.store.setSetting("plugins", { ...cur, disabled: [...set].sort() });
}

function createPackageManager(app: App, h?: Host): DefaultPackageManager {
  const cwd = h?.cwd ?? process.cwd();
  const sm = (h?.session as any)?.settingsManager ?? SettingsManager.create(cwd, app.agentDir, { projectTrusted: h?.projectTrusted ?? false });
  return new DefaultPackageManager({
    cwd,
    agentDir: app.agentDir,
    settingsManager: sm,
    commandOutput: "capture",
  });
}

async function reloadOpenHosts(app: App) {
  for (const h of await app.openHosts()) {
    try {
      if (!h.isBusy) {
        await (h.session as any).reload?.();
      }
      h.pushState();
    } catch {
      /* best effort */
    }
  }
}

function listExtensionsAndPackages(app: App, h?: Host) {
  const disabled = disabledSet(app);
  const s: any = h?.session;
  const loadedRes = s?.resourceLoader?.getExtensions?.();
  const loadedList: any[] = loadedRes?.extensions ?? [];
  const discovered: any[] = h?.discoveredExtensions?.length ? h.discoveredExtensions : loadedList;

  const loadedPaths = new Set(loadedList.map((e: any) => (e?.path ? path.resolve(e.path) : "")));
  const byPath = new Map<string, any>();
  for (const ext of [...discovered, ...loadedList]) {
    if (isInternalExtension(ext)) continue;
    const resolved = path.resolve(ext.path);
    if (!byPath.has(resolved)) byPath.set(resolved, ext);
  }

  const extensions = [...byPath.entries()]
    .map(([resolved, ext]) => {
      const enabled = !disabled.has(resolved);
      const isProject =
        ext?.sourceInfo?.scope === "project" ||
        (h ? resolved.startsWith(path.resolve(h.cwd) + path.sep) : false);
      const origin = ext?.sourceInfo?.origin === "package" ? "package" : "top-level";
      const scope = isProject ? "project" : "user";
      const tools = ext?.tools instanceof Map ? [...ext.tools.keys()] : [];
      const commands =
        ext?.commands instanceof Map
          ? [...ext.commands.values()].map((c: any) => ({ name: String(c.name), description: String(c.description ?? "") }))
          : [];
      const shortcuts = ext?.shortcuts instanceof Map ? [...ext.shortcuts.keys()] : [];
      const events = ext?.handlers instanceof Map ? [...ext.handlers.keys()] : [];
      return {
        path: resolved,
        shortPath: shortHome(resolved),
        name: extensionDisplayName(ext),
        scope,
        origin,
        source: ext?.sourceInfo?.source ? String(ext.sourceInfo.source) : undefined,
        enabled,
        active: enabled && loadedPaths.has(resolved),
        tools,
        commands,
        shortcuts,
        events,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));

  let packages: { source: string; scope: "user" | "project"; filtered: boolean; installedPath?: string; shortInstalledPath?: string }[] = [];
  try {
    const pm = createPackageManager(app, h);
    packages = pm.listConfiguredPackages().map((pkg) => ({
      source: pkg.source,
      scope: pkg.scope,
      filtered: pkg.filtered,
      ...(pkg.installedPath ? { installedPath: pkg.installedPath, shortInstalledPath: shortHome(pkg.installedPath) } : {}),
    }));
  } catch {
    /* package listing is best-effort */
  }

  const loadErrors = (loadedRes?.errors ?? []).map((e: any) => ({
    path: shortHome(String(e.path ?? "")),
    error: String(e.error ?? "Failed to load extension"),
    kind: "load" as const,
  }));
  const runtimeErrors = (h?.ui.errors() ?? []).map((e) => ({
    path: shortHome(e.extensionPath),
    event: e.event,
    error: e.error,
    ts: e.ts,
    kind: "runtime" as const,
  }));
  const diagErrors = [
    ...(s?.extensionRunner?.getCommandDiagnostics?.() ?? []),
    ...(s?.extensionRunner?.getShortcutDiagnostics?.() ?? []),
  ]
    .filter((d: any) => d?.type === "error" || d?.type === "warning" || d?.type === "collision")
    .map((d: any) => ({
      path: shortHome(String(d.path ?? "")),
      error: String(d.message ?? "Extension diagnostic"),
      kind: "diagnostic" as const,
    }));

  return {
    extensions,
    packages,
    errors: [...loadErrors, ...runtimeErrors, ...diagErrors],
    trusted: h?.projectTrusted ?? false,
  };
}

export function registerExtensions() {
  // Interactive UI prompt responses & virtual TUI bridge
  registerMethod("ui.respond", async (p, app) => {
    const h = await app.host(typeof p.projectId === "string" ? p.projectId : undefined);
    const id = typeof p.id === "string" ? p.id : "";
    if (!id) throw new ApiError("bad_request", "id is required");
    const ok = h.ui.respond(id, {
      cancelled: !!p.cancelled,
      ...(typeof p.value === "string" ? { value: p.value } : {}),
      ...(typeof p.confirmed === "boolean" ? { confirmed: p.confirmed } : {}),
      ...(Array.isArray(p.answers) ? { answers: p.answers.map((a: unknown) => String(a ?? "")) } : {}),
    });
    return { ok };
  });

  registerMethod("ui.tuiInput", async (p, app) => {
    const h = await app.host(typeof p.projectId === "string" ? p.projectId : undefined);
    const id = typeof p.id === "string" ? p.id : "";
    const data = typeof p.data === "string" ? p.data : "";
    if (!id || !data) throw new ApiError("bad_request", "id and data are required");
    if (data.length > 16_384) throw new ApiError("bad_request", "input too large");
    return { ok: h.ui.tuiInput(id, data) };
  });

  registerMethod("ui.tuiResize", async (p, app) => {
    const h = await app.host(typeof p.projectId === "string" ? p.projectId : undefined);
    const id = typeof p.id === "string" ? p.id : "";
    const cols = Number(p.cols);
    const rows = Number(p.rows);
    if (!id || !Number.isFinite(cols) || !Number.isFinite(rows)) {
      throw new ApiError("bad_request", "id, cols, and rows are required");
    }
    return { ok: h.ui.tuiResize(id, cols, rows) };
  });

  registerMethod("ui.editorSync", async (p, app) => {
    const h = await targetHost(p, app);
    if (h && typeof p.text === "string") h.ui.syncEditorText(p.text.slice(0, 200_000));
    return { ok: true };
  });

  // Extension & package management
  registerMethod("extensions.list", async (p, app) => listExtensionsAndPackages(app, await targetHost(p, app)));

  registerMethod("extensions.toggle", async (p, app) => {
    const extPath = typeof p.path === "string" ? p.path.trim() : "";
    if (!extPath) throw new ApiError("bad_request", "path is required");
    const enabled = !!p.enabled;
    const set = disabledSet(app);
    const resolved = path.resolve(extPath);
    if (enabled) set.delete(resolved);
    else set.add(resolved);
    setDisabledList(app, set);
    await reloadOpenHosts(app);
    return listExtensionsAndPackages(app, await targetHost(p, app));
  });

  registerMethod("extensions.reload", async (p, app) => {
    await reloadOpenHosts(app);
    return listExtensionsAndPackages(app, await targetHost(p, app));
  });

  registerMethod("packages.install", async (p, app) => {
    const source = typeof p.source === "string" ? p.source.trim() : "";
    if (!source) throw new ApiError("bad_request", "package source is required");
    if (source.length > 500) throw new ApiError("bad_request", "package source is too long");
    const scope = p.scope === "project" ? "project" : "user";
    const h = await targetHost(p, app);
    if (scope === "project" && (!h || !h.projectTrusted)) {
      throw new ApiError("bad_request", "Trust this project before installing project-scoped packages");
    }
    const pm = createPackageManager(app, h);
    try {
      await pm.installAndPersist(source, { local: scope === "project" });
    } catch (err: any) {
      throw new ApiError("bad_request", String(err?.message ?? err));
    }
    await reloadOpenHosts(app);
    return listExtensionsAndPackages(app, h);
  });

  registerMethod("packages.remove", async (p, app) => {
    const source = typeof p.source === "string" ? p.source.trim() : "";
    if (!source) throw new ApiError("bad_request", "package source is required");
    const scope = p.scope === "project" ? "project" : "user";
    const h = await targetHost(p, app);
    const pm = createPackageManager(app, h);
    try {
      await pm.removeAndPersist(source, { local: scope === "project" });
    } catch (err: any) {
      throw new ApiError("bad_request", String(err?.message ?? err));
    }
    await reloadOpenHosts(app);
    return listExtensionsAndPackages(app, h);
  });

  registerMethod("packages.update", async (p, app) => {
    const source = typeof p.source === "string" && p.source.trim() ? p.source.trim() : undefined;
    const h = await targetHost(p, app);
    const pm = createPackageManager(app, h);
    try {
      await pm.update(source);
    } catch (err: any) {
      throw new ApiError("bad_request", String(err?.message ?? err));
    }
    await reloadOpenHosts(app);
    return listExtensionsAndPackages(app, h);
  });
}
