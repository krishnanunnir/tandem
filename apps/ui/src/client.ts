import type { HarnessRequest, HarnessResponse, HarnessServerEvent } from "@harness/protocol";
import { getBootstrap, type HarnessBootstrap } from "./bootstrap";

export type ConnectionStatus = "connecting" | "open" | "closed";

export class HarnessClient {
	private ws: WebSocket | null = null;
	private pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
	private nextId = 0;
	private eventHandlers = new Set<(event: HarnessServerEvent) => void>();
	private statusHandlers = new Set<(status: ConnectionStatus) => void>();
	bootstrap: HarnessBootstrap | null = null;

	get status(): ConnectionStatus {
		return this.ws ? this.ws.readyState === WebSocket.OPEN ? "open" : "closed" : "closed";
	}

	async connect(): Promise<void> {
		this.bootstrap = await getBootstrap();
		const ws = new WebSocket(`${this.bootstrap.wsUrl}/?token=${this.bootstrap.token}`);
		this.ws = ws;
		this.notifyStatus("connecting");
		ws.onopen = () => this.notifyStatus("open");
		ws.onclose = () => {
			this.notifyStatus("closed");
			for (const pending of this.pending.values()) {
				pending.reject(new Error("connection closed"));
			}
			this.pending.clear();
		};
		ws.onerror = () => this.notifyStatus("closed");
		ws.onmessage = (ev) => {
			this.handleMessage(String(ev.data));
		};
	}

	private handleMessage(raw: string): void {
		let parsed: HarnessResponse | HarnessServerEvent;
		try {
			parsed = JSON.parse(raw);
		} catch {
			return;
		}
		if ("type" in parsed) {
			for (const handler of this.eventHandlers) handler(parsed);
			return;
		}
		const response = parsed as HarnessResponse;
		const pending = this.pending.get(response.id);
		if (!pending) return;
		this.pending.delete(response.id);
		if (response.ok) pending.resolve(response.result);
		else pending.reject(new Error(response.error?.message ?? "request failed"));
	}

	request<T = unknown>(method: HarnessRequest["method"], params?: Record<string, unknown>): Promise<T> {
		return new Promise<T>((resolve, reject) => {
			if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
				reject(new Error("not connected"));
				return;
			}
			const id = String(++this.nextId);
			this.pending.set(id, {
				resolve: (v) => resolve(v as T),
				reject,
			});
			const payload: HarnessRequest = { id, method, ...(params ? { params } : {}) } as HarnessRequest;
			this.ws.send(JSON.stringify(payload));
		});
	}

	onEvent(handler: (event: HarnessServerEvent) => void): () => void {
		this.eventHandlers.add(handler);
		return () => this.eventHandlers.delete(handler);
	}

	onStatus(handler: (status: ConnectionStatus) => void): () => void {
		this.statusHandlers.add(handler);
		handler(this.status);
		return () => this.statusHandlers.delete(handler);
	}

	private notifyStatus(status: ConnectionStatus): void {
		for (const handler of this.statusHandlers) handler(status);
	}

	dispose(): void {
		this.ws?.close();
		this.ws = null;
	}
}
