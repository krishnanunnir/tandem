import { useState } from "react";
import type { HarnessModelInfo, HarnessState, SessionInfo } from "@harness/protocol";
import type { ConnectionStatus } from "../client";

export interface SidebarActions {
	newSession: () => Promise<void>;
	switchSession: (sessionPath: string) => Promise<void>;
	setModel: (provider: string, modelId: string) => Promise<void>;
	setThinking: (level: string) => Promise<void>;
	openWorkspace: (cwd: string) => Promise<void>;
}

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh"];

interface SidebarProps {
	status: ConnectionStatus;
	state: HarnessState | null;
	recent: string[];
	sessions: SessionInfo[];
	models: HarnessModelInfo[];
	actions: SidebarActions;
	canBrowse?: boolean;
	onBrowse?: () => void;
}

export function Sidebar({ status, state, recent, sessions, models, actions, canBrowse, onBrowse }: SidebarProps) {
	const [workspaceInput, setWorkspaceInput] = useState("");

	const onOpen = (e: React.FormEvent) => {
		e.preventDefault();
		if (!workspaceInput.trim()) return;
		void actions.openWorkspace(workspaceInput.trim());
		setWorkspaceInput("");
	};

	return (
		<aside className="sidebar">
			<div className="sidebar-header">
				<span className="logo">⌘ Harness</span>
				<span className={`dot ${status}`} title={status} />
			</div>

			<form className="workspace-form" onSubmit={onOpen}>
				<input
					value={workspaceInput}
					onChange={(e) => setWorkspaceInput(e.target.value)}
					placeholder="Open workspace path…"
					spellCheck={false}
				/>
			</form>
			{canBrowse && (
				<button className="ghost browse" onClick={() => onBrowse?.()}>
					Browse…
				</button>
			)}
			{recent.length > 0 && (
				<div className="recent">
					{recent.slice(0, 5).map((dir) => (
						<button key={dir} className="recent-item" onClick={() => void actions.openWorkspace(dir)} title={dir}>
							{dir.split("/").pop() || dir}
						</button>
					))}
				</div>
			)}

			<div className="sidebar-section">
				<div className="section-header">
					<span>Sessions</span>
					<button className="ghost" onClick={() => void actions.newSession()} title="New session">
						+ New
					</button>
				</div>
				<div className="session-list">
					{sessions.length === 0 && <div className="muted small">No sessions yet</div>}
					{sessions
						.filter((s) => !state?.sessionFile || s.path !== state.sessionFile)
						.slice(0, 20)
						.map((s) => (
							<button
								key={s.path}
								className="session-item"
								onClick={() => void actions.switchSession(s.path)}
								title={s.path}
							>
								<span className="session-name">{s.name || s.path.split("/").pop()}</span>
								<span className="session-meta small muted">{s.messageCount ?? 0} msgs</span>
							</button>
						))}
				</div>
			</div>

			<div className="sidebar-section sidebar-footer">
				{state?.model && (
					<label className="field">
						<span className="small muted">Model</span>
						<select
							value={`${state.model.provider}::${state.model.id}`}
							onChange={(e) => {
								const [provider, modelId] = e.target.value.split("::");
								void actions.setModel(provider, modelId);
							}}
						>
							{models.map((m) => (
								<option key={`${m.provider}::${m.id}`} value={`${m.provider}::${m.id}`}>
									{m.name} ({m.provider})
								</option>
							))}
						</select>
					</label>
				)}
				{state && (
					<label className="field">
						<span className="small muted">Thinking</span>
						<select value={state.thinkingLevel} onChange={(e) => void actions.setThinking(e.target.value)}>
							{THINKING_LEVELS.map((level) => (
								<option key={level} value={level}>
									{level}
								</option>
							))}
						</select>
					</label>
				)}
			</div>
		</aside>
	);
}
