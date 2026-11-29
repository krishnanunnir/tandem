import { useState } from "react";
import type { UiEntry } from "../store";
import { lineDiff, type DiffLine } from "../diff";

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

function DiffView({ lines }: { lines: DiffLine[] }) {
	return (
		<pre className="diff">
			{lines.map((line, index) => (
				<span key={index} className={`diff-line ${line.type}`}>
					{line.text || " "}
				</span>
			))}
		</pre>
	);
}

export function ToolCard({ entry }: { entry: Extract<UiEntry, { kind: "tool" }> }) {
	const [open, setOpen] = useState(false);
	const icon = TOOL_ICONS[entry.toolName] ?? "◆";
	const summary = summarizeArgs(entry.toolName, entry.args);
	const output = resultToText(entry.partial ?? entry.result);

	const args = (entry.args ?? {}) as Record<string, unknown>;
	let diffLines: DiffLine[] | null = null;
	if (entry.toolName === "edit" && typeof args.oldString === "string" && typeof args.newString === "string") {
		diffLines = lineDiff(args.oldString, args.newString);
	}

	return (
		<div className={`tool-card ${entry.status}`}>
			<button className="tool-header" onClick={() => setOpen(!open)}>
				<span className="tool-icon">{icon}</span>
				<span className="tool-name">{entry.toolName}</span>
				<span className="tool-summary">{summary}</span>
				{diffLines && (
					<span className="diff-stats small">
						<span className="add">+{diffLines.filter((l) => l.type === "add").length}</span>{" "}
						<span className="remove">−{diffLines.filter((l) => l.type === "remove").length}</span>
					</span>
				)}
				<span className="tool-status">
					{entry.status === "running" ? <span className="spinner" /> : entry.status === "error" ? "✗" : "✓"}
				</span>
			</button>
			{open && (
				<div className="tool-body">
					{diffLines ? (
						<DiffView lines={diffLines} />
					) : (
						<pre className="tool-args">{JSON.stringify(entry.args, null, 2)}</pre>
					)}
					{output && <pre className="tool-output">{output}</pre>}
				</div>
			)}
		</div>
	);
}
