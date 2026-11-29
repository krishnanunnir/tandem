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
