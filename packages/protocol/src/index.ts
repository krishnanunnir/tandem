import type { AgentEvent } from "@mariozechner/pi-agent-core";

export type { AgentEvent, AgentMessage, ThinkingLevel } from "@mariozechner/pi-agent-core";
export type {
	AssistantMessage,
	ImageContent,
	Message,
	TextContent,
	ThinkingContent,
	ToolCall,
	ToolResultMessage,
	Usage,
} from "@mariozechner/pi-ai";
export type { RpcSessionState } from "@mariozechner/pi-coding-agent";
export type { SessionInfo } from "@mariozechner/pi-coding-agent";

export interface HarnessModelInfo {
	provider: string;
	id: string;
	name: string;
	contextWindow: number;
	reasoning: boolean;
}

export interface RpcSlashCommandInfo {
	name: string;
	description?: string;
	source: string;
}

export interface HarnessStats {
	userMessages: number;
	assistantMessages: number;
	toolCalls: number;
	totalMessages: number;
	tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
	cost: number;
	contextUsage?: { tokens: number | null; contextWindow: number; percent: number | null };
}

export interface HarnessSessionStats {
	totalTokens: number;
	totalCost: number;
	messageCount: number;
	sessionDuration?: number;
}

export interface HarnessState {
	workspace: string;
	sessionId: string;
	sessionFile?: string;
	sessionName?: string;
	model?: { provider: string; id: string; name?: string };
	thinkingLevel: string;
	isStreaming: boolean;
	messageCount: number;
}

export type HarnessRequest =
	| { id: string; method: "hello" }
	| { id: string; method: "workspace/open"; params: { cwd: string } }
	| { id: string; method: "workspace/list" }
	| { id: string; method: "session/list" }
	| { id: string; method: "session/new"; params: { name?: string } }
	| { id: string; method: "session/switch"; params: { sessionPath: string } }
	| { id: string; method: "session/name"; params: { name: string } }
	| { id: string; method: "state/get" }
	| { id: string; method: "messages/get" }
	| { id: string; method: "commands/get" }
	| { id: string; method: "model/list" }
	| { id: string; method: "model/set"; params: { provider: string; modelId: string } }
	| { id: string; method: "model/cycle" }
	| { id: string; method: "thinking/set"; params: { level: string } }
	| { id: string; method: "thinking/cycle" }
	| { id: string; method: "agent/prompt"; params: { message: string } }
	| { id: string; method: "agent/steer"; params: { message: string } }
	| { id: string; method: "agent/followUp"; params: { message: string } }
	| { id: string; method: "agent/abort" }
	| { id: string; method: "stats/get" }
	| { id: string; method: "bash/exec"; params: { command: string } }
	| { id: string; method: "bash/abort" };

export interface HarnessRequestError {
	code: string;
	message: string;
}

export interface HarnessResponse {
	id: string;
	ok: boolean;
	result?: unknown;
	error?: HarnessRequestError;
}

export type HarnessServerEvent =
	| { type: "agent_event"; event: AgentEvent }
	| { type: "state"; state: HarnessState }
	| { type: "connection"; status: "pi_ready" | "pi_exited"; detail?: string };

export const HARNESS_EVENTS = "harness-events";
