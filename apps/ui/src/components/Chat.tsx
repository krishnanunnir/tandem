import { useEffect, useRef } from "react";
import type { HarnessState, RpcSlashCommandInfo } from "@harness/protocol";
import type { UiEntry } from "../store";
import { UserMessage } from "./UserMessage";
import { AssistantMessage } from "./AssistantMessage";
import { ToolCard } from "./ToolCard";
import { Composer } from "./Composer";

interface ChatProps {
	entries: UiEntry[];
	busy: boolean;
	state: HarnessState | null;
	commands: RpcSlashCommandInfo[];
	actions: {
		prompt: (message: string, mode: "prompt" | "steer" | "followUp") => Promise<void>;
		abort: () => Promise<void>;
	};
}

export function Chat({ entries, busy, state, commands, actions }: ChatProps) {
	const scrollRef = useRef<HTMLDivElement>(null);

	useEffect(() => {
		const el = scrollRef.current;
		if (el) el.scrollTop = el.scrollHeight;
	}, [entries]);

	if (!state) {
		return (
			<div className="chat empty" ref={scrollRef}>
				<div className="empty-state">
					<h1>Harness</h1>
					<p>Open a workspace to start a coding session.</p>
				</div>
			</div>
		);
	}

	return (
		<>
			<div className="chat" ref={scrollRef}>
				{entries.length === 0 && (
					<div className="empty-state">
						<h1>{state.workspace.split("/").pop()}</h1>
						<p>Ask pi anything about this workspace.</p>
					</div>
				)}
				{entries.map((entry) => {
					if (entry.kind === "user") return <UserMessage key={entry.id} entry={entry} />;
					if (entry.kind === "assistant") return <AssistantMessage key={entry.id} entry={entry} />;
					return <ToolCard key={entry.id} entry={entry} />;
				})}
			</div>
			<Composer busy={busy} commands={commands} actions={actions} />
		</>
	);
}
