import { useEffect, useMemo, useRef, useState } from "react";
import type { AgentMessage, HarnessModelInfo, HarnessState, HarnessStats, RpcSlashCommandInfo, SessionInfo } from "@harness/protocol";
import { HarnessClient, type ConnectionStatus } from "./client";
import { ChatStore, type UiEntry } from "./store";
import { Sidebar } from "./components/Sidebar";
import { Chat } from "./components/Chat";
import { StatusBar } from "./components/StatusBar";

export function App() {
	const client = useMemo(() => new HarnessClient(), []);
	const store = useMemo(
		() =>
			new ChatStore({
				onEntries: (entries) => setEntries(entries),
				onState: (state) => setHarnessState(state),
			}),
		// eslint-disable-next-line react-hooks/exhaustive-deps
		[],
	);
	const [status, setStatus] = useState<ConnectionStatus>("connecting");
	const [entries, setEntries] = useState<UiEntry[]>([]);
	const [harnessState, setHarnessState] = useState<HarnessState | null>(null);
	const [models, setModels] = useState<HarnessModelInfo[]>([]);
	const [sessions, setSessions] = useState<SessionInfo[]>([]);
	const [commands, setCommands] = useState<RpcSlashCommandInfo[]>([]);
	const [stats, setStats] = useState<HarnessStats | null>(null);
	const [recent, setRecent] = useState<string[]>([]);
	const [busy, setBusy] = useState(false);
	const busyRef = useRef(false);
	const entriesRef = useRef<UiEntry[]>([]);
	entriesRef.current = entries;

	const refreshSessions = () => {
		client.request("session/list").then((list) => setSessions(list as SessionInfo[])).catch(() => {});
	};
	const refreshStats = () => {
		client.request("stats/get").then((s) => setStats(s as HarnessStats)).catch(() => {});
	};

	useEffect(() => {
		busyRef.current = busy;
	}, [busy]);

	useEffect(() => {
		client.onStatus(setStatus);
		client.onEvent((event) => {
			if (event.type === "agent_event") {
				store.handleEvent(event.event);
				const type = event.event.type;
				if (type === "agent_start") setBusy(true);
				if (type === "agent_end") {
					setBusy(false);
					client.request("messages/get").then((messages) => {
						store.loadMessages(messages as AgentMessage[]);
					}).catch(() => {});
					refreshSessions();
					refreshStats();
				}
			} else if (event.type === "state") {
				setHarnessState(event.state);
				refreshStats();
			}
		});
		void client.connect();
		return () => client.dispose();
	}, [client, store]);

	const openWorkspace = async (cwd: string) => {
		const state = await client.request<HarnessState>("workspace/open", { cwd });
		setHarnessState(state);
		const messages = await client.request<AgentMessage[]>("messages/get");
		await store.loadMessages(messages);
		setModels(await client.request<HarnessModelInfo[]>("model/list"));
		setCommands(await client.request<RpcSlashCommandInfo[]>("commands/get"));
		refreshSessions();
		refreshStats();
		client.request<{ recent: string[] }>("workspace/list").then((w) => setRecent(w.recent)).catch(() => {});
	};

	const prompt = async (message: string, mode: "prompt" | "steer" | "followUp") => {
		if (!message.trim()) return;
		if (mode === "prompt") {
			store.addLocalUser(message);
		}
		setBusy(true);
		try {
			await client.request(`agent/${mode}`, { message });
		} catch {
			setBusy(false);
		}
	};

	const actions = {
		newSession: async () => {
			await client.request("session/new");
			store.reset();
			setStats(null);
			refreshSessions();
		},
		switchSession: async (sessionPath: string) => {
			await client.request("session/switch", { sessionPath });
			const messages = await client.request<AgentMessage[]>("messages/get");
			await store.loadMessages(messages);
			refreshSessions();
			refreshStats();
		},
		setModel: async (provider: string, modelId: string) => {
			await client.request("model/set", { provider, modelId });
		},
		setThinking: async (level: string) => {
			await client.request("thinking/set", { level });
		},
		abort: async () => {
			await client.request("agent/abort");
			setBusy(false);
		},
		openWorkspace,
		prompt,
	};

	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			const mod = e.metaKey || e.ctrlKey;
			if (mod && e.key === "n") {
				e.preventDefault();
				if (harnessState) void actions.newSession();
			}
			if (mod && e.key === ".") {
				e.preventDefault();
				if (busyRef.current) void actions.abort();
			}
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [harnessState]);

	return (
		<div className="app">
			<Sidebar
				status={status}
				state={harnessState}
				recent={recent}
				sessions={sessions}
				models={models}
				actions={actions}
				canBrowse={!!client.bootstrap?.pickWorkspace}
				onBrowse={async () => {
					const dir = await client.bootstrap?.pickWorkspace?.();
					if (dir) await openWorkspace(dir);
				}}
			/>
			<div className="main">
				<Chat entries={entries} busy={busy} state={harnessState} commands={commands} actions={actions} />
				<StatusBar status={status} state={harnessState} stats={stats} busy={busy} actions={actions} />
			</div>
		</div>
	);
}
