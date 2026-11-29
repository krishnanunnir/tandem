import type { HarnessState } from "@harness/protocol";
import type { ConnectionStatus } from "../client";

interface StatusBarProps {
	status: ConnectionStatus;
	state: HarnessState | null;
	busy: boolean;
	actions: { abort: () => Promise<void> };
}

export function StatusBar({ status, state, busy }: StatusBarProps) {
	return (
		<footer className="statusbar">
			<span className="small muted">{state?.workspace ?? "no workspace"}</span>
			<span className="small muted">
				{state?.model ? `${state.model.provider}/${state.model.id}` : "no model"} · thinking: {state?.thinkingLevel ?? "-"}
			</span>
			<span className="small muted">{state ? `${state.messageCount} messages` : ""}</span>
			<span className={`small ${busy ? "busy" : "muted"}`}>{busy ? "agent running" : status === "open" ? "ready" : status}</span>
		</footer>
	);
}
