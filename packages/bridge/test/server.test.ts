import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { startHarnessServer, type RunningHarnessServer } from "../src/index.js";

let server: RunningHarnessServer;
let ws: WebSocket;

function request(id: string, method: string, params?: Record<string, unknown>): Promise<{ ok: boolean; result?: unknown; error?: { message: string } }> {
	return new Promise((resolve, reject) => {
		const payload = JSON.stringify({ id, method, ...(params ? { params } : {}) });
		const timeout = setTimeout(() => reject(new Error(`timeout waiting for ${method}`)), 30000);
		const onMessage = (ev: MessageEvent) => {
			const parsed = JSON.parse(String(ev.data));
			if (parsed.id === id) {
				clearTimeout(timeout);
				ws.removeEventListener("message", onMessage);
				resolve(parsed);
			}
		};
		ws.addEventListener("message", onMessage);
		ws.send(payload);
	});
}

beforeAll(async () => {
	server = await startHarnessServer({ port: 0 });
	ws = new WebSocket(`ws://127.0.0.1:${server.port}/?token=${server.token}`);
	await new Promise((resolve, reject) => {
		ws.addEventListener("open", resolve, { once: true });
		ws.addEventListener("error", reject, { once: true });
	});
});

afterAll(async () => {
	ws?.close();
	await server?.close();
});

describe("auth", () => {
	test("rejects bad token", async () => {
		const bad = new WebSocket(`ws://127.0.0.1:${server.port}/?token=wrong`);
		const closed = new Promise<number>((resolve) => {
			bad.addEventListener("close", (ev) => resolve((ev as CloseEvent).code), { once: true });
		});
		expect(await closed).toBe(4401);
	});
});

describe("protocol", () => {
	test("hello", async () => {
		const res = await request("1", "hello");
		expect(res.ok).toBe(true);
	});

	test("workspace/open returns state with model", async () => {
		const res = await request("2", "workspace/open", { cwd: import.meta.dir });
		expect(res.ok).toBe(true);
		const state = res.result as { workspace: string; sessionId: string; model?: { provider: string; id: string } };
		expect(state.workspace).toBe(import.meta.dir);
		expect(state.model?.id).toBeTruthy();
	});

	test("model/list returns models", async () => {
		const res = await request("3", "model/list");
		expect(res.ok).toBe(true);
		const models = res.result as { provider: string; id: string }[];
		expect(models.length).toBeGreaterThan(0);
	});

	test("state/get matches workspace", async () => {
		const res = await request("4", "state/get");
		expect(res.ok).toBe(true);
		expect((res.result as { workspace: string }).workspace).toBe(import.meta.dir);
	});

	test("session/new creates fresh session", async () => {
		const before = await request("5", "state/get");
		const res = await request("6", "session/new");
		expect(res.ok).toBe(true);
		const after = res.result as { sessionId: string };
		const prev = (before.result as { sessionId: string }).sessionId;
		expect(after.sessionId).not.toBe(prev);
	});

	test("messages/get returns array", async () => {
		const res = await request("7", "messages/get");
		expect(res.ok).toBe(true);
		expect(Array.isArray(res.result)).toBe(true);
	});

	test("session/list returns array", async () => {
		const res = await request("8", "session/list");
		expect(res.ok).toBe(true);
		expect(Array.isArray(res.result)).toBe(true);
	});

	test("unknown method fails gracefully", async () => {
		const res = await request("9", "bogus/method");
		expect(res.ok).toBe(false);
		expect(res.error?.message).toContain("unknown method");
	});

	test("agent/abort succeeds when idle", async () => {
		const res = await request("10", "agent/abort");
		expect(res.ok).toBe(true);
	});

	test("bash/exec runs command", async () => {
		const res = await request("11", "bash/exec", { command: "echo harness-test" });
		expect(res.ok).toBe(true);
		const result = res.result as { stdout?: string; output?: string };
		const text = JSON.stringify(result ?? "");
		expect(text).toContain("harness-test");
	});
});
