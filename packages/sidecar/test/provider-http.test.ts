/**
 * End to end through pi's real HTTP provider client (no fake model): a custom
 * OpenAI-compatible provider is added through the API, discovered, selected,
 * and drives a streamed turn with a tool call executed by the Rust core.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const base = fs.mkdtempSync(path.join(os.tmpdir(), "harness-http-"));
process.env.PI_CODING_AGENT_DIR = path.join(base, "agent");
process.env.HARNESS_HOME = path.join(base, "harness");
process.env.PI_OFFLINE = "1";

const { App } = await import("../src/app.ts");
const { dispatch } = await import("../src/api.ts");
const { startOpenAIMock } = await import("./fixtures/openai-mock.ts");

const mock = await startOpenAIMock();
const proj = path.join(base, "proj");
fs.mkdirSync(proj, { recursive: true });
fs.writeFileSync(path.join(proj, "notes.txt"), "remember the milk\n");
const app = await App.create({ offline: true, storeFile: path.join(base, "state.json") });
const call = (m: string, p: any = {}) => dispatch(app, m, p) as Promise<any>;
after(async () => {
  await app.dispose();
  await mock.close();
});

test("custom OpenAI-compatible provider: discover, add, select, stream a tool-using turn", async () => {
  await app.openProject(proj);
  const found = await call("providers.discover", { baseUrl: mock.url });
  assert.deepEqual(found.models, [{ id: "mock-gpt" }]);
  const models = await call("providers.addCustom", { id: "local-llm", name: "Local LLM", baseUrl: mock.url, api: "openai-completions", apiKey: "sk-local-test", models: [{ id: "mock-gpt", contextWindow: 32000 }] });
  assert.ok(models.models.some((m: any) => m.provider === "local-llm" && m.available));
  const st = await call("model.set", { provider: "local-llm", id: "mock-gpt" });
  assert.equal(st.model.id, "mock-gpt");

  const events: any[] = [];
  const idle = new Promise<void>((resolve) => {
    const off = app.subscribe((e: any) => {
      events.push(e);
      if (e.t === "idle") (off(), resolve());
    });
  });
  await call("prompt", { text: "What does notes.txt say?" });
  await idle;

  const deltas = events.filter((e) => e.t === "delta").map((e) => e.d).join("");
  assert.match(deltas, /The file says: remember the milk/);
  const tool = events.find((e) => e.t === "tool_end" && e.name === "read");
  assert.ok(tool && !tool.isError, "read tool ran");
  assert.match(tool.text, /remember the milk/);
  assert.equal(mock.requests.length, 2);
  assert.equal(mock.requests[0].auth, "Bearer sk-local-test");
  assert.equal(mock.requests[0].body.stream, true);
  assert.ok(mock.requests[0].body.tools.some((t: any) => t.function?.name === "read"));
  const final = events.filter((e) => e.t === "a_end").pop();
  assert.equal(final.msg.usage.output, 7);
});
