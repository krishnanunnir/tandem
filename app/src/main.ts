import "@mariozechner/pi-web-ui/app.css";
import "@mariozechner/pi-web-ui";
import "./styles.css";
import {
  ApiKeyPromptDialog,
  AppStorage,
  ChatPanel,
  IndexedDBStorageBackend,
  ModelSelector,
  ProviderKeysStore,
  CustomProvidersStore,
  SessionListDialog,
  SessionsStore,
  SettingsDialog,
  SettingsStore,
  ApiKeysTab,
  ProxyTab,
  setAppStorage,
} from "@mariozechner/pi-web-ui";
import type { Agent, AgentEvent } from "@mariozechner/pi-agent-core";
import { createHarnessAgent, getProxyUrl } from "./agent";
import { api } from "./api";

async function setupStorage(): Promise<AppStorage> {
  const settings = new SettingsStore();
  const providerKeys = new ProviderKeysStore();
  const sessions = new SessionsStore();
  const customProviders = new CustomProvidersStore();

  const backend = new IndexedDBStorageBackend({
    dbName: "harness",
    version: 1,
    stores: [
      settings.getConfig(),
      providerKeys.getConfig(),
      sessions.getConfig(),
      SessionsStore.getMetadataConfig(),
      customProviders.getConfig(),
    ],
  });

  settings.setBackend(backend);
  providerKeys.setBackend(backend);
  sessions.setBackend(backend);
  customProviders.setBackend(backend);

  const storage = new AppStorage(settings, providerKeys, sessions, customProviders, backend);
  setAppStorage(storage);
  return storage;
}

const storage = await setupStorage();

const root = document.getElementById("app")!;

const sidebar = document.createElement("aside");
sidebar.className = "harness-sidebar";
sidebar.innerHTML = `
  <div class="harness-brand"><span class="harness-logo">⣿</span> Harness</div>
  <button id="new-session" class="harness-button primary">+ New session</button>
  <button id="open-sessions" class="harness-button">Sessions…</button>
  <div class="harness-sessions" id="session-list"></div>
  <div class="harness-sidebar-footer">
    <button id="select-model" class="harness-button ghost" title="Select model">⏏ Model</button>
    <button id="open-settings" class="harness-button ghost" title="Settings">⚙ Settings</button>
  </div>
  <div class="harness-workspace" id="workspace-info" title="Workspace root"></div>
`;

const main = document.createElement("main");
main.className = "harness-main";

root.append(sidebar, main);

let agent: Agent = createHarnessAgent({ storage });
let currentSessionId: string | null = null;
let saveTimer: ReturnType<typeof setTimeout> | undefined;

const chatPanel = document.createElement("pi-chat-panel") as ChatPanel;
main.appendChild(chatPanel);
await chatPanel.setAgent(agent, {
  onApiKeyRequired: (provider: string) => ApiKeyPromptDialog.prompt(provider),
});

function workspaceLabel(ws: string) {
  const parts = ws.split("/");
  return parts[parts.length - 1] || ws;
}

api.health().then((h) => {
  const el = document.getElementById("workspace-info");
  if (el) el.textContent = `⌂ ${workspaceLabel(h.workspace)}`;
}).catch(() => {
  const el = document.getElementById("workspace-info");
  if (el) el.textContent = "⚠ server offline";
});

function subscribeToAgent(a: Agent) {
  return a.subscribe(async (event: AgentEvent) => {
    if (event.type === "agent_end") {
      scheduleSave();
    }
  });
}

const unsubscribeAgent: (() => void) = subscribeToAgent(agent);
void unsubscribeAgent;

function titleFromState(a: Agent): string | undefined {
  const first = a.state.messages.find((m) => m.role === "user");
  const text =
    first && "content" in first && typeof first.content === "string"
      ? first.content
      : first && Array.isArray((first as any).content)
        ? (first as any).content.find((c: any) => c.type === "text")?.text
        : undefined;
  if (typeof text !== "string") return undefined;
  return text.split("\n")[0].slice(0, 60) || "Untitled session";
}

function scheduleSave() {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    if (!currentSessionId) {
      currentSessionId = crypto.randomUUID();
    }
    const title = titleFromState(agent) ?? "Untitled session";
    try {
      await storage.sessions.saveSession(currentSessionId, agent.state, undefined, title);
      await refreshSessionList();
    } catch (err) {
      console.error("Failed to save session", err);
    }
  }, 250);
}

async function refreshSessionList() {
  const list = document.getElementById("session-list");
  if (!list) return;
  const metadata = await storage.sessions.getAllMetadata();
  metadata.sort((a, b) => (a.lastModified < b.lastModified ? 1 : -1));
  list.innerHTML = "";
  for (const meta of metadata.slice(0, 20)) {
    const item = document.createElement("button");
    item.className = "harness-session-item" + (meta.id === currentSessionId ? " active" : "");
    const title = document.createElement("span");
    title.textContent = meta.title || "Untitled session";
    item.appendChild(title);
    item.addEventListener("click", () => loadSession(meta.id));
    list.appendChild(item);
  }
}

async function loadSession(id: string) {
  const data = await storage.sessions.loadSession(id);
  if (!data) return;
  agent.reset();
  agent.state.model = data.model;
  agent.state.thinkingLevel = data.thinkingLevel;
  agent.state.messages = data.messages;
  currentSessionId = id;
  await chatPanel.setAgent(agent, {
    onApiKeyRequired: (provider: string) => ApiKeyPromptDialog.prompt(provider),
  });
  await refreshSessionList();
}

async function newSession() {
  agent.reset();
  currentSessionId = null;
  await chatPanel.setAgent(agent, {
    onApiKeyRequired: (provider: string) => ApiKeyPromptDialog.prompt(provider),
  });
  await refreshSessionList();
}

document.getElementById("new-session")?.addEventListener("click", newSession);
document.getElementById("open-sessions")?.addEventListener("click", () => {
  void SessionListDialog.open(
    async (id) => {
      await loadSession(id);
    },
    async (id) => {
      await storage.sessions.deleteSession(id);
      await refreshSessionList();
    }
  );
});
document.getElementById("select-model")?.addEventListener("click", () => {
  ModelSelector.open(agent.state.model, (model) => {
    agent.state.model = model;
  });
});
document.getElementById("open-settings")?.addEventListener("click", () => {
  SettingsDialog.open([new ApiKeysTab(), new ProxyTab()]);
});

await refreshSessionList();
