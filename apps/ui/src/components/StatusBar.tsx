import type { HarnessStats, HarnessState } from "@harness/protocol";
import type { ConnectionStatus } from "../client";

interface StatusBarProps {
	status: ConnectionStatus;
	state: HarnessState | null;
	stats: HarnessStats | null;
	busy: boolean;
	actions: { abort: () => Promise<void> };
}

function formatTokens(n: number): string {
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
	if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
	return String(n);
}

export function StatusBar({ status, state, stats, busy }: StatusBarProps) {
	const context = stats?.contextUsage;
	return (
		<footer className="statusbar">
			<span className="small muted">{state?.workspace ?? "no workspace"}</span>
			<span className="small muted">
				{state?.model ? `${state.model.provider}/${state.model.id}` : "no model"} · thinking: {state?.thinkingLevel ?? "-"}
			</span>
			{stats && (
				<span className="small muted">
					{formatTokens(stats.tokens.total)} tokens · ${stats.cost.toFixed(4)}
					{stats.toolCalls > 0 && ` · ${stats.toolCalls} tool calls`}
				</span>
			)}
			{context && context.tokens !== null && (
				<span className={`small ${context.percent !== null && context.percent > 80 ? "warn" : "muted"}`}>
					ctx {formatTokens(context.tokens)}/{formatTokens(context.contextWindow)}
					{context.percent !== null && ` (${Math.round(context.percent)}%)`}
				</span>
			)}
			<span className={`small ${busy ? "busy" : "muted"}`}>{busy ? "agent running" : status === "open" ? "ready" : status}</span>
		</footer>
	);
}
