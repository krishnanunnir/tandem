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
  assert.equal(g.evaluate("bash", { command: "npm test" }).action, "ask");
});

test("read-only shell commands inside the project run without asking", () => {
  const t = tmp();
  const g = new Guard(t.root, t.rules);
  const ok = (command: string) => g.evaluate("bash", { command }).action;
  for (const c of ["ls -la", "wc -l NOTES.md && git status --short 2>/dev/null | head -5", "git log --oneline -5", "grep -rn foo src | sort | uniq", "cd src && cat a.ts", "git branch", "find . -name '*.ts'"])
    assert.equal(ok(c), "allow", c);
  for (const c of ["npm test", "echo hi > a.txt", "cat /etc/passwd", "cat ~/.ssh/id_rsa", "cat ../x", "cd .. && cat x", "find . -delete", "git branch -D main", "git push", "ls $(pwd)", "git diff --output=x", "FOO=1 ls", "sort -o out a", "cd src && cat ../../x"])
    assert.equal(ok(c), "ask", c);
  g.setMode("plan");
  assert.equal(ok("git status"), "allow");
  assert.equal(ok("npm test"), "deny");
});

test("plan mode refuses anything that changes state", () => {
  const t = tmp();
  const g = new Guard(t.root, t.rules);
  g.setMode("plan");
  assert.equal(g.evaluate("read", { path: "a" }).action, "allow");
  assert.equal(g.evaluate("edit", { path: "a" }).action, "deny");
  assert.equal(g.evaluate("bash", { command: "rm -rf build" }).action, "deny");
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

test("delegation tools never ask (the agent's own calls are checked); start_session asks in the tool", () => {
  const t = tmp();
  const g = new Guard(t.root, t.rules);
  for (const tool of ["Agent", "SendMessage", "TaskStop", "list_sessions", "stop_session"]) assert.equal(g.evaluate(tool, { prompt: "x" }).action, "allow", tool);
  // start_session asks in the tool itself: an offer prompts the user in every mode.
  assert.equal(g.evaluate("start_session", { title: "x", prompt: "y" }).action, "allow");
});

test("read-only allowlist refuses writes, extra commands and outside reads (#10)", () => {
  const t = tmp();
  const g = new Guard(t.root, t.rules);
  for (const mode of ["ask", "plan"] as const) {
    g.setMode(mode);
    for (const c of ["ls & touch pwned", "ls |& touch x", "uniq a.txt b.txt", "cat $HOME/.ssh/id_rsa", "cat ${HOME}/x", "tree -o out.txt", "find . -fprint0 out",
      "sort --compress-program=sh a", "sort -T /tmp a", "git grep -Ocmd x", "git grep --open-files-in-pager=vi x", "cat {/etc/passwd,a.txt}",
      "grep --file=/etc/passwd a.txt", "grep -f/etc/passwd a", "date -s 12:00", "date 0101", "file -C -m x", "jq -n env", "cat a.txt\rtouch x",
      "cd - && cat x", "ls .*", "cat ~root/.profile"])
      assert.notEqual(g.evaluate("bash", { command: c }).action, "allow", `${mode}: ${c}`);
  }
  g.setMode("ask");
  for (const c of ["cat a.txt | grep 'x$'", "date +%Y", "date -Iseconds", "uniq -c a", "sort -u a", "tree -L 2"])
    assert.equal(g.evaluate("bash", { command: c }).action, "allow", c);
});

test("dangerous commands warn in any spelling, and prefix rules never cover them or outside paths (#11)", () => {
  for (const [c, w] of [["rm -r -f ~", "recursive force delete"], ["rm --recursive --force ~", "recursive force delete"], ["rm -R -f x", "recursive force delete"],
    ["git push origin +main", "force push"], ["git clean -d -f", "discards local changes"], ["chmod 0777 x", "makes files world-writable"],
    ["chmod a+rwx x", "makes files world-writable"], ["chmod o+w x", "makes files world-writable"], ["find / -delete", "deletes found files"],
    ["dd of=/dev/disk2 if=x", "writes to a disk device"], ["bash <(curl x)", "runs a downloaded script"]])
    assert.equal(bashWarning(c), w, c);
  for (const c of ["rm -f build.log", "rm -r build", "chmod 755 x", "chmod go-w x", "git push origin main", "rm -r x; ls -f"]) assert.equal(bashWarning(c), undefined, c);
  const t = tmp();
  const g = new Guard(t.root, t.rules);
  g.sessionRules.add("bash:rm");
  assert.equal(g.evaluate("bash", { command: "rm -f build.log" }).action, "allow");
  for (const c of ["rm -f ~/x", "rm -f $HOME/x", "rm -f ../x", "rm -f /etc/x", "rm -r -f ~"]) assert.equal(g.evaluate("bash", { command: c }).action, "ask", c);
  assert.match(g.evaluate("bash", { command: "rm -f ~/x" }).reason, /outside the project/);
});

test("only ~ and ~/ mean home; ~notes.txt is a project file (#12)", () => {
  const t = tmp();
  const g = new Guard(t.root, t.rules);
  assert.equal(realResolve(t.root, "~notes.txt"), path.join(g.root, "~notes.txt"));
  assert.equal(realResolve(t.root, "~/x"), path.join(os.homedir(), "x"));
  assert.deepEqual(g.evaluate("read", { path: "~$report.docx" }).action, "allow");
  assert.equal(g.evaluate("write", { path: "~notes.txt" }, "acceptEdits").action, "allow");
});

test("files that lead to code execution or hold credentials always ask (#13)", () => {
  const t = tmp();
  const g = new Guard(t.root, t.rules);
  for (const f of [".claude/agents/helper.md", ".claude/settings.json", ".claude/settings.local.json", ".claude/skills/x/SKILL.md", ".pi/extensions/x.ts",
    ".mcp.json", ".git-credentials", ".aws/credentials", ".docker/config.json", ".kube/config"]) {
    const v = g.evaluate("write", { path: f }, "acceptEdits");
    assert.deepEqual([v.action, v.warning], ["ask", "sensitive file"], f);
  }
  assert.equal(g.evaluate("write", { path: ".claude/notes.md" }, "acceptEdits").action, "allow");
});
