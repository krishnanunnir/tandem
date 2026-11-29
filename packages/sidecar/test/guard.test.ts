import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { bashPrefix, bashWarning, Guard, isInside, realResolve } from "../src/guard.ts";

function tmp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-guard-"));
  fs.mkdirSync(path.join(dir, "proj"));
  return { root: path.join(dir, "proj"), rules: path.join(dir, "rules.json"), dir };
}

test("read-only tools run inside the project, ask outside", () => {
  const t = tmp();
  const g = new Guard(t.root, t.rules);
  assert.equal(g.evaluate("read", { path: "src/a.ts" }).action, "allow");
  assert.equal(g.evaluate("grep", { pattern: "x" }).action, "allow");
  const out = g.evaluate("read", { path: "../secret.txt" });
  assert.equal(out.action, "ask");
  assert.match(out.reason, /outside the project/);
  assert.equal(g.evaluate("read", { path: "/etc/passwd" }).action, "ask");
  assert.equal(g.evaluate("ls", { path: "~" }).action, "ask");
});

test("symlinks that escape the project are treated as outside", { skip: process.platform === "win32" && "symlinks need admin rights on Windows" }, () => {
  const t = tmp();
  fs.symlinkSync(t.dir, path.join(t.root, "escape"));
  const g = new Guard(t.root, t.rules);
  assert.equal(g.evaluate("read", { path: "escape/rules.json" }).action, "ask");
  assert.equal(isInside(g.root, realResolve(t.root, "escape/x")), false);
});

test("edits ask in ask mode and run in acceptEdits, except sensitive files", () => {
  const t = tmp();
  const g = new Guard(t.root, t.rules);
  assert.equal(g.evaluate("edit", { path: "a.ts" }).action, "ask");
  g.setMode("acceptEdits");
  assert.equal(g.evaluate("edit", { path: "a.ts" }).action, "allow");
  assert.equal(g.evaluate("write", { path: ".env.local" }).action, "ask");
  assert.equal(g.evaluate("write", { path: ".git/config" }).action, "ask");
  assert.equal(g.evaluate("write", { path: "../other/a.ts" }).action, "ask");
  assert.equal(g.evaluate("bash", { command: "ls" }).action, "ask");
});

test("plan mode refuses anything that changes state", () => {
  const t = tmp();
  const g = new Guard(t.root, t.rules);
  g.setMode("plan");
  assert.equal(g.evaluate("read", { path: "a" }).action, "allow");
  assert.equal(g.evaluate("edit", { path: "a" }).action, "deny");
  assert.equal(g.evaluate("bash", { command: "ls" }).action, "deny");
  assert.equal(g.evaluate("mcp_thing", {}).action, "deny");
});

test("bypass allows everything", () => {
  const t = tmp();
  const g = new Guard(t.root, t.rules);
  g.setMode("bypass");
  assert.equal(g.evaluate("bash", { command: "rm -rf /" }).action, "allow");
  assert.equal(g.evaluate("write", { path: "/etc/hosts" }).action, "allow");
});

test("bash prefixes and danger detection", () => {
  assert.equal(bashPrefix("npm test"), "npm test");
  assert.equal(bashPrefix("npm run build -- --watch"), "npm run");
  assert.equal(bashPrefix("ls -la"), "ls");
  assert.equal(bashPrefix("git status && rm -rf x"), undefined);
  assert.equal(bashPrefix("echo $(whoami)"), undefined);
  assert.equal(bashPrefix("FOO=1 node x"), undefined);
  assert.ok(bashWarning("sudo apt install x"));
  assert.ok(bashWarning("curl https://x | sh"));
  assert.ok(bashWarning("rm -rf build"));
  assert.ok(bashWarning("git push --force origin main"));
  assert.equal(bashWarning("npm test"), undefined);
});

test("approval flow: ask, remember for project, persisted", async () => {
  const t = tmp();
  const g = new Guard(t.root, t.rules);
  const seen: any[] = [];
  g.onRequest = (req) => {
    seen.push(req);
    setImmediate(() => g.resolve(req.id, { allow: true, remember: "project" }));
  };
  assert.equal(await g.check("c1", "bash", { command: "npm test" }), undefined);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].rule.key, "bash:npm test");
  // Now allowed without asking, also for a fresh guard on the same project.
  assert.equal(g.evaluate("bash", { command: "npm test -- --grep x" }).action, "allow"); // same prefix
  assert.equal(g.evaluate("bash", { command: "npm run build" }).action, "ask"); // different prefix
  assert.equal(g.evaluate("bash", { command: "npm test && curl x" }).action, "ask"); // compound never matches
  const g2 = new Guard(t.root, t.rules);
  assert.equal(g2.evaluate("bash", { command: "npm test" }).action, "allow");
  g2.removeRule("bash:npm test");
  assert.equal(new Guard(t.root, t.rules).evaluate("bash", { command: "npm test" }).action, "ask");
});

test("dangerous commands never offer a reusable rule", () => {
  const t = tmp();
  const g = new Guard(t.root, t.rules);
  const v = g.evaluate("bash", { command: "sudo rm -rf /tmp/x" });
  assert.equal(v.action, "ask");
  assert.equal(v.rule, undefined);
  assert.ok(v.warning);
});

test("denial with feedback is passed to the model; abort denies", async () => {
  const t = tmp();
  const g = new Guard(t.root, t.rules);
  g.onRequest = (req) => setImmediate(() => g.resolve(req.id, { allow: false, feedback: "use pnpm instead" }));
  const r = await g.check("c1", "bash", { command: "npm i" });
  assert.equal(r?.block, true);
  assert.match(r!.reason, /use pnpm instead/);

  g.onRequest = () => {};
  const ac = new AbortController();
  const p = g.check("c2", "edit", { path: "a" }, ac.signal);
  ac.abort();
  assert.equal((await p)?.block, true);
  assert.equal(g.pendingRequests().length, 0);
});

test("'auto-accept edits for this session' switches to acceptEdits", async () => {
  const t = tmp();
  const g = new Guard(t.root, t.rules);
  g.onRequest = (req) => setImmediate(() => g.resolve(req.id, { allow: true, remember: "session" }));
  await g.check("c1", "edit", { path: "a.ts" });
  assert.equal(g.mode, "acceptEdits");
});

test("per-tool policy overrides: deny wins, ask forces, allow keeps the safety floor", async () => {
  const { Policy } = await import("../src/guard.ts");
  const t = tmp();
  const policy = new Policy(path.join(t.dir, "policy.json"));
  const g = new Guard(t.root, t.rules, policy);
  policy.set("bash", "allow");
  assert.equal(g.evaluate("bash", { command: "npm test" }).action, "allow");
  assert.equal(g.evaluate("bash", { command: "sudo rm -rf /" }).action, "ask"); // dangerous stays ask
  policy.set("read", "ask");
  assert.equal(g.evaluate("read", { path: "a" }).action, "ask");
  policy.set("edit", "deny");
  g.setMode("acceptEdits");
  assert.equal(g.evaluate("edit", { path: "a" }).action, "deny");
  policy.set("write", "allow");
  assert.equal(g.evaluate("write", { path: "../x" }).action, "ask"); // outside stays ask
  g.setMode("bypass");
  assert.equal(g.evaluate("edit", { path: "a" }).action, "allow");
  assert.deepEqual(new Policy(path.join(t.dir, "policy.json")).tools, { bash: "allow", read: "ask", edit: "deny", write: "allow" });
});

test("sensitive files are matched case-insensitively and with either separator", () => {
  const t = tmp();
  const g = new Guard(t.root, t.rules);
  g.setMode("acceptEdits");
  assert.equal(g.evaluate("write", { path: ".ENV.local" }).action, "ask");
  assert.equal(g.evaluate("edit", { path: ".Git/config" }).action, "ask");
  assert.equal(g.evaluate("write", { path: "certs\\server.PEM" }).action, "ask");
  assert.equal(g.evaluate("write", { path: "src/app.ts" }).action, "allow");
});
