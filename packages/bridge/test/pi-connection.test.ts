import { describe, test, expect, afterAll } from "bun:test";
import { PiConnection } from "../src/pi-connection.js";

const conn = new PiConnection(import.meta.dir);
afterAll(() => conn.dispose());

describe("PiConnection", () => {
	test("starts pi rpc process and returns state", async () => {
		const state = await conn.getState();
		expect(state?.workspace).toBe(import.meta.dir);
		expect(state?.model?.id).toBeTruthy();
	});

	test("lists models", async () => {
		const models = await conn.listModels();
		expect(models.length).toBeGreaterThan(0);
		expect(models[0].provider).toBeTruthy();
	});

	test("creates new session", async () => {
		const before = await conn.getState();
		await conn.newSession("harness-test-session");
		const after = await conn.getState();
		expect(after?.sessionId).not.toBe(before?.sessionId);
		expect(after?.sessionName).toBe("harness-test-session");
	});
});
