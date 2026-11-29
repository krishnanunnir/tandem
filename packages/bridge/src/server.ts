import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { WebSocketServer, WebSocket } from "ws";
import type { AgentEvent, HarnessRequest, HarnessResponse, HarnessServerEvent } from "@harness/protocol";
import { PiConnection } from "./pi-connection.js";
import { listAllSessions } from "./sessions.js";
import { loadRecentWorkspaces, rememberWorkspace } from "./workspaces.js";

export interface HarnessServerOptions {
	port?: number;
	token?: string;
}

export interface RunningHarnessServer {
	port: number;
	token: string;
	close: () => Promise<void>;
}

interface Client {
	ws: WebSocket;
	connection: PiConnection | null;
}

export class HarnessServer {
	private clients = new Set<Client>();
	private connections = new Map<string, PiConnection>();
	private wss: WebSocketServer | null = null;
	private server: http.Server | null = null;
	readonly token: string;
	port = 0;

	constructor(token?: string) {
		this.token = token ?? crypto.randomBytes(24).toString("hex");
	}

	async start(port = 0): Promise<RunningHarnessServer> {
		const server = http.createServer((_req, res) => {
			res.writeHead(404, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: "not found" }));
		});
		this.server = server;

		const wss = new WebSocketServer({ server });
		this.wss = wss;

		wss.on("connection", (ws, req) => {
			const url = new URL(req.url ?? "/", "http://127.0.0.1");
			const provided = url.searchParams.get("token");
			if (provided !== this.token) {
				ws.close(4401, "unauthorized");
				return;
			}
			const client: Client = { ws, connection: null };
			this.clients.add(client);
			ws.on("message", (data) => {
				void this.handleMessage(client, data.toString());
			});
			ws.on("close", () => {
				this.clients.delete(client);
			});
			ws.on("error", () => {
				this.clients.delete(client);
			});
		});

		await new Promise<void>((resolve) => {
			server.listen(port, "127.0.0.1", resolve);
		});
		const address = server.address();
		this.port = typeof address === "object" && address ? address.port : port;

		return { port: this.port, token: this.token, close: () => this.close() };
	}

	async close(): Promise<void> {
		for (const client of this.clients) {
			client.ws.close(1001, "server shutdown");
		}
		this.clients.clear();
		this.wss?.close();
		await Promise.allSettled([...this.connections.values()].map((c) => c.dispose()));
		this.connections.clear();
		await new Promise<void>((resolve) => {
			if (!this.server) return resolve();
			this.server.close(() => resolve());
		});
	}

	private getConnection(cwd: string): PiConnection {
		const key = path.resolve(cwd);
		let conn = this.connections.get(key);
		if (!conn) {
			conn = new PiConnection(key);
			this.connections.set(key, conn);
			conn.on("event", (event: AgentEvent) => {
				this.broadcast(conn!, { type: "agent_event", event });
				if (event.type === "agent_end" || event.type === "turn_end" || event.type === "message_end") {
					void conn!.refreshState();
				}
			});
			conn.on("state", (state) => {
				this.broadcast(conn!, { type: "state", state });
			});
		}
		return conn;
	}

	private broadcast(conn: PiConnection, event: HarnessServerEvent): void {
		const payload = JSON.stringify(event);
		for (const client of this.clients) {
			if (client.connection === conn && client.ws.readyState === WebSocket.OPEN) {
				client.ws.send(payload);
			}
		}
	}

	private respond(client: Client, response: HarnessResponse): void {
		if (client.ws.readyState === WebSocket.OPEN) {
			client.ws.send(JSON.stringify(response));
		}
	}

	private requireClientConnection(client: Client): PiConnection {
		if (!client.connection) throw new Error("no workspace open");
		return client.connection;
	}

	private async handleMessage(client: Client, raw: string): Promise<void> {
		let request: HarnessRequest;
		try {
			request = JSON.parse(raw) as HarnessRequest;
		} catch {
			this.respond(client, { id: "unknown", ok: false, error: { code: "bad_json", message: "invalid JSON" } });
			return;
		}
		try {
			const result = await this.dispatch(client, request);
			this.respond(client, { id: request.id, ok: true, result: result ?? null });
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			this.respond(client, { id: request.id, ok: false, error: { code: "request_failed", message } });
		}
	}

	private async dispatch(client: Client, request: HarnessRequest): Promise<unknown> {
		const params = (request as { params?: Record<string, unknown> }).params ?? {};
		switch (request.method) {
			case "hello":
				return { ok: true };
			case "workspace/list":
				return loadRecentWorkspaces();
			case "workspace/open": {
				const cwd = String(params.cwd ?? "");
				const stat = await fs.stat(cwd);
				if (!stat.isDirectory()) throw new Error(`not a directory: ${cwd}`);
				const conn = this.getConnection(cwd);
				client.connection = conn;
				await conn.ensureStarted();
				await rememberWorkspace(cwd);
				return conn.getState();
			}
			case "session/list":
				return listAllSessions();
			case "state/get":
				return this.requireClientConnection(client).getState();
			case "session/new": {
				const conn = this.requireClientConnection(client);
				await conn.newSession(typeof params.name === "string" && params.name ? params.name : undefined);
				return conn.getState();
			}
			case "session/switch": {
				const conn = this.requireClientConnection(client);
				await conn.switchSession(String(params.sessionPath));
				return conn.getState();
			}
			case "session/name": {
				const conn = this.requireClientConnection(client);
				await conn.setSessionName(String(params.name));
				return conn.getState();
			}
			case "messages/get":
				return this.requireClientConnection(client).getMessages();
			case "commands/get":
				return this.requireClientConnection(client).getCommands();
			case "model/list":
				return this.requireClientConnection(client).listModels();
			case "model/set": {
				const conn = this.requireClientConnection(client);
				await conn.setModel(String(params.provider), String(params.modelId));
				return conn.getState();
			}
			case "model/cycle": {
				const conn = this.requireClientConnection(client);
				await conn.cycleModel();
				return conn.getState();
			}
			case "thinking/set": {
				const conn = this.requireClientConnection(client);
				await conn.setThinking(String(params.level));
				return conn.getState();
			}
			case "thinking/cycle": {
				const conn = this.requireClientConnection(client);
				await conn.cycleThinking();
				return conn.getState();
			}
			case "agent/prompt":
				await this.requireClientConnection(client).prompt(String(params.message));
				return null;
			case "agent/steer":
				await this.requireClientConnection(client).steer(String(params.message));
				return null;
			case "agent/followUp":
				await this.requireClientConnection(client).followUp(String(params.message));
				return null;
			case "agent/abort":
				await this.requireClientConnection(client).abort();
				return null;
			case "stats/get":
				return this.requireClientConnection(client).getStats();
			case "bash/exec":
				return this.requireClientConnection(client).bash(String(params.command));
			case "bash/abort":
				await this.requireClientConnection(client).abortBash();
				return null;
			default:
				throw new Error(`unknown method: ${(request as { method: string }).method}`);
		}
	}
}

export async function startHarnessServer(options: HarnessServerOptions = {}): Promise<RunningHarnessServer> {
	const harness = new HarnessServer(options.token);
	return harness.start(options.port ?? 0);
}
