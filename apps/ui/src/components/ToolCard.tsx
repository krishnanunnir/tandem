import { useState } from "react";
import type { UiEntry } from "../store";

const TOOL_ICONS: Record<string, string> = {
	bash: "$",
	read: "▤",
	write: "✎",
	edit: "✎",
	grep: "⌕",
	find: "⌕",
	ls: "▦",
};

function summarizeArgs(toolName: string, args: unknown): string {
	if (!args || typeof args !== "object") return "";
	const a = args as Record<string, unknown>;
	if (toolName === "bash" && typeof a.command === "string") return a.command;
	if (typeof a.path === "string") return a.path;
	if (typeof a.pattern === "string") return a.pattern;
	return Object.keys(a).slice(0, 3).join(", ");
}

function resultToText(result: unknown): string {
	if (!result) return "";
	if (typeof result === "string") return result;
	if (Array.isArray(result)) {
		return result
			.map((part) => {
				if (part && typeof part === "object" && "text" in (part as Record<string, unknown>)) {
					return String((part as Record<string, unknown>).text);
				}
				return JSON.stringify(part);
			})
			.join("\n");
	}
	return JSON.stringify(result, null, 2);
}

export function ToolCard({ entry }: { entry: Extract<UiEntry, { kind: "tool" }> }) {
	const [open, setOpen] = useState(false);
	const icon = TOOL_ICONS[entry.toolName] ?? "◆";
	const summary = summarizeArgs(entry.toolName, entry.args);
	const output = resultToText(entry.partial ?? entry.result);
	return (
		<div className={`tool-card ${entry.status}`}>
			<button className="tool-header" onClick={() => setOpen(!open)}>
				<span className="tool-icon">{icon}</span>
				<span className="tool-name">{entry.toolName}</span>
				<span className="tool-summary">{summary}</span>
				<span className="tool-status">
					{entry.status === "running" ? <span className="spinner" /> : entry.status === "error" ? "✗" : "✓"}
				</span>
			</button>
			{open && (
				<div className="tool-body">
					<pre className="tool-args">{JSON.stringify(entry.args, null, 2)}</pre>
					{output && <pre className="tool-output">{output}</pre>}
				</div>
			)}
		</div>
	);
}
