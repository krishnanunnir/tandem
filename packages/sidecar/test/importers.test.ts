/**
 * Session import: scan a fake HOME holding Claude Code, Codex and OpenCode
 * fixtures, import into pi sessions, and read them back with pi's
 * SessionManager. Also continues an imported session with pi's runtime.
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const base = fs.mkdtempSync(path.join(os.tmpdir(), "harness-import-"));
process.env.PI_CODING_AGENT_DIR = path.join(base, "agent");
process.env.HARNESS_HOME = path.join(base, "harness");
process.env.PI_OFFLINE = "1";
for (const k of ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "XDG_DATA_HOME"]) delete process.env[k];

const home = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "importers", "home");
const { SessionManager } = await import("@earendil-works/pi-coding-agent");
const { fauxAssistantMessage, fauxProvider } = await import("@earendil-works/pi-ai");
const { importExternalSession, scanExternalSessions } = await import("../src/importers/index.ts");
const { mapTool, Transcript } = await import("../src/importers/common.ts");
const { dispatch } = await import("../src/api.ts");
const { Host } = await import("../src/host.ts");

const proj = path.join(base, "proj");
fs.mkdirSync(proj, { recursive: true });

function fixtureDigest() {
  const h = crypto.createHash("sha256");
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else h.update(p).update(fs.readFileSync(p)).update(String(fs.statSync(p).mtimeMs));
    }
  };
  walk(home);
  return h.digest("hex");
}
const digestBefore = fixtureDigest();
after(() => {
  assert.equal(fixtureDigest(), digestBefore, "source files must never be modified");
  fs.rmSync(base, { recursive: true, force: true });
});

async function scanned(source: string, cwd?: string) {
  const list = await scanExternalSessions({ home });
  const item = list.find((s: any) => s.source === source && (!cwd || s.cwd === cwd));
  assert.ok(item, `${source} session found`);
  return item!;
}

function open(file: string) {
  const sm = SessionManager.open(file);
  const messages = sm.buildSessionContext().messages as any[];
  return { sm, messages, roles: messages.map((m) => m.role) };
}

const blocks = (m: any) => m.content.map((b: any) => b.type);
const calls = (m: any) => m.content.filter((b: any) => b.type === "toolCall");
const text = (m: any) => (typeof m.content === "string" ? m.content : m.content.map((b: any) => b.text ?? "").join(""));

test("scan lists every source, newest first, without sub-agent sessions", async () => {
  const list = await scanExternalSessions({ home });
  assert.deepEqual(
    list.map((s: any) => [s.source, s.cwd]),
    [
      ["claude-code", "/work/demo-app"],
      ["codex", "/work/api-server"],
      ["opencode", "/work/web-ui"],
      ["codex", "/work/legacy-tool"],
    ],
  );
  for (let i = 1; i < list.length; i++) assert.ok(list[i - 1].modified >= list[i].modified);
  assert.equal(list[0].title, "Add --verbose flag to CLI");
  assert.equal(list[1].title, "Why does `npm test` fail on CI but not locally?");
  assert.equal(list[2].title, "Fix flaky date picker test");
  assert.ok(list.every((s: any) => s.imported === false && s.messages > 0));
  assert.equal(list[0].messages, 4); // 1 user prompt + 3 assistant messages (chunks merged, noise dropped)
  const only = await scanExternalSessions({ home, cwd: "/work/api-server" });
  assert.deepEqual(only.map((s: any) => s.source), ["codex"]);
});

test("Claude Code: active branch, merged chunks, tool results, mapped tools, timestamps", async () => {
  const item = await scanned("claude-code");
  const res = await importExternalSession(item, { cwd: proj, home });
  assert.equal(res.title, "Imported · Add --verbose flag to CLI");
  const { sm, messages, roles } = open(res.path);
  assert.equal(sm.getSessionName(), "Imported · Add --verbose flag to CLI");
  assert.equal(sm.getHeader()!.cwd, proj);
  assert.deepEqual(roles, ["user", "assistant", "toolResult", "assistant", "toolResult", "toolResult", "assistant"]);

  assert.equal(messages[0].content, "Add a --verbose flag to the CLI and run the tests");
  assert.equal(messages[0].timestamp, Date.parse("2026-10-02T09:00:05.000Z"));

  const a1 = messages[1];
  assert.deepEqual(blocks(a1), ["thinking", "text", "toolCall"]);
  assert.equal(a1.provider, "imported");
  assert.equal(a1.model, "claude-sonnet-4-5-20250929");
  assert.equal(a1.api, "anthropic-messages");
  assert.equal(a1.stopReason, "toolUse");
  assert.equal(a1.usage.input, 1200);
  assert.equal(a1.usage.cacheWrite, 3000);
  assert.equal(a1.timestamp, Date.parse("2026-10-02T09:00:08.000Z"));
  assert.deepEqual(calls(a1)[0], { type: "toolCall", id: "toolu_01A", name: "read", arguments: { path: "/work/demo-app/src/cli.ts" } });

  assert.equal(messages[2].toolCallId, "toolu_01A");
  assert.equal(messages[2].toolName, "read");
  assert.match(text(messages[2]), /parseArgs/);

  const a2 = calls(messages[3]);
  assert.equal(a2[0].name, "edit");
  assert.deepEqual(a2[0].arguments, { path: "/work/demo-app/src/cli.ts", edits: [{ oldText: 'help: { type: "boolean" } }', newText: 'help: { type: "boolean" }, verbose: { type: "boolean", short: "v" } }' }] });
  assert.deepEqual(a2[1], { type: "toolCall", id: "toolu_03C", name: "bash", arguments: { command: "npm test", timeout: 120 } });
  assert.equal(messages[4].isError, false);
  assert.equal(messages[5].toolName, "bash");
  assert.equal(messages[5].isError, true);

  assert.equal(messages[6].stopReason, "stop");
  assert.match(text(messages[6]), /Added `--verbose`/);

  const all = JSON.stringify(messages);
  for (const noise of ["OLD BRANCH", "SIDECHAIN", "Caveat:", "<command-name>", "local-command-stdout", "Request interrupted"]) assert.ok(!all.includes(noise), `skips ${noise}`);

  const meta = sm.getEntries().find((e: any) => e.type === "custom") as any;
  assert.equal(meta.customType, "harness.import");
  assert.equal(meta.data.source, "claude-code");
  assert.equal(meta.data.sourcePath, item.path);
  assert.equal(meta.data.sourceCwd, "/work/demo-app");

  // Harness lists it like any other pi session for the project.
  const listed = await SessionManager.list(proj);
  assert.ok(listed.some((s: any) => s.path === res.path && s.name === res.title));
});

test("Codex: injected context skipped, reasoning, shell and apply_patch calls", async () => {
  const item = await scanned("codex", "/work/api-server");
  const res = await importExternalSession(item, { cwd: proj, home });
  const { sm, messages, roles } = open(res.path);
  assert.equal(sm.getSessionName(), "Imported · Why does `npm test` fail on CI but not locally?");
  assert.deepEqual(roles, ["user", "assistant", "toolResult", "assistant", "toolResult", "assistant"]);
  assert.equal(messages[0].content, "Why does `npm test` fail on CI but not locally?");
  assert.ok(!JSON.stringify(messages).includes("environment_context"));
  assert.ok(!JSON.stringify(messages).includes("user_instructions"));

  assert.deepEqual(blocks(messages[1]), ["thinking", "toolCall"]);
  assert.equal(messages[1].model, "gpt-5-codex");
  assert.equal(messages[1].api, "openai-responses");
  assert.deepEqual(calls(messages[1])[0].arguments, { command: "TZ=UTC npm test", timeout: 120 });
  assert.equal(calls(messages[1])[0].name, "bash");
  assert.equal(messages[2].isError, true);
  assert.match(text(messages[2]), /FAIL test\/dates/);

  assert.equal(calls(messages[3])[0].name, "apply_patch");
  assert.match(calls(messages[3])[0].arguments.input, /Begin Patch/);
  assert.equal(messages[4].isError, false);
  assert.match(text(messages[4]), /Success/);

  assert.deepEqual(blocks(messages[5]), ["text"]);
  assert.equal(messages[5].timestamp, Date.parse("2026-09-14T16:12:30.000Z"));
});

test("Codex: older rollout shape (bare meta line, unwrapped items, local_shell_call)", async () => {
  const item = await scanned("codex", "/work/legacy-tool");
  const res = await importExternalSession(item, { cwd: proj, home });
  const { messages, roles } = open(res.path);
  assert.deepEqual(roles, ["user", "assistant", "toolResult", "assistant"]);
  assert.deepEqual(calls(messages[1])[0].arguments, { command: "ls -la", timeout: 10 });
  assert.match(text(messages[2]), /README/);
});

test("OpenCode: steps become assistant turns with their tool results", async () => {
  const item = await scanned("opencode");
  const res = await importExternalSession(item, { cwd: proj, home });
  const { sm, messages, roles } = open(res.path);
  assert.equal(sm.getSessionName(), "Imported · Fix flaky date picker test");
  assert.deepEqual(roles, ["user", "assistant", "toolResult", "toolResult", "assistant", "toolResult", "assistant"]);
  assert.equal(messages[0].content, "The date picker test fails randomly. Can you fix it?"); // synthetic part skipped
  assert.deepEqual(blocks(messages[1]), ["thinking", "text", "toolCall", "toolCall"]);
  assert.equal(messages[1].model, "claude-sonnet-4-5");
  assert.equal(messages[1].usage.cacheRead, 8000);
  assert.deepEqual(calls(messages[1]).map((c: any) => [c.name, c.arguments]), [
    ["read", { path: "/work/web-ui/src/DatePicker.test.tsx" }],
    ["bash", { command: "npx vitest run src/DatePicker.test.tsx" }],
  ]);
  assert.equal(messages[2].isError, false);
  assert.equal(messages[3].isError, true);
  assert.match(text(messages[3]), /exited with code 1/);
  assert.deepEqual(calls(messages[4])[0].arguments, { path: "/work/web-ui/src/DatePicker.test.tsx", edits: [{ oldText: "pick(new Date())", newText: "pick(new Date('2025-01-15'))" }] });
  assert.equal(messages[4].usage.input, 0); // per-message tokens counted once
  assert.match(text(messages[6]), /fixed date/);
});

test("re-import is detected and skipped", async () => {
  const before = fs.readdirSync(path.dirname((await scanned("claude-code")).importedAs ?? proj));
  const list = await scanExternalSessions({ home });
  assert.ok(list.every((s: any) => s.imported === true && typeof s.importedAs === "string"));
  const again = await importExternalSession(list[0], { cwd: proj, home });
  assert.equal(again.skipped, true);
  assert.equal(again.path, list[0].importedAs);
  assert.deepEqual(fs.readdirSync(path.dirname(again.path)), before);
});

test("an imported session continues in pi", async () => {
  const item = (await scanExternalSessions({ home })).find((s: any) => s.source === "claude-code")!;
  let seen: any;
  let faux: any;
  const host = await Host.create({
    cwd: proj,
    offline: true,
    setupModels: (rt: any) => {
      faux = fauxProvider({ provider: "test", models: [{ id: "m1" }], tokensPerSecond: 1e6 });
      rt.registerNativeProvider(faux.provider);
      return { provider: "test", id: "m1" };
    },
  });
  try {
    await host.openSession(item.importedAs);
    faux.setResponses([(ctx: any) => ((seen = ctx), fauxAssistantMessage("Sure, updating the snapshot."))]);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out")), 10_000);
      const off = host.subscribe((e: any) => e.t === "idle" && (clearTimeout(timer), off(), resolve()));
      host.prompt("yes please").catch(reject);
    });
    assert.equal(host.lastError, null);
    const roles = seen.messages.map((m: any) => m.role);
    assert.deepEqual(roles.filter((r: string) => r !== "system"), ["user", "assistant", "toolResult", "assistant", "toolResult", "toolResult", "assistant", "user"]);
    const snap = host.snapshot();
    assert.equal(snap.state.name, "Imported · Add --verbose flag to CLI");
    assert.equal(snap.messages.at(-1).role, "assistant");
  } finally {
    await host.dispose();
  }
});

test("API: import.scan flags project matches, import.run imports and emits", async () => {
  const project = path.join(base, "api-server");
  fs.mkdirSync(project);
  const events: any[] = [];
  const projects = [{ id: "p1", path: project, name: "api-server", lastOpened: 1 }];
  const app: any = { store: { data: { projects } }, projects: () => projects, emit: (e: any) => events.push(e) };
  const prevHome = process.env.HOME;
  process.env.HOME = home;
  try {
    const list: any = await dispatch(app, "import.scan", { projectId: "p1" });
    assert.equal(list.length, 4);
    assert.deepEqual(list.map((s: any) => s.matchesProject), [false, false, false, false]);
    // A project at a source session's folder gets its sessions first, still returning all.
    projects.push({ id: "p3", path: "/work/web-ui", name: "web-ui", lastOpened: 0 });
    const matched: any = await dispatch(app, "import.scan", { projectId: "p3" });
    assert.equal(matched.length, 4);
    assert.deepEqual([matched[0].source, matched[0].matchesProject], ["opencode", true]);
    assert.ok(matched.slice(1).every((s: any) => s.matchesProject === false));

    await assert.rejects(dispatch(app, "import.run", { items: [{ source: "nope", path: "/x" }], projectId: "p1" }), /source/);
    await assert.rejects(dispatch(app, "import.run", { items: [{ source: "codex", path: "/etc/passwd" }], projectId: "p1" }), /no importable/);
    await assert.rejects(dispatch(app, "import.scan", { projectId: "missing" }), /unknown project/);

    // Already imported into another project: skipped, nothing emitted.
    const codex = list.find((s: any) => s.source === "codex" && s.cwd === "/work/api-server");
    const r1: any = await dispatch(app, "import.run", { items: [{ source: "codex", path: codex.path }], projectId: "p1" });
    assert.equal(r1.imported[0].skipped, true);
    assert.equal(events.length, 0);
  } finally {
    process.env.HOME = prevHome;
  }
});

test("API: import.run writes into the project and emits sessions_changed", async () => {
  // A fresh source tree so nothing is imported yet.
  const home2 = path.join(base, "home2");
  fs.cpSync(path.join(home, ".codex"), path.join(home2, ".codex"), { recursive: true });
  const project = path.join(base, "fresh");
  fs.mkdirSync(project);
  const events: any[] = [];
  const projects = [{ id: "p2", path: project, name: "fresh", lastOpened: 1 }];
  const app: any = { store: { data: { projects } }, projects: () => projects, emit: (e: any) => events.push(e) };
  const prevHome = process.env.HOME;
  process.env.HOME = home2;
  try {
    const list: any = await dispatch(app, "import.scan", {});
    assert.equal(list.length, 2);
    assert.ok(list.every((s: any) => !s.imported));
    const res: any = await dispatch(app, "import.run", { items: list.map((s: any) => ({ source: s.source, path: s.path })) });
    assert.equal(res.imported.length, 2);
    assert.ok(res.imported.every((r: any) => !r.skipped && r.path.startsWith(path.join(process.env.PI_CODING_AGENT_DIR!, "sessions"))));
    assert.deepEqual(events, [{ t: "sessions_changed", p: "p2" }]);
    const listed = await SessionManager.list(project);
    assert.equal(listed.length, 2);
    assert.ok(listed.every((s: any) => s.name?.startsWith("Imported · ")));
  } finally {
    process.env.HOME = prevHome;
  }
});

test("OpenCode SQLite storage (opencode.db) is read when present", async () => {
  const sqlite: any = (process as any).getBuiltinModule?.("node:sqlite");
  if (!sqlite) return;
  const home3 = path.join(base, "home3");
  const dataDir = path.join(home3, ".local", "share", "opencode");
  // The JSON copy of the same session must not be listed twice.
  fs.cpSync(path.join(home, ".local"), path.join(home3, ".local"), { recursive: true });
  const db = new sqlite.DatabaseSync(path.join(dataDir, "opencode.db"));
  db.exec(`CREATE TABLE session (id text PRIMARY KEY, project_id text, parent_id text, directory text, title text, time_created integer, time_updated integer);
    CREATE TABLE message (id text PRIMARY KEY, session_id text, time_created integer, time_updated integer, data text);
    CREATE TABLE part (id text PRIMARY KEY, message_id text, session_id text, time_created integer, time_updated integer, data text);`);
  const sid = "ses_6f1a2b3c4ffeA1b2C3d4E5f6G7";
  db.prepare("INSERT INTO session VALUES (?, 'p', NULL, '/work/db-app', 'From the database', 1763000000000, 1763000009000)").run(sid);
  db.prepare("INSERT INTO message VALUES ('msg_1', ?, 1763000000000, 1763000000000, ?)").run(sid, JSON.stringify({ role: "user", time: { created: 1763000000000 } }));
  db.prepare("INSERT INTO message VALUES ('msg_2', ?, 1763000001000, 1763000009000, ?)").run(sid, JSON.stringify({ role: "assistant", time: { created: 1763000001000 }, modelID: "gpt-5", providerID: "openai", tokens: { input: 5, output: 7, cache: { read: 0, write: 0 } }, cost: 0 }));
  db.prepare("INSERT INTO part VALUES ('prt_1', 'msg_1', ?, 0, 0, ?)").run(sid, JSON.stringify({ type: "text", text: "hello db" }));
  db.prepare("INSERT INTO part VALUES ('prt_2', 'msg_2', ?, 0, 0, ?)").run(sid, JSON.stringify({ type: "tool", callID: "c1", tool: "glob", state: { status: "completed", input: { pattern: "*.ts" }, output: "a.ts", title: "", metadata: {}, time: { start: 0, end: 1 } } }));
  db.prepare("INSERT INTO part VALUES ('prt_3', 'msg_2', ?, 0, 0, ?)").run(sid, JSON.stringify({ type: "step-start" }));
  db.prepare("INSERT INTO part VALUES ('prt_4', 'msg_2', ?, 0, 0, ?)").run(sid, JSON.stringify({ type: "text", text: "found a.ts" }));
  db.close();

  const list = await scanExternalSessions({ home: home3 });
  assert.equal(list.length, 1);
  assert.equal(list[0].path, `${path.join(dataDir, "opencode.db")}#${sid}`);
  assert.equal(list[0].title, "From the database");
  const res = await importExternalSession(list[0], { cwd: proj, home: home3 });
  const { messages, roles } = open(res.path);
  assert.deepEqual(roles, ["user", "assistant", "toolResult", "assistant"]);
  assert.deepEqual(calls(messages[1])[0], { type: "toolCall", id: "c1", name: "find", arguments: { pattern: "*.ts" } });
  assert.equal(messages[1].api, "openai-responses");
});

test("mapping helpers: tool names, giant outputs, orphan results", () => {
  assert.deepEqual(mapTool("Glob", { pattern: "**/*.ts", path: "src" }), { name: "find", arguments: { pattern: "**/*.ts", path: "src" } });
  assert.deepEqual(mapTool("LS", { path: "/a" }), { name: "ls", arguments: { path: "/a" } });
  assert.deepEqual(mapTool("Grep", { pattern: "x", "-i": true, glob: "*.md" }), { name: "grep", arguments: { pattern: "x", glob: "*.md", ignoreCase: true } });
  assert.deepEqual(mapTool("MultiEdit", { file_path: "f", edits: [{ old_string: "a", new_string: "b" }] }), { name: "edit", arguments: { path: "f", edits: [{ oldText: "a", newText: "b" }] } });
  assert.deepEqual(mapTool("WebFetch", { url: "u" }), { name: "WebFetch", arguments: { url: "u" } });
  assert.deepEqual(mapTool("exec_command", { cmd: "ls" }), { name: "bash", arguments: { command: "ls" } });

  const t = new Transcript();
  t.user("hi", 1);
  t.toolResult("nope", "orphan", false, 2); // no matching call: dropped
  t.toolCall("c1", "Bash", { command: "yes" }, { api: "x", timestamp: 3 });
  t.toolResult("c1", "y\n".repeat(100_000), false, 4);
  const out = t.finish() as any[];
  assert.deepEqual(out.map((m) => m.role), ["user", "assistant", "toolResult"]);
  assert.ok(out[2].content[0].text.length < 61_000);
  assert.match(out[2].content[0].text, /truncated/);
});
