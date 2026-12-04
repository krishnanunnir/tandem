/**
 * End-to-end tests: the real pi agent runtime, real tools, a scripted fake
 * model, and the HTTP/SSE server.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

const base = fs.mkdtempSync(path.join(os.tmpdir(), "harness-host-"));
process.env.PI_CODING_AGENT_DIR = path.join(base, "agent");
process.env.HARNESS_HOME = path.join(base, "harness");
process.env.PI_OFFLINE = "1";

const { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } = await import("@earendil-works/pi-ai");
const { Host } = await import("../src/host.ts");
const { createServer } = await import("../src/server.ts");

let faux: any;
let host: any;
const proj = path.join(base, "proj");

function setup(rt: any) {
  faux = fauxProvider({ provider: "test", models: [{ id: "m1", reasoning: true }], tokensPerSecond: 1e6 });
  rt.registerNativeProvider(faux.provider);
  return { provider: "test", id: "m1" };
}

function collect() {
  const events: any[] = [];
  const off = host.subscribe((e: any) => events.push(e));
  return { events, off };
}

/** Send a prompt and resolve once the agent reports it is idle again. */
function run(text: string) {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => (off(), reject(new Error("timed out waiting for idle"))), 10_000);
    const off = host.subscribe((e: any) => {
      if (e.t === "idle") (clearTimeout(timer), off(), setImmediate(resolve));
    });
    host.prompt(text).catch(reject);
  });
}

before(async () => {
  fs.mkdirSync(proj, { recursive: true });
  fs.writeFileSync(path.join(proj, "a.txt"), "hello\nworld\n");
  host = await Host.create({ cwd: proj, offline: true, setupModels: setup });
});
after(async () => host?.dispose());

test("streams text and runs read-only tools without asking", async () => {
  faux.setResponses([
    fauxAssistantMessage([fauxText("Looking."), fauxToolCall("read", { path: "a.txt" }), fauxToolCall("ls", {})], { stopReason: "toolUse" }),
    fauxAssistantMessage("It says **hello**."),
  ]);
  const { events, off } = collect();
  await run("what is in a.txt?");
  off();
  const types = events.map((e) => e.t);
  assert.ok(types.includes("busy"));
  assert.ok(types.includes("delta"));
  assert.equal(events.filter((e) => e.t === "tool_end" && !e.isError).length, 2);
  assert.ok(!types.includes("approval"));
  const read = events.find((e) => e.t === "tool_end" && e.name === "read");
  assert.match(read.text, /hello/);
  assert.ok(types.includes("idle"));
});

test("asks before writing; approval lets the write happen", async () => {
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("write", { path: "b.txt", content: "new\n" })], { stopReason: "toolUse" }),
    fauxAssistantMessage("Written."),
  ]);
  const { events, off } = collect();
  const unsub = host.subscribe((e: any) => e.t === "approval" && setImmediate(() => host.approve(e.req.id, { allow: true })));
  await run("write b");
  off(); unsub();
  assert.equal(events.filter((e) => e.t === "approval").length, 1);
  assert.equal(fs.readFileSync(path.join(proj, "b.txt"), "utf8"), "new\n");
});

test("denying a command blocks it and tells the model why", async () => {
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("bash", { command: "touch should-not-exist" })], { stopReason: "toolUse" }),
    (ctx: any) => {
      const last = ctx.messages[ctx.messages.length - 1];
      return fauxAssistantMessage(`saw: ${JSON.stringify(last.content)}`);
    },
  ]);
  const { events, off } = collect();
  const unsub = host.subscribe((e: any) => e.t === "approval" && setImmediate(() => host.approve(e.req.id, { allow: false, feedback: "not now" })));
  await run("touch it");
  off(); unsub();
  assert.equal(fs.existsSync(path.join(proj, "should-not-exist")), false);
  const end = events.find((e) => e.t === "tool_end");
  assert.equal(end.isError, true);
  const final = events.filter((e) => e.t === "a_end").pop();
  assert.match(JSON.stringify(final.msg.blocks), /not now/);
});

test("plan mode refuses edits without asking", async () => {
  host.setMode("plan");
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("edit", { path: "a.txt", edits: [{ oldText: "hello", newText: "bye" }] })], { stopReason: "toolUse" }),
    fauxAssistantMessage("Here is my plan: 1. change hello"),
  ]);
  const { events, off } = collect();
  await run("change it");
  off();
  host.setMode("ask");
  assert.ok(!events.some((e) => e.t === "approval"));
  assert.match(fs.readFileSync(path.join(proj, "a.txt"), "utf8"), /hello/);
  assert.match(events.find((e) => e.t === "tool_end").text, /Plan mode/);
});

test("edit results carry a patch for the diff view", async () => {
  host.setMode("acceptEdits");
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("edit", { path: "a.txt", edits: [{ oldText: "world", newText: "there" }] })], { stopReason: "toolUse" }),
    fauxAssistantMessage("done"),
  ]);
  const { events, off } = collect();
  await run("edit");
  off();
  host.setMode("ask");
  const end = events.find((e) => e.t === "tool_end");
  assert.equal(end.isError, false);
  assert.match(end.details.patch, /-world\n\+there/);
});

test("snapshot pairs tool calls with results; sessions list, new, open, fork", async () => {
  const snap = host.snapshot();
  const roles = snap.messages.map((m: any) => m.role);
  assert.ok(roles.includes("user") && roles.includes("assistant") && roles.includes("toolResult"));
  const firstFile = host.state().sessionFile;

  await host.newSession();
  assert.equal(host.snapshot().messages.length, 0);
  assert.notEqual(host.state().sessionFile, firstFile);

  const list = await host.listSessions();
  assert.ok(list.some((s: any) => s.path === firstFile));
  // A page holds the newest files only and says whether more exist.
  const page = await host.listSessionsPage("", 1);
  assert.equal(page.sessions.length, 1);
  assert.equal(page.more, list.length > 1);
  assert.equal(host.sessionFile(firstFile), firstFile);
  // A search page reads only the newest `limit` files.
  const miss = await host.listSessionsPage("no-such-text-anywhere", 1);
  assert.deepEqual(miss.sessions, []);
  assert.equal(miss.more, list.length > 1);
  // The parse cache keeps no session text (#20); a search still reads it.
  assert.ok([...(host as any).sessionCache.values()].every((c: any) => !("allMessagesText" in c.info)));
  const first = list.find((s: any) => s.path === firstFile);
  const hit = await host.listSessionsPage(first.title.slice(0, 6));
  assert.ok(hit.sessions.some((s: any) => s.path === firstFile));
  assert.ok([...(host as any).sessionCache.values()].every((c: any) => !("allMessagesText" in c.info)));
  await assert.rejects(host.openSession("/etc/passwd"), /unknown session/);

  await host.openSession(firstFile);
  assert.equal(host.state().sessionFile, firstFile);
  assert.ok(host.snapshot().messages.length > 5);

  const points = host.forkPoints();
  assert.ok(points.length >= 3);
  const text = await host.fork(points[1].entryId);
  assert.equal(typeof text, "string");
  assert.notEqual(host.state().sessionFile, firstFile);
});

test("server: host check, token, call API and SSE stream", async () => {
  const { App } = await import("../src/app.ts");
  const app = await App.create({ offline: true, setupModels: (rt: any) => { rt.registerNativeProvider(faux.provider); return { provider: "test", id: "m1" }; }, storeFile: path.join(base, "state.json") });
  await app.openProject(proj);
  const srv = createServer(app, { port: 0, token: "t0k3n" });
  const port = await srv.listen();
  const url = `http://127.0.0.1:${port}`;
  const H = { "x-harness-token": "t0k3n", "content-type": "application/json" };
  const call = async (method: string, params: any = {}) => {
    const r = await fetch(url + "/api/call", { method: "POST", headers: H, body: JSON.stringify({ method, params }) });
    return { status: r.status, body: await r.json() };
  };
  try {
    const page = await fetch(url + "/");
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);

    assert.equal((await fetch(url + "/api/call", { method: "POST", body: "{}" })).status, 401);
    const evilStatus = await new Promise<number>((resolve, reject) => {
      http.get({ host: "127.0.0.1", port, path: "/", headers: { host: "evil.example" } }, (res) => { res.resume(); resolve(res.statusCode!); }).on("error", reject);
    });
    assert.equal(evilStatus, 403);

    const st = await call("state");
    assert.equal(st.status, 200);
    assert.equal(st.body.result.model.id, "m1");
    assert.equal((await call("mode.set", { mode: "nope" })).status, 400);
    assert.equal((await call("does.not.exist")).status, 404);
    assert.equal((await fetch(url + "/api/call", { method: "POST", headers: { "x-harness-token": "t0k3n" }, body: "{}" })).status, 415);
    const nullBody = await fetch(url + "/api/call", { method: "POST", headers: H, body: "null" });
    assert.deepEqual([nullBody.status, (await nullBody.json()).error], [400, "body must be a JSON object"]);
    assert.equal((await call("state", { projectId: "nope" })).status, 404);
    assert.equal((await fetch(url + "/%E0%A4%A")).status, 200);
    assert.equal((await fetch(url + "/", { method: "HEAD" })).status, 200);
    const big = await fetch(url + "/api/call", { method: "POST", headers: H, body: "x".repeat((32 << 20) + 1) });
    assert.equal(big.status, 413);

    const ac = new AbortController();
    const stream = await fetch(url + "/api/stream?token=t0k3n", { signal: ac.signal });
    const reader = stream.body!.getReader();
    faux.setResponses([fauxAssistantMessage("streamed reply")]);
    assert.equal((await call("prompt", { text: "hi" })).status, 200);
    let buf = "";
    const deadline = Date.now() + 5000;
    while (!buf.includes('"t":"idle"') && Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += new TextDecoder().decode(value);
    }
    ac.abort();
    assert.match(buf, /"t":"hello"/);
    assert.match(buf, /streamed/);
    assert.match(buf, /"p":"[0-9a-f]{12}"/);
  } finally {
    await srv.close();
    await app.dispose();
  }
});

test("a second prompt sent immediately is queued, not started twice", async () => {
  faux.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("second")]);
  const { events, off } = collect();
  const done = run("one");
  const status = await host.prompt("two");
  await done;
  // The queued follow-up runs after the first turn; wait for it as well.
  if (!events.filter((e) => e.t === "a_end").some((e) => /second/.test(JSON.stringify(e.msg)))) {
    await new Promise<void>((r) => { const u = host.subscribe((e: any) => e.t === "idle" && (u(), r())); });
  }
  off();
  assert.equal(status, "queued");
  assert.ok(!events.some((e) => e.t === "error"));
  const texts = events.filter((e) => e.t === "a_end").map((e) => JSON.stringify(e.msg.blocks));
  assert.ok(texts.some((t) => /first/.test(t)) && texts.some((t) => /second/.test(t)));
});

test("user shell commands (!cmd / !!cmd) stream, persist and respect excludeFromContext", async () => {
  const { events, off } = collect();
  const waitEnd = (id: string) =>
    new Promise<any>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("no bash_end")), 10_000);
      const tick = () => {
        const e = events.find((x) => x.t === "bash_end" && x.id === id);
        if (e) (clearTimeout(t), resolve(e));
        else setTimeout(tick, 20);
      };
      tick();
    });
  const a = host.bash("echo one && echo two");
  const endA = await waitEnd(a.id);
  assert.equal(endA.exitCode, 0);
  assert.match(endA.output, /one\s+two/);
  assert.ok(events.some((e) => e.t === "bash_start" && e.id === a.id && e.command === "echo one && echo two"));
  assert.ok(events.some((e) => e.t === "bash_delta" && e.id === a.id));
  const b = host.bash("exit 4", true);
  assert.equal((await waitEnd(b.id)).exitCode, 4);
  off();
  const bash = host.snapshot().messages.filter((m: any) => m.role === "bash");
  assert.deepEqual(bash.slice(-2).map((m: any) => [m.command, m.excluded]), [["echo one && echo two", false], ["exit 4", true]]);
  // Only the first one reaches the model's context.
  const ctx = JSON.stringify(host.session.agent.state.messages.filter((m: any) => m.role === "bashExecution" && !m.excludeFromContext).map((m: any) => m.command));
  assert.match(ctx, /echo one/);
  assert.doesNotMatch(ctx, /exit 4/);
});

test("names an unnamed session itself after its first reply, in 4-5 crisp words", async () => {
  const { cleanTitle, fallbackTitle } = await import("../src/host.ts");
  // cleanTitle: strips <think>, prefixes, quotes, trailing punctuation, and clips cleanly to <= 5 words without dangling connectors.
  assert.equal(cleanTitle('Title: "Fix the login bug."\nmore'), "Fix the login bug");
  assert.equal(cleanTitle('**Session title:** "Refactor auth token refresh flow now."'), "Refactor auth token refresh flow");
  assert.equal(cleanTitle("<think>Let me think about a good title</think>\nFix sidebar session naming."), "Fix sidebar session naming");
  assert.equal(cleanTitle("<think>ran out of tokens while thinking"), "");
  assert.equal(cleanTitle("Fix the login redirect after OAuth sign in"), "Fix the login redirect");
  assert.equal(cleanTitle("1. Add dark mode contrast fixes!"), "Add dark mode contrast fixes");
  // fallbackTitle: turns full user sentences into <= 5 crisp words, strips filler openers and "(no messages)".
  assert.equal(fallbackTitle("(no messages)"), "");
  assert.equal(fallbackTitle("Please help me fix the login redirect bug after OAuth sign in"), "Fix the login redirect bug");
  assert.equal(fallbackTitle("Go through the repo and make it super easy to use and clean and fast"), "Go through the repo");
  assert.equal(fallbackTitle("/deploy staging"), "/deploy staging");

  await host.newSession();
  const { events, off } = collect();
  faux.setResponses([
    fauxAssistantMessage("Done."),
    fauxAssistantMessage("<think>Thinking...</think>\nFix OAuth login redirect."),
  ]);
  const named = new Promise<void>((resolve) => {
    const u = host.subscribe(() => host.state().name && (u(), resolve()));
  });
  await run("please fix the login redirect");
  await named;
  off();
  assert.equal(host.state().name, "Fix OAuth login redirect");
  assert.ok(events.some((e) => e.t === "sessions_changed"), "auto-naming must notify the sidebar via sessions_changed");
});

test("auto-naming retries on a later turn if the first attempt failed or returned empty", async () => {
  await host.newSession();
  // Turn 1 succeeds, autoName #1 returns only a <think> block (empty title) -> does not lock out forever.
  faux.setResponses([
    fauxAssistantMessage("First reply."),
    fauxAssistantMessage("<think>still thinking"),
    fauxAssistantMessage("Second reply."),
    fauxAssistantMessage("Optimize Rust sandbox writes"),
  ]);
  await run("optimize rust sandbox writes");
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(host.state().name, undefined);

  const named = new Promise<void>((resolve) => {
    const u = host.subscribe(() => host.state().name && (u(), resolve()));
  });
  await run("also benchmark it");
  await named;
  assert.equal(host.state().name, "Optimize Rust sandbox writes");
});

test("demo model names sessions in 4-5 words instead of replying with the demo script", async () => {
  const { installDemo } = await import("../src/demo.ts");
  const demoHost = await Host.create({
    cwd: proj,
    agentDir: host.agentDir,
    offline: true,
    ephemeral: true,
    useCore: false,
    setupModels: (rt) => installDemo(rt, { tokensPerSecond: 100_000 }),
  });
  try {
    const named = new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("demo session was not auto-named")), 5000);
      const u = demoHost.subscribe(() => {
        if (demoHost.state().name) {
          clearTimeout(t);
          u();
          resolve();
        }
      });
    });
    const idle = new Promise<void>((resolve) => {
      const u = demoHost.subscribe((e) => e.t === "idle" && (u(), resolve()));
    });
    await demoHost.prompt("hello there, please explain this repository and make it super fast");
    await idle;
    await named;
    const title = demoHost.state().name!;
    assert.ok(title.split(/\s+/).length <= 5, `expected <= 5 words, got "${title}"`);
    assert.doesNotMatch(title, /I'll start by getting/i);
  } finally {
    await demoHost.dispose();
  }
});

test("pushWireEvent coalesces consecutive streaming deltas for the same block", async () => {
  const { pushWireEvent } = await import("../src/rpc.ts");
  const q: any[] = [];
  pushWireEvent(q, { t: "delta", p: "a", id: "m1", i: 0, k: "text", d: "Hel" });
  pushWireEvent(q, { t: "delta", p: "a", id: "m1", i: 0, k: "text", d: "lo " });
  pushWireEvent(q, { t: "delta", p: "a", id: "m1", i: 0, k: "text", d: "world" });
  pushWireEvent(q, { t: "delta", p: "a", id: "m1", i: 1, k: "text", d: "!" });
  pushWireEvent(q, { t: "idle", p: "a" });
  assert.deepEqual(q, [
    { t: "delta", p: "a", id: "m1", i: 0, k: "text", d: "Hello world" },
    { t: "delta", p: "a", id: "m1", i: 1, k: "text", d: "!" },
    { t: "idle", p: "a" },
  ]);
});

test("@-mention search reuses the file list until a tool call ends (#22)", async () => {
  assert.ok((await host.files("a.txt")).includes("a.txt"));
  fs.writeFileSync(path.join(proj, "zz-new.txt"), "");
  assert.ok(!(await host.files("zz-new")).includes("zz-new.txt"), "a burst of keystrokes shares one listing");
  faux.setResponses([fauxAssistantMessage([fauxToolCall("ls", {})], { stopReason: "toolUse" }), fauxAssistantMessage("ok")]);
  await run("list the files");
  assert.ok((await host.files("zz-new")).includes("zz-new.txt"), "a tool call refreshes it");
});
