import assert from "node:assert/strict";
import { test } from "node:test";
import { activitySummary, blocks, htmlRendersOf, isImagePath, readImagePath, viewedImagePaths } from "../src/steps.ts";

const tool = (name, extra = {}) => ({ id: name + Math.random(), name, args: {}, state: "ok", startedAt: 0, ...extra });

test("thinking and tool steps with nothing between them form one run", () => {
  const items = [
    { kind: "user", id: "u" },
    { kind: "thinking", id: "t1", done: true },
    { kind: "tools", id: "a", tools: [tool("bash")] },
    { kind: "thinking", id: "t2", done: true },
    { kind: "tools", id: "b", tools: [tool("bash"), tool("read")] },
    { kind: "text", id: "x" },
    { kind: "tools", id: "c", tools: [tool("grep")] },
  ];
  const b = blocks(items);
  assert.equal(b.length, 4);
  assert.deepEqual(b[1].map((s) => s.id), ["t1", "a", "t2", "b"]);
  assert.deepEqual(b[3].map((s) => s.id), ["c"]);
});

test("summary counts each kind of step and failures", () => {
  const r = activitySummary([
    tool("bash", { ms: 1000 }),
    tool("bash", { text: "boom\nCommand exited with code 2", ms: 500 }),
    tool("read"),
    tool("edit", { state: "fail" }),
  ]);
  assert.equal(r.text, "Ran 2 commands, read 1 file, edited 1 file");
  assert.equal(r.failed, 2);
  assert.equal(r.ms, 1500);
});

test("blocks preserves unchanged Step[] references across streaming updates", () => {
  const s1 = { kind: "thinking", id: "t1", done: true };
  const s2 = { kind: "tools", id: "g1", tools: [tool("read")] };
  const first = blocks([{ kind: "user", id: "u1" }, s1, s2, { kind: "text", id: "x1", text: "Hi" }]);
  const second = blocks([{ kind: "user", id: "u1" }, s1, s2, { kind: "text", id: "x1", text: "Hi there!" }], first);
  assert.strictEqual(second[1], first[1], "unchanged activity run reuses the exact Step[] reference");
});

test("viewedImagePaths deduplicates completed image reads and skips errors/non-images", () => {
  assert.equal(isImagePath("docs/shot.PNG"), true);
  assert.equal(isImagePath("src/app.ts"), false);
  const tools = [
    tool("read", { args: { path: "a.png" } }),
    tool("read", { args: { path: "src/index.ts" } }),
    tool("read", { args: { path: "b.webp" }, state: "fail", isError: true }),
    tool("read", { args: { path: "a.png" } }),
    tool("read", { args: { path: "c.jpg" } }),
  ];
  assert.equal(readImagePath(tools[0]), "a.png");
  assert.equal(readImagePath(tools[2]), null);
  assert.deepEqual(viewedImagePaths(tools), ["a.png", "c.jpg"]);
});

test("htmlRendersOf extracts completed html_render tool calls and activitySummary labels them", () => {
  const tools = [
    tool("html_render", { args: { title: "Chart" }, details: { htmlRenderId: "abc1234567", htmlRenderTitle: "Revenue Chart", htmlRenderHeight: 420 } }),
    tool("html_render", { state: "fail", isError: true, details: {} }),
  ];
  assert.deepEqual(htmlRendersOf(tools), [{ id: "abc1234567", title: "Revenue Chart", height: 420 }]);
  assert.equal(activitySummary([tools[0]]).text, "Rendered 1 visual");
});
