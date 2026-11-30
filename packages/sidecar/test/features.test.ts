/** Goal mode, subagents, orchestrator, workspace (git/files/plan) and policy through the API. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

const base = fs.mkdtempSync(path.join(os.tmpdir(), "harness-feat-"));
process.env.PI_CODING_AGENT_DIR = path.join(base, "agent");
process.env.HARNESS_HOME = path.join(base, "harness");
process.env.PI_OFFLINE = "1";
// CI runners have no git identity; git.commit uses whatever the user's git config provides.
process.env.GIT_AUTHOR_NAME = process.env.GIT_COMMITTER_NAME = "Tandem Test";
process.env.GIT_AUTHOR_EMAIL = process.env.GIT_COMMITTER_EMAIL = "test@harness.invalid";
// Don't fall back to ambient cloud credentials on the machine running the tests.
for (const k of Object.keys(process.env)) if (/^(AWS_|AZURE_|GOOGLE_APPLICATION|ANTHROPIC_|OPENAI_)/.test(k)) delete process.env[k];

const { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } = await import("@earendil-works/pi-ai");
const { App } = await import("../src/app.ts");
const { dispatch } = await import("../src/api.ts");

const proj = path.join(base, "proj");
let app: any;
let faux: any;
const call = (method: string, params: any = {}) => dispatch(app, method, params) as Promise<any>;

function waitFor(pred: (e: any) => boolean, ms = 10_000) {
  return new Promise<any>((resolve, reject) => {
    const timer = setTimeout(() => (off(), reject(new Error("timeout"))), ms);
    const off = app.subscribe((e: any) => { if (pred(e)) { clearTimeout(timer); off(); resolve(e); } });
  });
}

before(async () => {
  fs.mkdirSync(proj, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: proj });
  // Keep LF on Windows checkouts so file contents compare exactly.
  execFileSync("git", ["config", "core.autocrlf", "false"], { cwd: proj });
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"], { cwd: proj });
  fs.writeFileSync(path.join(proj, "a.txt"), "one\n");
  app = await App.create({ offline: true, ephemeral: true, storeFile: path.join(base, "state.json"), setupModels: (rt: any) => {
    faux = fauxProvider({ provider: "test", models: [{ id: "m1" }], tokensPerSecond: 1e6 });
    rt.registerNativeProvider(faux.provider);
    return { provider: "test", id: "m1" };
  } });
  await app.openProject(proj);
});
after(async () => app?.dispose());

test("tools include subagent and goal_report; policy set/get", async () => {
  const st = await call("state");
  assert.ok(st.tools.includes("subagent") && st.tools.includes("goal_report") && st.tools.includes("grep"));
  assert.deepEqual((await call("policy.set", { tool: "bash", action: "deny" })).tools, { bash: "deny" });
  assert.deepEqual((await call("policy.set", { tool: "bash", action: null })).tools, {});
});

test("workspace: git status/diff/stage/commit, files, plan", async () => {
  let st = await call("git.status");
  assert.equal(st.branch, "main");
  assert.deepEqual(st.files.map((f: any) => [f.path, f.index]), [["a.txt", "?"]]);
  assert.match((await call("git.diff", { path: "a.txt" })).patch, /\+one/);
  st = await call("git.stage", { paths: ["a.txt"] });
  assert.equal(st.files[0].index, "A");
  st = await call("git.commit", { message: "add a" });
  assert.equal(st.files.length, 0);
  fs.writeFileSync(path.join(proj, "a.txt"), "two\n");
  // An unstaged edit is not reported as staged (porcelain v2 writes "." for the index side).
  st = await call("git.status");
  assert.deepEqual(st.files.map((f: any) => [f.path, f.index, f.worktree]), [["a.txt", " ", "M"]]);
  st = await call("git.revert", { paths: ["a.txt"] });
  assert.equal(fs.readFileSync(path.join(proj, "a.txt"), "utf8"), "one\n");
  await assert.rejects(call("files.read", { path: "../../etc/passwd" }), /outside the project/);
  assert.ok((await call("files.list")).some((e: any) => e.name === "a.txt"));
  assert.equal((await call("files.read", { path: "a.txt" })).text, "one\n");
  const saved = await call("plan.save", { markdown: "# Add retries\n1. do it" });
  assert.match(saved.path, /^\.pi\/plan\/.*add-retries\.md$/);
  assert.equal((await call("plan.list"))[0].title, "Add retries");
});

test("goal mode keeps going until goal_report marks every criterion met", async () => {
  await call("mode.set", { mode: "bypass" });
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("goal_report", { criteria: [{ index: 1, met: true }, { index: 2, met: false }] })], { stopReason: "toolUse" }),
    fauxAssistantMessage("Working on criterion 2."),
    fauxAssistantMessage([fauxToolCall("goal_report", { criteria: [{ index: 2, met: true }], note: "all done" })], { stopReason: "toolUse" }),
    fauxAssistantMessage("Goal complete."),
  ]);
  const done = waitFor((e) => e.t === "goal" && e.goal && e.goal.status !== "running");
  await call("goal.set", { objective: "Ship it", criteria: ["tests pass", "docs updated"], maxRounds: 4 });
  const ev = await done;
  assert.equal(ev.goal.status, "met");
  assert.equal(ev.goal.round, 2);
  assert.deepEqual(ev.goal.criteria.map((c: any) => c.met), [true, true]);
  await waitFor((e) => e.t === "idle").catch(() => {});
  await call("mode.set", { mode: "ask" });
});

test("subagent tool runs child sessions in parallel and returns their reports", async () => {
  await call("mode.set", { mode: "bypass" });
  // The parent asks for two subagents; each child gets the next scripted reply.
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("subagent", { tasks: [{ title: "A", task: "look at a" }, { title: "B", task: "look at b" }] })], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxText("child report one")]),
    fauxAssistantMessage([fauxText("child report two")]),
    (ctx: any) => fauxAssistantMessage(`parent saw: ${JSON.stringify(ctx.messages[ctx.messages.length - 1].content).slice(0, 300)}`),
  ]);
  const events: any[] = [];
  const off = app.subscribe((e: any) => events.push(e));
  const idle = waitFor((e) => e.t === "idle");
  await call("prompt", { text: "delegate" });
  await idle;
  off();
  const subs = events.filter((e) => e.t === "subagent");
  assert.ok(subs.some((e) => e.title === "A" && e.status === "done"));
  assert.ok(subs.some((e) => e.title === "B" && e.status === "done"));
  const final = events.filter((e) => e.t === "a_end").pop();
  assert.match(JSON.stringify(final.msg.blocks), /child report one/);
  assert.match(JSON.stringify(final.msg.blocks), /child report two/);
  await call("mode.set", { mode: "ask" });
});

test("orchestrator runs workers and reports each one", async () => {
  faux.setResponses([fauxAssistantMessage("worker 1 done"), fauxAssistantMessage("worker 2 done")]);
  const seen = new Map<string, any>();
  const finished = new Promise<void>((resolve) => {
    const off = app.subscribe((e: any) => {
      if (e.t !== "worker") return;
      seen.set(e.id, e);
      if (seen.size === 2 && [...seen.values()].every((w) => w.status === "done")) (off(), resolve());
    });
  });
  const { runId } = await call("orchestrate.start", { objective: "split work", workers: [{ title: "One", task: "t1" }, { title: "Two", task: "t2" }] });
  assert.ok(runId);
  await finished;
  assert.deepEqual([...seen.values()].map((w) => w.summary).sort(), ["worker 1 done", "worker 2 done"]);
});

test("plugins: marketplace, install bundled, enable gating, commands, assets", async () => {
  const market = await call("plugins.marketplace");
  assert.ok(market.some((m: any) => m.id === "code-review"));
  let list = await call("plugins.install", { source: "bundled:code-review" });
  const cr = list.find((p: any) => p.id === "code-review");
  assert.equal(cr.enabled, true);
  assert.equal(cr.contributes.commands[0].name, "review");
  list = await call("plugins.install", { source: "bundled:filesystem-mcp" });
  assert.equal(list.find((p: any) => p.id === "filesystem-mcp").enabled, false); // launches programs: off until enabled
  await call("plugins.install", { source: "bundled:theme-nord" });
  assert.match((await call("plugins.asset", { id: "theme-nord", kind: "theme", name: "nord" })).content, /--accent/);
  await assert.rejects(call("plugins.install", { source: "bundled:../../etc" }), /no such bundled plugin/);
  list = await call("plugins.uninstall", { id: "filesystem-mcp" });
  assert.ok(!list.some((p: any) => p.id === "filesystem-mcp"));
});

test("mcp: add, list, disable, remove in user config", async () => {
  let list = await call("mcp.add", { name: "docs", scope: "user", url: "https://example.com/mcp" });
  assert.ok(list.some((s: any) => s.name === "docs" && s.scope === "user"));
  list = await call("mcp.setEnabled", { name: "docs", scope: "user", enabled: false });
  assert.equal(list.find((s: any) => s.name === "docs").status, "disabled");
  list = await call("mcp.remove", { name: "docs", scope: "user" });
  assert.ok(!list.some((s: any) => s.name === "docs"));
  await assert.rejects(call("mcp.add", { name: "bad name!", url: "https://x" }), /letters/);
});

test("custom provider persists to models.json and its models become available", async () => {
  const res = await call("providers.addCustom", { id: "my-llm", name: "My LLM", baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", models: [{ id: "tiny", contextWindow: 8192 }] });
  assert.ok(res.models.some((m: any) => m.provider === "my-llm" && m.id === "tiny" && m.available));
  const json = JSON.parse(fs.readFileSync(path.join(base, "agent", "models.json"), "utf8"));
  assert.equal(json.providers["my-llm"].baseUrl, "http://127.0.0.1:9/v1");
  const after = await call("providers.removeCustom", { id: "my-llm" });
  assert.ok(!after.models.some((m: any) => m.provider === "my-llm"));
  await assert.rejects(call("providers.discover", { baseUrl: "http://127.0.0.1:9/v1" }), /No models found/);
});

test("LAN: pairing code exchanges for a device token; wrong codes lock out", async () => {
  const st = await call("lan.enable", { port: 0 });
  assert.equal(st.enabled, true);
  assert.match(st.code, /^\d{6}$/);
  const url = `http://127.0.0.1:${st.port}`;
  const pair = (code: string) => fetch(url + "/api/pair", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code, name: "test" }) });
  // Loopback page on the LAN server is fine, but the API needs a token.
  assert.equal((await fetch(url + "/api/call", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status, 401);
  const good = await pair(st.code);
  assert.equal(good.status, 200);
  const { token } = await good.json();
  const r = await fetch(url + "/api/call", { method: "POST", headers: { "content-type": "application/json", "x-harness-token": token }, body: JSON.stringify({ method: "projects.list" }) });
  assert.equal(r.status, 200);
  assert.equal((await pair(st.code)).status, 401); // single use
  const dev = (method: string, params: object = {}) =>
    fetch(url + "/api/call", { method: "POST", headers: { "content-type": "application/json", "x-harness-token": token }, body: JSON.stringify({ method, params }) });
  // A paired device gets a narrower API than the desktop.
  for (const m of ["state", "sessions.list", "plugins.list"]) assert.equal((await dev(m)).status, 200, m);
  for (const [m, p] of [["lan.enable", {}], ["lan.setDeviceApprovals", {}], ["settings.set", { key: "x", value: 1 }], ["mode.set", { mode: "bypass" }], ["providers.setKey", { provider: "openai", key: "k" }], ["plugins.install", { source: "bundled:theme-nord" }], ["bash", { command: "id" }], ["goal.set", {}]] as const) {
    const r = await dev(m, p);
    assert.equal(r.status, 403, m);
    assert.equal((await r.json()).code, "forbidden");
  }
  // Device token hashes and other internal settings never leave through settings.get/set.
  assert.ok(!("lan.devices" in (await call("settings.get"))));
  await assert.rejects(call("settings.set", { key: "lan.devices", value: [] }), /managed by the app/);
  // Approvals need the per-device opt-in, and never save "don't ask again" rules.
  assert.equal((await dev("approve", { id: "nope", allow: true })).status, 403);
  let status = await call("lan.status");
  assert.equal(status.devices.length, 1);
  assert.equal(status.devices[0].approvals, undefined);
  status = await call("lan.setDeviceApprovals", { id: status.devices[0].id, enabled: true });
  assert.equal(status.devices[0].approvals, true);
  assert.equal((await dev("approve", { id: "nope", allow: true, remember: "project" })).status, 403);
  assert.equal((await dev("approve", { id: "nope", allow: true })).status, 404); // past the permission gate
  await call("lan.revoke", { id: status.devices[0].id });
  const denied = await fetch(url + "/api/call", { method: "POST", headers: { "content-type": "application/json", "x-harness-token": token }, body: JSON.stringify({ method: "projects.list" }) });
  assert.equal(denied.status, 401);
  await call("lan.disable");
});

test("rename a session that is not open; sidebar sections", async () => {
  // Each App has its own model runtime: register the scripted model here too.
  const app2 = await App.create({ offline: true, storeFile: path.join(base, "state2.json"), setupModels: (rt: any) => {
    rt.registerNativeProvider(faux.provider);
    return { provider: "test", id: "m1" };
  } });
  const call2 = (method: string, params: any = {}) => dispatch(app2, method, params) as Promise<any>;
  try {
    const dir = path.join(base, "proj2");
    fs.mkdirSync(dir, { recursive: true });
    await app2.openProject(dir);
    faux.setResponses([fauxAssistantMessage("hi")]);
    const h = await app2.host();
    await new Promise<void>((resolve) => { const off = h.subscribe((e: any) => e.t === "idle" && (off(), resolve())); h.prompt("make this session non-empty"); });
    const first = (await call2("state")).sessionFile;
    await call2("session.new");
    assert.notEqual((await call2("state")).sessionFile, first);
    await call2("session.rename", { path: first, name: "Renamed elsewhere" });
    const after = (await call2("sessions.list")).find((s: any) => s.path === first);
    assert.equal(after?.name, "Renamed elsewhere");
    await assert.rejects(call2("session.rename", { path: "/etc/passwd", name: "x" }), /unknown session/);

    // Sections: create, rename, reorder, file a session, delete.
    assert.deepEqual(await call2("sections.list"), []);
    await call2("sections.create", { name: "  Bugs  " });
    let secs = await call2("sections.create", { name: "Ideas" });
    assert.deepEqual(secs.map((x: any) => x.name), ["Bugs", "Ideas"]);
    const [bugs, ideas] = secs.map((x: any) => x.id);
    await assert.rejects(call2("sections.create", { name: "   " }), /name is required/);
    secs = await call2("sections.rename", { id: ideas, name: "Later" });
    assert.equal(secs[1].name, "Later");
    secs = await call2("sections.reorder", { ids: [ideas, bugs] });
    assert.deepEqual(secs.map((x: any) => x.id), [ideas, bugs]);
    await assert.rejects(call2("sections.reorder", { ids: [ideas] }), /every section/);
    await call2("session.flags", { path: first, pinned: true });
    let list = await call2("session.flags", { path: first, section: bugs });
    let s = list.find((x: any) => x.path === first);
    assert.equal(s.section, bugs);
    assert.equal(s.pinned, true); // other flags are left alone
    await assert.rejects(call2("session.flags", { path: first, section: "nope" }), /unknown section/);
    list = await call2("session.flags", { path: first, section: null });
    assert.equal(list.find((x: any) => x.path === first).section, undefined);
    await call2("session.flags", { path: first, section: ideas });
    secs = await call2("sections.delete", { id: ideas });
    assert.deepEqual(secs.map((x: any) => x.id), [bugs]);
    s = (await call2("sessions.list")).find((x: any) => x.path === first);
    assert.equal(s.section, undefined); // back to the date groups
    app2.store.flush();
    assert.deepEqual((Object.values(JSON.parse(fs.readFileSync(path.join(base, "state2.json"), "utf8")).sections)[0] as any[]).map((x: any) => x.name), ["Bugs"]);
  } finally {
    await app2.dispose();
  }
});

test("MCP control server: token, initialize, tools/list, harness_prompt", async () => {
  const st = await call("mcpControl.enable");
  assert.match(st.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
  const cfg = JSON.parse(fs.readFileSync(st.configFile, "utf8"));
  const auth = cfg.mcpServers.harness.headers.Authorization;
  const rpc = (body: any, headers: any = { authorization: auth }) =>
    fetch(st.url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, body: JSON.stringify(body) });
  assert.equal((await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }, {})).status, 401);
  assert.equal((await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }, { authorization: auth, origin: "https://evil.example" })).status, 403);
  const init = await (await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } })).json();
  assert.equal(init.result.serverInfo.name, "harness");
  assert.equal((await rpc({ jsonrpc: "2.0", method: "notifications/initialized" })).status, 202);
  const tools = await (await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" })).json();
  assert.deepEqual(tools.result.tools.map((t: any) => t.name), ["harness_projects", "harness_prompt", "harness_status", "harness_transcript"]);
  faux.setResponses([fauxAssistantMessage("answer via mcp")]);
  const res = await (await rpc({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "harness_prompt", arguments: { text: "hello from another agent", waitSeconds: 10 } } })).json();
  assert.equal(res.result.content[0].text, "answer via mcp");
  const tr = await (await rpc({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "harness_transcript", arguments: { limit: 2 } } })).json();
  assert.match(tr.result.content[0].text, /hello from another agent/);
  await call("mcpControl.disable");
  assert.equal(fs.existsSync(st.configFile), false);
});

test("plugin services, message bus, widgets and completions", async () => {
  const list = await call("plugins.install", { source: "bundled:project-pulse" });
  const pp = list.find((p: any) => p.id === "project-pulse");
  assert.equal(pp.enabled, false); // runs a service: off until enabled
  assert.equal(pp.contributes.completions[0].trigger, "#");
  assert.equal(pp.contributes.widgets[0].id, "pulse");
  const firstTick = waitFor((e) => e.t === "bus" && e.topic === "pulse.tick", 10_000);
  await call("plugins.setEnabled", { id: "project-pulse", enabled: true });
  const tick = await firstTick;
  assert.equal(tick.data.uptime, 0);
  assert.ok((await call("services.list")).some((s: any) => s.key === "project-pulse:watcher" && s.status === "running"));
  const pong = waitFor((e) => e.t === "bus" && e.topic === "pulse.pong", 10_000);
  await call("bus.publish", { topic: "pulse.ping", data: { n: 1 } });
  assert.deepEqual((await pong).data.echo, { n: 1 });
  assert.match((await call("plugins.asset", { id: "project-pulse", kind: "widget", name: "pulse" })).content, /harness\.publish/);
  await new Promise((r) => setTimeout(r, 300));
  assert.ok((await call("services.logs", { key: "project-pulse:watcher" })).lines.some((l: string) => /watcher started/.test(l)));
  await assert.rejects(call("bus.publish", { topic: "bad topic!", data: 1 }), /invalid topic/);
  await call("plugins.setEnabled", { id: "project-pulse", enabled: false });
  assert.equal((await call("services.list")).length, 0);
});
