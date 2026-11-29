import type { AgentEvent, AgentMessage, HarnessState } from "@harness/protocol";

export type UiEntry =
	| { kind: "user"; id: string; text: string; timestamp: number }
	| { kind: "assistant"; id: string; thinking: string; text: string; streaming: boolean; model?: string; errorMessage?: string; timestamp: number }
	| {
			kind: "tool";
			id: string;
			toolCallId: string;
			toolName: string;
			args: unknown;
			status: "running" | "done" | "error";
			partial?: unknown;
			result?: unknown;
			timestamp: number;
	  };

export interface UiState {
	entries: UiEntry[];
	state: HarnessState | null;
}

type AssistantEntry = Extract<UiEntry, { kind: "assistant" }>;

function extractUserText(message: AgentMessage): string {
	if (message.role !== "user") return "";
	if (typeof message.content === "string") return message.content;
	return message.content
		.filter((part) => part.type === "text")
		.map((part) => part.text)
		.join("\n");
}

export function entriesFromMessages(messages: AgentMessage[]): UiEntry[] {
	const entries: UiEntry[] = [];
	const byToolCallId = new Map<string, UiEntry>();
	for (const message of messages) {
		if (message.role === "user") {
			const text = extractUserText(message);
			if (text.trim()) {
				entries.push({ kind: "user", id: `u-${message.timestamp}`, text, timestamp: message.timestamp });
			}
		} else if (message.role === "assistant") {
			const thinking = message.content
				.filter((p) => p.type === "thinking")
				.map((p) => p.thinking)
				.join("\n");
			const text = message.content
				.filter((p) => p.type === "text")
				.map((p) => p.text)
				.join("");
			const id = `a-${message.timestamp}`;
			entries.push({
				kind: "assistant",
				id,
				thinking,
				text,
				streaming: false,
				model: message.model,
				timestamp: message.timestamp,
			});
			for (const part of message.content) {
				if (part.type === "toolCall") {
					const entry: UiEntry = {
						kind: "tool",
						id: `t-${part.id ?? part.name}-${message.timestamp}`,
						toolCallId: part.id,
						toolName: part.name,
						args: part.arguments,
						status: "running",
						timestamp: message.timestamp,
					};
					entries.push(entry);
					byToolCallId.set(part.id, entry);
				}
			}
		} else if (message.role === "toolResult") {
			const tool = byToolCallId.get(message.toolCallId);
			if (tool && tool.kind === "tool") {
				tool.status = message.isError ? "error" : "done";
				tool.result = message.content;
			}
		}
	}
	return entries;
}

export interface StoreCallbacks {
	onEntries: (entries: UiEntry[]) => void;
	onState: (state: HarnessState) => void;
}

export class ChatStore {
	private entries: UiEntry[] = [];
	private assistantByKey = new Map<string, AssistantEntry>();
	private toolByCallId = new Map<string, UiEntry>();
	private cb: StoreCallbacks;

	constructor(callbacks: StoreCallbacks) {
		this.cb = callbacks;
	}

	reset(): void {
		this.entries = [];
		this.assistantByKey.clear();
		this.toolByCallId.clear();
		this.emit();
	}

	async loadMessages(messages: AgentMessage[]): Promise<void> {
		this.reset();
		this.entries = entriesFromMessages(messages);
		for (const entry of this.entries) {
			if (entry.kind === "tool") this.toolByCallId.set(entry.toolCallId, entry);
		}
		this.emit();
	}

	addLocalUser(text: string): void {
		this.entries.push({
			kind: "user",
			id: `u-local-${Date.now()}`,
			text,
			timestamp: Date.now(),
		});
		this.emit();
	}

	private emit(): void {
		this.cb.onEntries([...this.entries]);
	}

	private upsertAssistant(key: string, timestamp: number): AssistantEntry {
		let entry = this.assistantByKey.get(key);
		if (!entry) {
			entry = {
				kind: "assistant",
				id: `a-${key}`,
				thinking: "",
				text: "",
				streaming: true,
				timestamp,
			};
			this.assistantByKey.set(key, entry);
			this.entries.push(entry);
		}
		return entry;
	}

	handleEvent(event: AgentEvent): void {
		switch (event.type) {
			case "message_start":
			case "message_update":
			case "message_end": {
				const message = event.message;
				if (message.role !== "assistant") return;
				const key = String(message.timestamp);
				const entry = this.upsertAssistant(key, message.timestamp);
				const thinking = message.content
					.filter((p) => p.type === "thinking")
					.map((p) => p.thinking)
					.join("\n");
				const text = message.content
					.filter((p) => p.type === "text")
					.map((p) => p.text)
					.join("");
				entry.thinking = thinking;
				entry.text = text;
				entry.model = message.model;
				entry.errorMessage = message.stopReason === "error" || message.stopReason === "aborted" ? message.errorMessage ?? message.stopReason : undefined;
				entry.streaming = event.type !== "message_end";
				if (event.type === "message_end") {
					for (const part of message.content) {
						if (part.type === "toolCall") {
							const toolEntry: UiEntry = {
								kind: "tool",
								id: `t-${part.id}`,
								toolCallId: part.id,
								toolName: part.name,
								args: part.arguments,
								status: "running",
								timestamp: message.timestamp,
							};
							this.entries.push(toolEntry);
							this.toolByCallId.set(part.id, toolEntry);
						}
					}
				}
				this.emit();
				break;
			}
			case "tool_execution_start": {
				const entry: UiEntry = {
					kind: "tool",
					id: `t-${event.toolCallId}`,
					toolCallId: event.toolCallId,
					toolName: event.toolName,
					args: event.args,
					status: "running",
					timestamp: Date.now(),
				};
				this.toolByCallId.set(event.toolCallId, entry);
				this.entries.push(entry);
				this.emit();
				break;
			}
			case "tool_execution_update": {
				const entry = this.toolByCallId.get(event.toolCallId);
				if (entry && entry.kind === "tool") {
					entry.partial = event.partialResult;
					this.emit();
				}
				break;
			}
			case "tool_execution_end": {
				const entry = this.toolByCallId.get(event.toolCallId);
				if (entry && entry.kind === "tool") {
					entry.status = event.isError ? "error" : "done";
					entry.result = event.result;
					entry.partial = undefined;
					this.emit();
				}
				break;
			}
			default:
				break;
		}
	}
}
