import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { EventEmitter } from "node:events";
import { RpcClient } from "@mariozechner/pi-coding-agent";
import type { AgentEvent, ThinkingLevel } from "@mariozechner/pi-agent-core";
import type { HarnessState, HarnessModelInfo } from "@harness/protocol";

const require = createRequire(import.meta.url);

export function resolvePiCliPath(): string {
	let entry: string;
	try {
		entry = import.meta.resolve("@mariozechner/pi-coding-agent");
	} catch {
		entry = require.resolve("@mariozechner/pi-coding-agent");
	}
	return path.join(path.dirname(fileURLToPath(entry)), "cli.js");
}

export interface PiConnectionEvents {
	event: (event: AgentEvent) => void;
	state: (state: HarnessState) => void;
	exit: (detail: string) => void;
}

export class PiConnection extends EventEmitter {
	readonly cwd: string;
	private client: RpcClient | null = null;
	private starting: Promise<void> | null = null;
	private disposed = false;

	constructor(cwd: string) {
		super();
		this.cwd = path.resolve(cwd);
	}

	async ensureStarted(): Promise<RpcClient> {
		if (this.disposed) throw new Error("connection disposed");
		if (this.client) return this.client;
		if (!this.starting) this.starting = this.start();
		await this.starting;
		return this.client!;
	}

	private async start(): Promise<void> {
		const client = new RpcClient({
			cwd: this.cwd,
			cliPath: resolvePiCliPath(),
		});
		client.onEvent((event) => {
			this.emit("event", event);
		});
		await client.start();
		if (this.disposed) {
			await client.stop();
			return;
		}
		this.client = client;
		await this.pushState();
	}

	async getClient(): Promise<RpcClient> {
		return this.ensureStarted();
	}

	private async pushState(): Promise<void> {
		if (!this.client) return;
		const state = await this.getState();
		if (state) this.emit("state", state);
	}

	async getState(): Promise<HarnessState | null> {
		const client = await this.ensureStarted();
		const s = await client.getState();
		return {
			workspace: this.cwd,
			sessionId: s.sessionId,
			sessionFile: s.sessionFile,
			sessionName: s.sessionName,
			model: s.model ? { provider: s.model.provider, id: s.model.id, name: s.model.name } : undefined,
			thinkingLevel: s.thinkingLevel,
			isStreaming: s.isStreaming,
			messageCount: s.messageCount,
		};
	}

	async refreshState(): Promise<void> {
		await this.pushState();
	}

	async listModels(): Promise<HarnessModelInfo[]> {
		const client = await this.ensureStarted();
		const models = await client.getAvailableModels();
		return models.map((m) => ({
			provider: m.provider,
			id: m.id,
			name: m.id,
			contextWindow: m.contextWindow,
			reasoning: m.reasoning,
		}));
	}

	async setModel(provider: string, modelId: string): Promise<void> {
		const client = await this.ensureStarted();
		await client.setModel(provider, modelId);
		await this.pushState();
	}

	async cycleModel(): Promise<void> {
		const client = await this.ensureStarted();
		await client.cycleModel();
		await this.pushState();
	}

	async setThinking(level: string): Promise<void> {
		const client = await this.ensureStarted();
		await client.setThinkingLevel(level as ThinkingLevel);
		await this.pushState();
	}

	async cycleThinking(): Promise<void> {
		const client = await this.ensureStarted();
		await client.cycleThinkingLevel();
		await this.pushState();
	}

	async newSession(name?: string): Promise<void> {
		const client = await this.ensureStarted();
		await client.newSession();
		if (name) await client.setSessionName(name);
		await this.pushState();
	}

	async switchSession(sessionPath: string): Promise<void> {
		const client = await this.ensureStarted();
		await client.switchSession(sessionPath);
		await this.pushState();
	}

	async setSessionName(name: string): Promise<void> {
		const client = await this.ensureStarted();
		await client.setSessionName(name);
		await this.pushState();
	}

	async getMessages(): Promise<unknown[]> {
		const client = await this.ensureStarted();
		const messages = await client.getMessages();
		return messages as unknown[];
	}

	async getCommands(): Promise<unknown[]> {
		const client = await this.ensureStarted();
		const commands = await client.getCommands();
		return commands as unknown[];
	}

	async getStats(): Promise<unknown> {
		const client = await this.ensureStarted();
		return client.getSessionStats();
	}

	async prompt(message: string): Promise<void> {
		const client = await this.ensureStarted();
		await client.prompt(message);
	}

	async steer(message: string): Promise<void> {
		const client = await this.ensureStarted();
		await client.steer(message);
	}

	async followUp(message: string): Promise<void> {
		const client = await this.ensureStarted();
		await client.followUp(message);
	}

	async abort(): Promise<void> {
		const client = await this.ensureStarted();
		await client.abort();
	}

	async bash(command: string): Promise<unknown> {
		const client = await this.ensureStarted();
		return client.bash(command);
	}

	async abortBash(): Promise<void> {
		const client = await this.ensureStarted();
		await client.abortBash();
	}

	async dispose(): Promise<void> {
		this.disposed = true;
		const client = this.client;
		this.client = null;
		this.starting = null;
		if (client) {
			try {
				await client.stop();
			} catch {
				// process already gone
			}
		}
	}
}
