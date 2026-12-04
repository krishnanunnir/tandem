import { SessionManager } from "@earendil-works/pi-coding-agent";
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
    faux = fauxProvider({ provider: "test", models: [{ id: "m1" }, { id: "m2", reasoning: true }], tokensPerSecond: 1e6 });
    rt.registerNativeProvider(faux.provider);
    return { provider: "test", id: "m1" };
  } });
  await app.openProject(proj);
});
after(async () => app?.dispose());

test("tools include Agent and the session tools; policy set/get", async () => {
  const st = await call("state");
  assert.ok(["Agent", "SendMessage", "TaskStop", "start_session", "list_sessions", "stop_session", "grep"].every((t) => st.tools.includes(t)));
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
  fs.writeFileSync(path.join(proj, "dot.svg"), "<svg/>");
  const svg = (await call("files.read", { path: "dot.svg", image: true })).dataUrl;
  assert.equal(Buffer.from(svg.split(",")[1], "base64").toString(), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  await assert.rejects(call("files.read", { path: "a.txt", image: true }), /not an image/);
  await assert.rejects(call("files.read", { path: "/etc/x.png", image: true }), /outside the project/);
  const saved = await call("plan.save", { markdown: "# Add retries\n1. do it" });
  assert.match(saved.path, /^\.pi\/plan\/.*add-retries\.md$/);
  assert.equal((await call("plan.list"))[0].title, "Add retries");
});

const textOf = (m: any) => (typeof m?.content === "string" ? m.content : (m?.content ?? []).map((b: any) => b.text ?? "").join(""));

test("subagent: parallel calls, agent types with their tools and prompt, agentId and usage in the result", async () => {
  await call("mode.set", { mode: "bypass" });
  fs.mkdirSync(path.join(proj, ".claude", "agents"), { recursive: true });
  fs.writeFileSync(path.join(proj, ".claude", "agents", "reviewer.md"), "---\nname: reviewer\ndescription: Reviews code\ntools: Read, Glob\n---\nYou review code. SECRET-REVIEWER-PROMPT\n");
  const parentId = (await call("state")).projectId;
  const respond = (ctx: any) => {
    const last = ctx.messages[ctx.messages.length - 1];
    const sys = ctx.messages.filter((m: any) => m.role === "system");
    const names = new Set<string>();
    for (const m of sys) {
      for (const t of m.toolsAdded ?? []) names.add(t.name);
      for (const t of m.toolsRemoved ?? []) names.delete(t.name);
    }
    const tools = [...names].sort().join(",");
    const systemPrompt = JSON.stringify(sys);
    if (textOf(last) === "delegate") return fauxAssistantMessage([
      fauxToolCall("Agent", { description: "Look at a", prompt: "AGENT a" }),
      fauxToolCall("Agent", { description: "Explore b", prompt: "AGENT b", subagent_type: "Explore" }),
      fauxToolCall("Agent", { description: "Review c", prompt: "AGENT c", subagent_type: "reviewer" }),
      fauxToolCall("Agent", { description: "Bad", prompt: "AGENT d", subagent_type: "nope" }),
    ], { stopReason: "toolUse" });
    if (textOf(last).startsWith("AGENT")) {
      const custom = /SECRET-REVIEWER-PROMPT/.test(systemPrompt) ? " custom-prompt" : "";
      // Each agent's own prompt replaces the main one.
      if (!/The lead agent sees only your final message/.test(systemPrompt)) return fauxAssistantMessage("missing agent notes");
      if (custom && /a lead agent started to carry out one task/.test(systemPrompt)) return fauxAssistantMessage("general prompt leaked into custom agent");
      return fauxAssistantMessage(`report ${textOf(last)} tools=${tools}${custom}`);
    }
    return fauxAssistantMessage(`parent saw: ${ctx.messages.filter((m: any) => m.role === "toolResult").map(textOf).join(" | ")}`);
  };
  faux.setResponses(Array(10).fill(respond));
  const events: any[] = [];
  const off = app.subscribe((e: any) => events.push(e));
  const idle = waitFor((e) => e.p === parentId && e.t === "idle");
  await call("prompt", { text: "delegate" });
  await idle;
  off();
  // Once the project is trusted, its .claude/agents load: their tools and system prompt apply.
  for (let i = 0; i < 50 && (await call("state")).busy; i++) await new Promise((r) => setTimeout(r, 20));
  await new Promise((r) => setTimeout(r, 50));
  await call("trust.set", { trusted: true });
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("Agent", { description: "Review c", prompt: "AGENT c", subagent_type: "reviewer", run_in_background: false })], { stopReason: "toolUse" }),
    respond,
    respond,
  ]);
  const reviewed = waitFor((e) => e.p === parentId && e.t === "a_end" && /parent saw/.test(JSON.stringify(e.msg?.blocks)));
  await call("prompt", { text: "review" });
  assert.match(JSON.stringify((await reviewed).msg.blocks), /report AGENT c tools=find,read custom-prompt/);
  for (let i = 0; i < 50 && (await call("state")).busy; i++) await new Promise((r) => setTimeout(r, 20));
  await new Promise((r) => setTimeout(r, 50));
  await call("trust.set", { trusted: false });
  fs.rmSync(path.join(proj, ".claude"), { recursive: true });
  const subs = events.filter((e) => e.t === "subagent");
  assert.ok(subs.some((e) => e.title === "Look at a" && e.status === "done"));
  assert.ok(subs.some((e) => e.title === "Explore b" && e.status === "done"));
  const final = JSON.stringify(events.filter((e) => e.t === "a_end").pop().msg.blocks);
  // general-purpose gets every tool the session has (MCP's tool_search too), Agent included (it may nest), but not the session tools; Explore is read-only.
  assert.match(final, /report AGENT a tools=Agent,SendMessage,TaskStop,bash,edit,find,grep,ls,read,tool_search,write/);
  assert.match(final, /report AGENT b tools=bash,find,grep,ls,read\\n/);
  assert.match(final, /agentId: a[0-9a-f]{16}/);
  assert.match(final, /subagent_tokens: \d+\\ntool_uses: \d+\\nduration_ms: \d+/);
  assert.match(final, /unknown subagent_type \\"nope\\"/);
  // The project is not trusted, so its .claude/agents are not loaded.
  assert.match(final, /unknown subagent_type \\"reviewer\\"/);
  await call("mode.set", { mode: "ask" });
});

test("subagent: custom agent files parse like Claude Code's", async () => {
  const { parseAgentFile } = await import("../src/features/subagents.ts");
  const parse = (t: string) => JSON.parse(JSON.stringify(parseAgentFile(t) ?? null));
  assert.deepEqual(parse("---\nname: reviewer\ndescription: \"Reviews code\"\ntools: Read, Glob, Bash\nmodel: haiku\n---\nBe strict.\n"), {
    name: "reviewer", description: "Reviews code", tools: ["read", "find", "bash"], model: "haiku", prompt: "Be strict.",
  });
  assert.deepEqual(parse("---\nname: w\ndescription: d\ntools:\n  - Read\n  - Task\ndisallowedTools: [Write, Edit]\nbackground: true\nisolation: worktree\nmaxTurns: 3\nomitClaudeMd: true\ncolor: blue\n---\n"), {
    name: "w", description: "d", tools: ["read", "Agent"], disallowedTools: ["write", "edit"], background: true, isolation: "worktree", maxTurns: 3, omitClaudeMd: true, color: "blue",
  });
  assert.deepEqual(parse("---\nname: m\ndescription: d\neffort: high\npermissionMode: manual\nskills:\n  - lint\nmemory: project\nmcpServers:\n  - github\n  - pw:\n      type: stdio\n      command: npx\nhooks:\n  PreToolUse:\n    - matcher: Bash\n      hooks:\n        - type: command\n          command: ./check.sh\nunknown: 1\n---\n"), {
    name: "m", description: "d", effort: "high", permissionMode: "default", skills: ["lint"], memory: "project",
    mcpServers: ["github", { pw: { type: "stdio", command: "npx" } }],
    hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "./check.sh" }] }] },
  });
  assert.equal(parseAgentFile("---\nname: a:b\ndescription: d\n---\n"), undefined, "no colon in names");
  assert.equal(parseAgentFile("---\nname: -a\ndescription: d\n---\n"), undefined, "no leading dash");
  assert.equal(parseAgentFile(`---\nname: ${"a".repeat(257)}\ndescription: d\n---\n`), undefined, "256 characters at most");
  assert.equal(parseAgentFile("no frontmatter"), undefined);
  assert.equal(parseAgentFile("---\nname: x\n---\nbody"), undefined, "description is required");
});

test("Agent: run_in_background notifies the parent when done; SendMessage resumes it with its context", async () => {
  await call("mode.set", { mode: "bypass" });
  const parentId = (await call("state")).projectId;
  let agentId = "";
  const respond = (ctx: any) => {
    const last = ctx.messages[ctx.messages.length - 1];
    const t = textOf(last);
    if (last.role === "toolResult") {
      agentId ||= t.match(/agentId: (a[0-9a-f]+)/)?.[1] ?? "";
      return fauxAssistantMessage(`tool said: ${t.slice(0, 40)}`);
    }
    if (t === "bg") return fauxAssistantMessage([fauxToolCall("Agent", { description: "Bg job", prompt: "AGENT one", run_in_background: true })], { stopReason: "toolUse" });
    if (t === "more") return fauxAssistantMessage([fauxToolCall("SendMessage", { to: agentId, message: "AGENT two" })], { stopReason: "toolUse" });
    if (t.startsWith("AGENT")) return fauxAssistantMessage(`agent turn ${ctx.messages.filter((m: any) => m.role === "user").length}`);
    if (t.includes("<task-notification>")) return fauxAssistantMessage(`parent notified: ${t.match(/agent turn \d/)?.[0]} ${t.match(/<status>(\w+)/)?.[1]}`);
    return fauxAssistantMessage("?");
  };
  faux.setResponses(Array(20).fill(respond));
  const parentSays = (re: RegExp) => waitFor((e) => e.p === parentId && e.t === "a_end" && re.test(JSON.stringify(e.msg?.blocks)));
  const launched = parentSays(/tool said: Async agent launched/);
  const first = parentSays(/parent notified: agent turn 1 completed/);
  await call("prompt", { text: "bg" });
  await launched;
  await first;
  // The resumed agent kept its first turn: its second prompt is its second user message.
  const second = parentSays(/parent notified: agent turn 2 completed/);
  await call("prompt", { text: "more" });
  await second;
  await waitFor((e) => e.p === parentId && e.t === "idle").catch(() => {});
  await call("mode.set", { mode: "ask" });
});

test("Agent: nests 3 levels deep, maxTurns, API errors, stopped agents, custom agents in the background, Agent(type) deny", async () => {
  await call("mode.set", { mode: "bypass" });
  const parentId = (await call("state")).projectId;
  const toolNames = (ctx: any) => {
    const names = new Set<string>();
    for (const m of ctx.messages.filter((m: any) => m.role === "system")) {
      for (const t of m.toolsAdded ?? []) names.add(t.name);
      for (const t of m.toolsRemoved ?? []) names.delete(t.name);
    }
    return names;
  };
  let agentId = "";
  const respond = (ctx: any) => {
    const last = ctx.messages[ctx.messages.length - 1];
    const u = textOf([...ctx.messages].reverse().find((m: any) => m.role === "user"));
    const after = ctx.messages.slice(ctx.messages.findLastIndex((m: any) => m.role === "user") + 1).filter((m: any) => m.role === "toolResult").map(textOf);
    const lv = u.match(/^LEVEL (\d)/);
    if (lv) {
      const n = Number(lv[1]);
      if (after.length) return fauxAssistantMessage(`up ${n}: ${after[0].split("\n")[0]}`);
      return toolNames(ctx).has("Agent")
        ? fauxAssistantMessage([fauxToolCall("Agent", { description: `Level ${n + 1}`, prompt: `LEVEL ${n + 1}` })], { stopReason: "toolUse" })
        : fauxAssistantMessage(`leaf ${n}`);
    }
    if (u === "LOOP") return fauxAssistantMessage([fauxText(`turn ${after.length + 1}`), fauxToolCall("ls", { path: "." })], { stopReason: "toolUse" });
    if (u === "FAIL") return fauxAssistantMessage("half a report", { stopReason: "error", errorMessage: "invalid request: bad schema" });
    if (u === "FAIL0") return fauxAssistantMessage([], { stopReason: "error", errorMessage: "invalid request: bad schema" });
    if (u === "SLOW") return after.length ? fauxAssistantMessage("slow done") : fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 2" })], { stopReason: "toolUse" });
    if (u === "stopit") {
      agentId ||= after[0]?.match(/agentId: (a[0-9a-f]+)/)?.[1] ?? "";
      if (after.length === 0) return fauxAssistantMessage([fauxToolCall("Agent", { description: "Slow", prompt: "SLOW", run_in_background: true })], { stopReason: "toolUse" });
      if (after.length === 1) return fauxAssistantMessage([fauxToolCall("TaskStop", { task_id: agentId })], { stopReason: "toolUse" });
      if (after.length === 2) return fauxAssistantMessage([fauxToolCall("SendMessage", { to: agentId, message: "go on" })], { stopReason: "toolUse" });
    }
    const calls: Record<string, any> = {
      nest: { description: "Level 1", prompt: "LEVEL 1" },
      turns: { description: "Stepper", prompt: "LOOP", subagent_type: "stepper", run_in_background: false },
      fail: { description: "Fails", prompt: "FAIL" },
      fail0: { description: "Fails", prompt: "FAIL0" },
      custom: { description: "Stepper", prompt: "LOOP", subagent_type: "stepper" },
      denied: { description: "Look", prompt: "LEVEL 3", subagent_type: "Explore" },
    };
    if (calls[u] && !after.length) return fauxAssistantMessage([fauxToolCall("Agent", calls[u])], { stopReason: "toolUse" });
    if (u.includes("<task-notification>")) return fauxAssistantMessage("noted");
    return fauxAssistantMessage(`parent got: ${after.join(" | ")}`);
  };
  faux.setResponses(Array(200).fill(respond));
  const ask = async (text: string) => {
    const done = waitFor((e) => e.p === parentId && e.t === "a_end" && /parent got/.test(JSON.stringify(e.msg?.blocks)));
    await call("prompt", { text });
    const out = JSON.stringify((await done).msg.blocks);
    await quiet(parentId);
    return out;
  };
  // Agents start agents of their own; the third level has no Agent tool.
  assert.match(await ask("nest"), /parent got: up 1: up 2: leaf 3/);
  // An API error returns the partial output, or says the agent terminated early.
  const failed = await ask("fail");
  assert.match(failed, /half a report/);
  assert.match(await ask("fail0"), /Agent terminated early due to an API error: invalid request: bad schema/);
  // A stopped agent cannot be messaged again.
  assert.match(await ask("stopit"), /cancelled with TaskStop/);
  // Custom agents: maxTurns cuts the run short; without run_in_background they start in the background.
  fs.mkdirSync(path.join(proj, ".claude", "agents", "team"), { recursive: true });
  fs.writeFileSync(path.join(proj, ".claude", "agents", "team", "stepper.md"), "---\nname: stepper\ndescription: Steps\nmaxTurns: 2\n---\nStep.\n");
  await call("trust.set", { trusted: true });
  const turns = await ask("turns");
  assert.match(turns, /turn 2/);
  assert.match(turns, /stopped at maxTurns 2/);
  assert.match(await ask("custom"), /Async agent launched/);
  await quiet(parentId);
  // Agent(<type>) set to deny removes that type.
  await call("policy.set", { tool: "Agent(Explore)", action: "deny" });
  assert.match(await ask("denied"), /unknown subagent_type \\"Explore\\"/);
  await call("policy.set", { tool: "Agent(Explore)", action: null });
  await call("trust.set", { trusted: false });
  fs.rmSync(path.join(proj, ".claude"), { recursive: true });
  await call("mode.set", { mode: "ask" });
});

test("agent files: permissionMode, skills, memory and hooks apply; prompts name the agent; env limits", async () => {
  await call("mode.set", { mode: "ask" });
  const parentId = (await call("state")).projectId;
  const dir = path.join(proj, ".claude", "agents");
  fs.mkdirSync(dir, { recursive: true });
  const agent = (name: string, fm: string) => fs.writeFileSync(path.join(dir, `${name}.md`), `---\nname: ${name}\ndescription: ${name}\n${fm}---\nYou are ${name}.\n`);
  agent("asker", "");
  agent("thinker", "model: test/m2\neffort: high\n");
  agent("quiet", "permissionMode: dontAsk\n");
  agent("planner", "permissionMode: plan\n");
  agent("skilled", "skills:\n  - lint\nmemory: project\ntools: Read\n");
  agent("hooked", "hooks:\n  PreToolUse:\n    - matcher: Bash\n      hooks:\n        - type: command\n          command: echo no shell for you >&2; exit 2\n  Stop:\n    - hooks:\n        - command: if [ -f .stop-seen ]; then exit 0; fi; touch .stop-seen; echo check once more >&2; exit 2\n");
  fs.mkdirSync(path.join(base, "agent", "skills", "lint"), { recursive: true });
  fs.writeFileSync(path.join(base, "agent", "skills", "lint", "SKILL.md"), "---\nname: lint\ndescription: Lint rules\n---\nSECRET-SKILL-BODY\n");
  fs.mkdirSync(path.join(proj, ".claude", "agent-memory", "skilled"), { recursive: true });
  fs.writeFileSync(path.join(proj, ".claude", "agent-memory", "skilled", "MEMORY.md"), "- remembered fact\n");
  await call("trust.set", { trusted: true });
  const toolNames = (ctx: any) => {
    const names = new Set<string>();
    for (const m of ctx.messages.filter((m: any) => m.role === "system")) {
      for (const t of m.toolsAdded ?? []) names.add(t.name);
      for (const t of m.toolsRemoved ?? []) names.delete(t.name);
    }
    return names;
  };
  const respond = (ctx: any, opts?: any, _state?: any, model?: any) => {
    const u = textOf([...ctx.messages].reverse().find((m: any) => m.role === "user"));
    const after = ctx.messages.slice(ctx.messages.findLastIndex((m: any) => m.role === "user") + 1).filter((m: any) => m.role === "toolResult").map(textOf);
    const sys = JSON.stringify(ctx.messages.filter((m: any) => m.role === "system"));
    if (u === "WRITE") return after.length ? fauxAssistantMessage(`write said: ${after[0].slice(0, 120)}`) : fauxAssistantMessage([fauxToolCall("write", { path: "x.txt", content: "x" })], { stopReason: "toolUse" });
    if (u === "THINK") return fauxAssistantMessage(`model=${model?.id} reasoning=${opts?.reasoning}`);
    if (u === "SYS") return fauxAssistantMessage(`skill=${/SECRET-SKILL-BODY/.test(sys)} memory=${/persistent memory directory/.test(sys) && /remembered fact/.test(sys)} tools=${[...toolNames(ctx)].filter((t) => !t.startsWith("mcp")).sort()}`);
    if (u === "HOOK") return after.length ? fauxAssistantMessage(`bash said: ${after[0]}`) : fauxAssistantMessage([fauxToolCall("bash", { command: "echo hi" })], { stopReason: "toolUse" });
    if (u.startsWith("Stop hook feedback")) return fauxAssistantMessage(`continued after: ${u}; earlier bash said: ${ctx.messages.filter((m: any) => m.role === "toolResult").map(textOf).join(" ")}`);
    if (u === "NEST") return fauxAssistantMessage(toolNames(ctx).has("Agent") ? "can nest" : "cannot nest");
    if (/<task-notification>|<child-session/.test(u)) return fauxAssistantMessage("noted");
    if (u === "WAIT") return after.length ? fauxAssistantMessage("waited") : fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 1" })], { stopReason: "toolUse" });
    const calls: Record<string, any[]> = {
      asker: [{ description: "Asker", prompt: "WRITE", subagent_type: "asker", run_in_background: false }],
      quiet: [{ description: "Quiet", prompt: "WRITE", subagent_type: "quiet", run_in_background: false }],
      planner: [{ description: "Planner", prompt: "WRITE", subagent_type: "planner", run_in_background: false }],
      skilled: [{ description: "Skilled", prompt: "SYS", subagent_type: "skilled", run_in_background: false }],
      thinker: [{ description: "Thinker", prompt: "THINK", subagent_type: "thinker", run_in_background: false }],
      hooked: [{ description: "Hooked", prompt: "HOOK", subagent_type: "hooked", run_in_background: false }],
      depth: [{ description: "Depth", prompt: "NEST" }],
      two: [{ description: "One", prompt: "WAIT" }, { description: "Two", prompt: "WAIT" }],
    };
    if (calls[u] && !after.length) return fauxAssistantMessage(calls[u].map((c) => fauxToolCall("Agent", c)), { stopReason: "toolUse" });
    return fauxAssistantMessage(`parent got: ${after.join(" | ")}`);
  };
  faux.setResponses(Array(200).fill(respond));
  const ask = async (text: string, onApproval?: (req: any) => Promise<void>) => {
    const done = waitFor((e) => e.p === parentId && e.t === "a_end" && /parent got/.test(JSON.stringify(e.msg?.blocks)));
    const approval = onApproval && waitFor((e) => e.p === parentId && e.t === "approval");
    await call("prompt", { text });
    if (approval) await onApproval((await approval).req);
    const out = JSON.stringify((await done).msg.blocks);
    await quiet(parentId);
    return out;
  };
  // A background or nested agent's prompt surfaces in the session and names the agent; declining refuses only that call.
  let asked: any;
  assert.match(await ask("asker", async (req) => {
    asked = req;
    await call("approve", { id: req.id, allow: false });
  }), /write said: .*declined/);
  assert.equal(asked.agent, "Asker");
  assert.equal(asked.toolName, "write");
  // permissionMode: dontAsk refuses what would ask; plan refuses edits.
  assert.match(await ask("quiet"), /write said: .*permissionMode dontAsk/);
  assert.match(await ask("planner"), /write said: .*[Pp]lan mode/);
  assert.ok(!fs.existsSync(path.join(proj, "x.txt")));
  // skills are preloaded in full; memory adds its folder and MEMORY.md, plus read, write and edit.
  assert.match(await ask("skilled"), /skill=true memory=true tools=edit,read,write/);
  // effort sets the agent's thinking level on its own model.
  assert.match(await ask("thinker"), /model=m2 reasoning=high/);
  // mcpServers keeps the named configured servers and adds inline ones; others are left out.
  fs.writeFileSync(path.join(base, "agent", "mcp.json"), JSON.stringify({ mcpServers: { github: { command: "gh-mcp" }, slack: { command: "slack-mcp" } } }));
  const { agentMcpConfig, parseAgentFile } = await import("../src/features/subagents.ts");
  const host = await app.host(parentId);
  const mcpDef = parseAgentFile("---\nname: m\ndescription: d\nmcpServers:\n  - github\n  - pw:\n      command: npx\n---\n")!;
  const servers = (await agentMcpConfig(host, proj, mcpDef))().servers;
  fs.rmSync(path.join(base, "agent", "mcp.json"));
  assert.deepEqual(servers.map((s: any) => [s.name, s.config.command]), [["github", "gh-mcp"], ["pw", "npx"]]);
  // Hooks: PreToolUse exit 2 blocks the call; Stop (SubagentStop) exit 2 makes the agent go on once more.
  const hooked = await ask("hooked");
  assert.match(hooked, /bash said: Blocked by a PreToolUse hook: no shell for you/);
  assert.match(hooked, /continued after: Stop hook feedback: check once more/);
  fs.rmSync(path.join(proj, ".stop-seen"), { force: true });
  // Claude Code's environment overrides: spawn depth 1 turns nesting off; a concurrency cap of 1 refuses a second agent.
  // Background agents from earlier tests may still be finishing; the cap counts them.
  const { runningAgents } = await import("../src/features/subagents.ts");
  for (let i = 0; i < 200 && runningAgents(parentId); i++) await new Promise((r) => setTimeout(r, 25));
  process.env.CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH = "1";
  process.env.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS = "1";
  await call("mode.set", { mode: "bypass" });
  try {
    assert.match(await ask("depth"), /parent got: cannot nest/);
    const two = await ask("two");
    assert.match(two, /waited/);
    assert.match(two, /Concurrent subagent limit reached \(1 running\)/);
  } finally {
    delete process.env.CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH;
    delete process.env.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS;
  }
  await call("trust.set", { trusted: false });
  fs.rmSync(path.join(proj, ".claude"), { recursive: true });
  fs.rmSync(path.join(base, "agent", "skills"), { recursive: true });
  await call("mode.set", { mode: "ask" });
});

test("child sessions: parent starts, hears back from, messages and stops a full child session", async () => {
  await call("mode.set", { mode: "bypass" });
  const parentId = (await call("state")).projectId;
  let childId = "";
  // One responder for parent and child: it answers from the last message in each context.
  const respond = (ctx: any) => {
    const last = ctx.messages[ctx.messages.length - 1];
    const t = textOf(last);
    if (last.role === "toolResult") return fauxAssistantMessage(`ok: ${t.slice(0, 60)}`);
    if (t.includes("<child-session")) return fauxAssistantMessage(`parent got: ${t.match(/kid reply \d/)?.[0]}`);
    if (t === "offer") return fauxAssistantMessage([fauxToolCall("start_session", { title: "Here", prompt: "CHILD: here" })], { stopReason: "toolUse" });
    if (t === "propose") return fauxAssistantMessage([fauxToolCall("start_session", { title: "Later", prompt: "CHILD: later", initiation: "own_initiative" })], { stopReason: "toolUse" });
    if (t.includes("CHILD: more")) return fauxAssistantMessage("kid reply 2");
    if (t.includes("CHILD:")) return fauxAssistantMessage("kid reply 1");
    if (t === "spawn") return fauxAssistantMessage([fauxToolCall("start_session", { title: "Kid", prompt: "CHILD: do x" })], { stopReason: "toolUse" });
    if (t === "send") return fauxAssistantMessage([fauxToolCall("SendMessage", { to: childId, message: "CHILD: more" })], { stopReason: "toolUse" });
    if (t === "stop") return fauxAssistantMessage([fauxToolCall("stop_session", { session_id: childId })], { stopReason: "toolUse" });
    return fauxAssistantMessage("?");
  };
  faux.setResponses(Array(30).fill(respond));
  const parentSays = (re: RegExp) => waitFor((e) => e.p === parentId && e.t === "a_end" && re.test(JSON.stringify(e.msg?.blocks)));

  // An offer asks the user in every mode, even bypass: "Do it here" declines and the agent carries on itself.
  let card = waitFor((e) => e.p === parentId && e.t === "approval" && e.req.toolName === "start_session");
  const here = parentSays(/ok: The user chose \\"Do it here\\"/);
  await call("prompt", { text: "offer" });
  await call("approve", { id: (await card).req.id, allow: false });
  await here;
  assert.deepEqual(await call("children.list"), []);
  // A proposal returns at once; the card stays until the user acts on it.
  card = waitFor((e) => e.p === parentId && e.t === "approval" && e.req.toolName === "start_session");
  const proposed = parentSays(/ok: Proposed \\"Later\\" to the user as a card/);
  await call("prompt", { text: "propose" });
  await proposed;
  const proposal = (await card).req.id;
  await waitFor((e) => e.p === parentId && e.t === "idle").catch(() => {});
  assert.deepEqual(await call("children.list"), []);
  // Accepting it later starts the session.
  const startedLater = waitFor((e) => e.t === "children" && e.children.some((c: any) => c.title === "Later"));
  await call("approve", { id: proposal, allow: true });
  const later = (await startedLater).children.find((c: any) => c.title === "Later");
  await waitFor((e) => e.p === later.id && e.t === "idle").catch(() => {});
  await call("children.stop", { id: later.id });
  await waitFor((e) => e.p === parentId && e.t === "idle", 3000).catch(() => {});
  // An unanswered proposal expires (a week in the app; shortened here) and starts nothing.
  process.env.HARNESS_PROPOSAL_TTL_MS = "150";
  try {
    const expired = waitFor((e) => e.p === parentId && e.t === "approval_done" && e.allow === false);
    await call("prompt", { text: "propose" });
    await expired;
    await waitFor((e) => e.p === parentId && e.t === "idle", 3000).catch(() => {});
    assert.ok(!(await call("children.list")).some((c: any) => c.title === "Later"));
    assert.deepEqual((await call("snapshot")).approvals, []);
  } finally {
    delete process.env.HARNESS_PROPOSAL_TTL_MS;
  }

  card = waitFor((e) => e.p === parentId && e.t === "approval" && e.req.toolName === "start_session");
  const first = parentSays(/parent got: kid reply 1/);
  await call("prompt", { text: "spawn" });
  await call("approve", { id: (await card).req.id, allow: true });
  await first;
  const kids = await call("children.list");
  assert.equal(kids.length, 1);
  childId = kids[0].id;
  assert.equal(kids[0].parentId, parentId);
  assert.equal(kids[0].title, "Kid");
  // The child is a full session: every project method works on its id.
  const cst = await call("state", { projectId: childId });
  assert.deepEqual(cst.child, { parentId, title: "Kid", reportBack: true });
  assert.ok(!cst.tools.includes("start_session"), "children cannot start children");
  assert.ok(cst.tools.includes("SendMessage") && cst.tools.includes("TaskStop"), "children still reach their own agents");
  assert.match(JSON.stringify((await call("snapshot", { projectId: childId })).messages), /kid reply 1/);

  const second = parentSays(/parent got: kid reply 2/);
  await call("prompt", { text: "send" });
  await second;

  const gone = waitFor((e) => e.t === "children" && e.children.length === 0);
  await call("prompt", { text: "stop" });
  await gone;
  assert.deepEqual(await call("children.list"), []);
  await assert.rejects(call("children.stop", { id: childId }), /no live child session/);
  await waitFor((e) => e.p === parentId && e.t === "idle").catch(() => {});
  await call("mode.set", { mode: "ask" });
});

test("child sessions: fork context, one batched note when all are done, no note for turns the user drives", async () => {
  await call("mode.set", { mode: "bypass" });
  const parentId = (await call("state")).projectId;
  const respond = (ctx: any) => {
    const last = ctx.messages[ctx.messages.length - 1];
    const t = textOf(last);
    if (last.role === "toolResult") return fauxAssistantMessage("ok");
    if (t === "twins") return fauxAssistantMessage([
      fauxToolCall("start_session", { title: "Forked", prompt: "CHILD: forked", context: "fork", initiation: "user_asked" }),
      fauxToolCall("start_session", { title: "Fresh", prompt: "CHILD: fresh", initiation: "user_asked" }),
    ], { stopReason: "toolUse" });
    if (t.startsWith("CHILD:")) return fauxAssistantMessage(`${t} saw parent=${ctx.messages.some((m: any) => textOf(m) === "twins")} ${"x".repeat(500)}`);
    if (t.includes("<child-session")) return fauxAssistantMessage(`parent got ${t.split("<child-session ").length - 1} notes: ${[...t.matchAll(/CHILD: \w+ saw parent=\w+/g)].map((m) => m[0]).sort().join("; ")} cut=${/… \(cut;/.test(t)}`);
    return fauxAssistantMessage("?");
  };
  faux.setResponses(Array(30).fill(respond));
  const events: any[] = [];
  const off = app.subscribe((e: any) => e.p === parentId && e.t === "a_end" && events.push(e));
  const note = waitFor((e) => e.p === parentId && e.t === "a_end" && /parent got/.test(JSON.stringify(e.msg?.blocks)));
  await call("prompt", { text: "twins" });
  const got = JSON.stringify((await note).msg.blocks);
  after(async () => { for (const c of await call("children.list").catch(() => [])) await call("children.stop", { id: c.id }).catch(() => {}); });
  assert.match(got, /parent got 2 notes: CHILD: forked saw parent=true; CHILD: fresh saw parent=false cut=true/);

  // The user talks to a child directly: the parent is not woken.
  const kid = (await call("children.list")).find((c: any) => c.title === "Fresh");
  const before = events.length;
  const kidIdle = waitFor((e) => e.p === kid.id && e.t === "idle");
  await call("prompt", { projectId: kid.id, text: "CHILD: user" });
  await kidIdle;
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(events.length, before, "a user-driven child turn sends no note");
  // ...it waits for the parent's next turn instead.
  const held = waitFor((e) => e.p === parentId && e.t === "a_end" && /parent got 1 notes: CHILD: user/.test(JSON.stringify(e.msg?.blocks)));
  await call("prompt", { text: "hello" });
  await held;
  off();
  for (const c of await call("children.list")) await call("children.stop", { id: c.id });
  await call("mode.set", { mode: "ask" });
});

test("notes: after 8 automatic wake-ups in a row the parent is not woken again until the user writes", async () => {
  await call("mode.set", { mode: "bypass" });
  const parentId = (await call("state")).projectId;
  let wakes = 0;
  // Every notification makes the parent launch another background agent: a loop only the cap stops.
  const respond = (ctx: any) => {
    const last = ctx.messages[ctx.messages.length - 1];
    const t = textOf(last);
    if (last.role === "toolResult") return fauxAssistantMessage("launched");
    if (t.startsWith("AGENT")) return fauxAssistantMessage("agent done");
    if (t.includes("<task-notification>")) wakes++;
    if (t === "loop" || t.includes("<task-notification>")) return fauxAssistantMessage([fauxToolCall("Agent", { description: "Again", prompt: "AGENT again", run_in_background: true })], { stopReason: "toolUse" });
    return fauxAssistantMessage("?");
  };
  faux.setResponses(Array(80).fill(respond));
  await call("prompt", { text: "loop" });
  const deadline = Date.now() + 8000;
  while (wakes < 8 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(wakes, 8);
  // The user writes: the held notification joins that turn, and the loop runs again.
  faux.setResponses([fauxAssistantMessage("hi back"), ...Array(4).fill((ctx: any) => fauxAssistantMessage(textOf(ctx.messages[ctx.messages.length - 1]).includes("<task-notification>") ? "seen held note" : "x"))]);
  const seen = waitFor((e) => e.p === parentId && e.t === "a_end" && /seen held note/.test(JSON.stringify(e.msg?.blocks)));
  await call("prompt", { text: "hi" });
  await seen;
  await waitFor((e) => e.p === parentId && e.t === "idle").catch(() => {});
  await call("mode.set", { mode: "ask" });
});

/** Wait until a session is not busy (an idle event may already have passed). */
async function quiet(projectId: string) {
  for (let i = 0; i < 200 && (await call("state", { projectId })).busy; i++) await new Promise((r) => setTimeout(r, 20));
}

test("worktrees: an isolated agent's changes stay in its kept worktree, an unchanged one is removed; sessions too", async () => {
  await call("mode.set", { mode: "bypass" });
  const parentId = (await call("state")).projectId;
  const respond = (ctx: any) => {
    const last = ctx.messages[ctx.messages.length - 1];
    const t = textOf(last);
    if (last.role === "toolResult" && last.toolName === "write") return fauxAssistantMessage("wrote it");
    if (last.role === "toolResult") return fauxAssistantMessage(`parent saw: ${ctx.messages.filter((m: any) => m.role === "toolResult").map(textOf).join(" | ")}`);
    if (t === "iso") return fauxAssistantMessage([
      fauxToolCall("Agent", { description: "Writer", prompt: "AGENT write", isolation: "worktree" }),
      fauxToolCall("Agent", { description: "Reader", prompt: "AGENT read", isolation: "worktree" }),
    ], { stopReason: "toolUse" });
    if (t === "AGENT write") return fauxAssistantMessage([fauxToolCall("write", { path: "w.txt", content: "hi\n" })], { stopReason: "toolUse" });
    if (t === "AGENT read") return fauxAssistantMessage("changed nothing");
    if (t === "wt session") return fauxAssistantMessage([fauxToolCall("start_session", { title: "WT", prompt: "SESSION idle", use_worktree: true, initiation: "user_asked" })], { stopReason: "toolUse" });
    return fauxAssistantMessage("ok");
  };
  faux.setResponses(Array(20).fill(respond));
  const done = waitFor((e) => e.p === parentId && e.t === "a_end" && /parent saw/.test(JSON.stringify(e.msg?.blocks)));
  await call("prompt", { text: "iso" });
  const got = JSON.stringify((await done).msg.blocks);
  const kept = got.match(/wrote it[^|]*worktreePath: ([^\\]+)\\nworktreeBranch: (worktree-agent-a[0-9a-f]+)/);
  assert.ok(kept, got);
  assert.equal(fs.readFileSync(path.join(kept![1], "w.txt"), "utf8"), "hi\n");
  assert.ok(!fs.existsSync(path.join(proj, "w.txt")), "the change stays in the worktree");
  assert.doesNotMatch(got.split("changed nothing")[1] ?? "", /^[^|]*worktreePath/, "an unchanged worktree is removed");
  assert.equal(fs.readdirSync(path.join(proj, ".claude", "worktrees")).filter((f) => f !== ".gitignore").length, 1);
  assert.deepEqual((await call("git.status")).files.map((f: any) => f.path).filter((p: string) => p.startsWith(".claude")), [], "worktrees stay out of the project's git status");

  await quiet(parentId);
  const started = waitFor((e) => e.p === parentId && e.t === "a_end" && /Started session .* in worktree/.test(JSON.stringify(e.msg?.blocks)));
  await call("prompt", { text: "wt session" });
  await started;
  const kid = (await call("children.list")).find((c: any) => c.title === "WT");
  assert.match(kid.worktreePath, /\.claude\/worktrees\/session-/);
  assert.equal((await call("state", { projectId: kid.id })).cwd ?? kid.worktreePath, kid.worktreePath);
  await quiet(kid.id);
  await call("children.stop", { id: kid.id });
  assert.ok(!fs.existsSync(kid.worktreePath), "an unchanged session worktree is removed when the session stops");

  execFileSync("git", ["worktree", "remove", "--force", kept![1]], { cwd: proj });
  execFileSync("git", ["branch", "-D", kept![2]], { cwd: proj });
  fs.rmSync(path.join(proj, ".claude"), { recursive: true, force: true });
  await quiet(parentId);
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

test("child sessions: a child started before a restart is resumed by SendMessage", async () => {
  const dir = path.join(base, "proj3");
  fs.mkdirSync(dir, { recursive: true });
  const mk = () => App.create({ offline: true, storeFile: path.join(base, "state3.json"), setupModels: (rt: any) => {
    rt.registerNativeProvider(faux.provider);
    return { provider: "test", id: "m1" };
  } });
  const textOf = (m: any) => (typeof m?.content === "string" ? m.content : (m?.content ?? []).map((b: any) => b.text ?? "").join(""));
  let childId = "";
  const respond = (ctx: any) => {
    const last = ctx.messages[ctx.messages.length - 1];
    const t = textOf(last);
    if (last.role === "toolResult") return fauxAssistantMessage(`ok: ${t.slice(0, 60)}`);
    if (t.includes("<child-session")) return fauxAssistantMessage(`parent got: ${t.match(/kid reply \d/)?.[0]}`);
    if (t === "offer") return fauxAssistantMessage([fauxToolCall("start_session", { title: "Here", prompt: "CHILD: here" })], { stopReason: "toolUse" });
    if (t === "propose") return fauxAssistantMessage([fauxToolCall("start_session", { title: "Later", prompt: "CHILD: later", initiation: "own_initiative" })], { stopReason: "toolUse" });
    if (t.includes("CHILD: again")) return fauxAssistantMessage("kid reply 2");
    if (t.includes("CHILD:")) return fauxAssistantMessage("kid reply 1");
    if (t === "spawn") return fauxAssistantMessage([fauxToolCall("start_session", { title: "Kid", prompt: "CHILD: do x", initiation: "user_asked" })], { stopReason: "toolUse" });
    if (t === "send") return fauxAssistantMessage([fauxToolCall("SendMessage", { to: childId, message: "CHILD: again" })], { stopReason: "toolUse" });
    return fauxAssistantMessage("?");
  };
  const says = (a: any, p: string, re: RegExp) =>
    new Promise<void>((resolve) => { const off = a.subscribe((e: any) => { if (e.p === p && e.t === "a_end" && re.test(JSON.stringify(e.msg?.blocks))) { off(); resolve(); } }); });

  let a = await mk();
  let parentFile = "";
  try {
    await a.openProject(dir);
    await dispatch(a, "mode.set", { mode: "bypass" });
    const pid = ((await dispatch(a, "state", {})) as any).projectId;
    faux.setResponses(Array(30).fill(respond));
    const heard = says(a, pid, /parent got: kid reply 1/);
    await dispatch(a, "prompt", { text: "spawn" });
    await heard;
    childId = ((await dispatch(a, "children.list", {})) as any[])[0].id;
    parentFile = ((await dispatch(a, "state", {})) as any).sessionFile;
  } finally {
    await a.dispose();
  }

  a = await mk();
  try {
    await a.openProject(dir);
    await dispatch(a, "mode.set", { mode: "bypass" });
    const pid = ((await dispatch(a, "state", {})) as any).projectId;
    await dispatch(a, "session.open", { path: parentFile });
    assert.deepEqual(await dispatch(a, "children.list", {}), []);
    faux.setResponses(Array(30).fill(respond));
    const heard = says(a, pid, /parent got: kid reply 2/);
    await dispatch(a, "prompt", { text: "send" });
    await heard;
    const kids = (await dispatch(a, "children.list", {})) as any[];
    assert.equal(kids.length, 1);
    assert.equal(kids[0].id, childId);
    // The resumed child kept its earlier context.
    assert.match(JSON.stringify(((await dispatch(a, "snapshot", { projectId: childId })) as any).messages), /kid reply 1[\s\S]*kid reply 2/);
  } finally {
    await a.dispose();
  }
});

test("auto-archive: sessions idle longer than the setting are archived, except pinned and unarchived ones", async () => {
  const a = await App.create({ offline: true, storeFile: path.join(base, "state4.json"), setupModels: (rt: any) => {
    rt.registerNativeProvider(faux.provider);
    return { provider: "test", id: "m1" };
  } });
  const c = (method: string, params: any = {}) => dispatch(a, method, params) as Promise<any>;
  try {
    const dir = path.join(base, "proj4");
    fs.mkdirSync(dir, { recursive: true });
    await a.openProject(dir);
    const old = Date.now() - 40 * 86_400_000;
    const mk = (ts: number) => {
      const sm = SessionManager.create(dir);
      sm.appendMessage({ role: "user", content: "hello", timestamp: ts } as any);
      sm.appendMessage({ role: "assistant", content: [{ type: "text", text: "hi" }], timestamp: ts } as any);
      // Idle time comes from the file's mtime, so an old session has an old file.
      fs.utimesSync(sm.getSessionFile()!, ts / 1000, ts / 1000);
      return sm.getSessionFile()!;
    };
    const [stale, pinned, fresh] = [mk(old), mk(old), mk(Date.now())];
    await c("session.flags", { path: pinned, pinned: true });
    const flags = async () => Object.fromEntries((await c("sessions.list")).map((s: any) => [s.path, !!s.archived]));
    assert.equal((await flags())[stale], false, "off by default");
    await c("settings.set", { key: "autoArchiveDays", value: 30 });
    const f = await flags();
    assert.deepEqual([f[stale], f[pinned], f[fresh]], [true, false, false]);
    // The Archived pane asks for archived sessions only (#20).
    assert.deepEqual((await c("sessions.list", { archived: true })).map((s: any) => s.path), [stale]);
    assert.deepEqual(await c("session.flags", { path: stale, archived: false, listArchived: true }), []);
    assert.equal((await flags())[stale], false, "a session the user unarchived stays out for another full period");
  } finally {
    await a.dispose();
  }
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

    // Linked sessions: a subagent transcript ("↳ title") is kind "agent", any other is a child "session".
    for (const name of ["↳ Sub", "Kid"]) {
      const sm = SessionManager.create(dir, undefined, { parentSession: first });
      sm.appendMessage({ role: "user", content: "x", timestamp: Date.now() } as any);
      sm.appendSessionInfo(name);
    }
    const kinds = Object.fromEntries((await call2("sessions.list")).filter((x: any) => x.parent).map((x: any) => [x.name, x.kind]));
    assert.deepEqual(kinds, { "↳ Sub": "agent", Kid: "session" });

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


test("side session: a saved session opens in a host of its own while the project's session keeps its own", async () => {
  const app3 = await App.create({ offline: true, storeFile: path.join(base, "state3.json"), setupModels: (rt: any) => {
    rt.registerNativeProvider(faux.provider);
    return { provider: "test", id: "m1" };
  } });
  const call3 = (method: string, params: any = {}) => dispatch(app3, method, params) as Promise<any>;
  try {
    const dir = path.join(base, "proj3");
    fs.mkdirSync(dir, { recursive: true });
    await app3.openProject(dir);
    const h = await app3.host();
    const say = (host: any, text: string) => new Promise<void>((resolve) => { const off = host.subscribe((e: any) => e.t === "idle" && (off(), resolve())); host.prompt(text); });
    // Each new session's first reply is followed by its naming call.
    faux.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("Session A"), fauxAssistantMessage("second"), fauxAssistantMessage("Session B"), fauxAssistantMessage("side reply")]);
    await say(h, "session A");
    const a = (await call3("state")).sessionFile;
    await call3("session.new");
    await say(h, "session B");
    const b = (await call3("state")).sessionFile;

    const side = await call3("session.openSide", { path: a });
    assert.equal(side.side, true);
    assert.equal(side.sessionFile, a);
    assert.equal((await call3("session.openSide", { path: a })).id, side.id, "the same session is not opened twice");
    const st = await call3("state", { projectId: side.id });
    assert.equal(st.child.side, true);
    assert.ok(st.tools.includes("start_session"), "a side session is a full session");
    await say(await app3.host(side.id), "more in A");
    assert.match(JSON.stringify((await call3("snapshot", { projectId: side.id })).messages), /side reply/);
    assert.equal((await call3("state")).sessionFile, b, "the project's own session is untouched");
    await assert.rejects(call3("session.openSide", { path: "/etc/passwd" }), /unknown session/);
    await assert.rejects(call3("session.openSide", { projectId: side.id }), /project's own session/);

    const fresh = await call3("session.openSide", {});
    assert.notEqual(fresh.sessionFile, a);
    for (const c of await call3("children.list")) await call3("children.stop", { id: c.id });
    assert.deepEqual(await call3("children.list"), []);
  } finally {
    await app3.dispose();
  }
});

test("api validation: symlinked folders, thinking levels, blank keys, project paths, error codes", async () => {
  const dir = path.join(proj, "links");
  fs.mkdirSync(path.join(dir, "sub"), { recursive: true });
  fs.symlinkSync("sub", path.join(dir, "sublink"));
  fs.symlinkSync("missing", path.join(dir, "broken"));
  try {
    const list = await call("files.list", { dir: "links" });
    assert.deepEqual(Object.fromEntries(list.map((e: any) => [e.name, e.dir])), { sub: true, sublink: true, broken: false });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const before = (await call("state")).thinking;
  await assert.rejects(call("thinking.set", { level: "ultra-mega" }), /unsupported thinking level/);
  assert.equal((await call("state")).thinking, before);
  await call("thinking.set", { level: "off" });
  await assert.rejects(call("providers.setKey", { provider: "test", key: "   " }), /key required/);
  await assert.rejects(call("projects.open", { path: "" }), /must be absolute/);
  await assert.rejects(call("projects.open", { path: "proj" }), /must be absolute/);
  await assert.rejects(call("state", { projectId: "nope" }), (e: any) => e.code === "not_found");
  await assert.rejects(call("session.open", { path: "/nope.jsonl" }), (e: any) => e.code === "not_found");
});

test("agent hooks run with secret-looking variables removed (#13)", async () => {
  const { runHooks } = await import("../src/features/agent-hooks.ts");
  const out = path.join(proj, "hook-env.txt");
  process.env.FAKE_SECRET_TOKEN = "leak";
  process.env.DATABASE_URL = "postgres://u:hunter2@db/app";
  try {
    await runHooks({ PreToolUse: [{ hooks: [{ command: `env > ${JSON.stringify(out)}` }] }] }, "PreToolUse", "bash", {}, proj);
    const env = fs.readFileSync(out, "utf8");
    assert.doesNotMatch(env, /FAKE_SECRET_TOKEN|hunter2/);
    assert.match(env, /CLAUDE_PROJECT_DIR=/);
  } finally {
    delete process.env.FAKE_SECRET_TOKEN;
    delete process.env.DATABASE_URL;
    fs.rmSync(out, { force: true });
  }
});

test("git.status caps the list and counts lines for only a few untracked files (#18)", async () => {
  const { gitStatus } = await import("../src/features/workspace.ts");
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "harness-many-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: repo });
    fs.mkdirSync(path.join(repo, "gen"));
    for (let i = 0; i < 1500; i++) fs.writeFileSync(path.join(repo, "gen", `f${i}.txt`), "a\nb\n");
    const st = await gitStatus(repo);
    assert.equal(st.files.length, 1000);
    assert.equal(st.more, 500);
    assert.equal(st.files.filter((f: any) => f.added).length, 200);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("git.branches, git.prs and git.checkout list, create, switch and validate branches", async () => {
  const initial = await call("git.branches");
  assert.equal(initial.repo, true);
  assert.ok(initial.current);
  assert.ok(initial.branches.some((b: any) => b.name === initial.current && b.current));

  const prs = await call("git.prs");
  assert.deepEqual(prs.prs, []);
  assert.equal(prs.unavailable, "no_remote");

  // Create and switch to a new branch, then switch back.
  const created = await call("git.checkout", { branch: "feat/branch-picker-test", create: true });
  assert.equal(created.branch, "feat/branch-picker-test");
  assert.equal(created.state.branch, "feat/branch-picker-test");
  assert.equal((await call("state")).branch, "feat/branch-picker-test");

  const after = await call("git.branches");
  assert.equal(after.current, "feat/branch-picker-test");
  assert.ok(after.branches.some((b: any) => b.name === initial.current && !b.current));

  const back = await call("git.checkout", { branch: initial.current });
  assert.equal(back.branch, initial.current);
  assert.equal((await call("state")).branch, initial.current);

  // Validation rejects unsafe branch names and invalid PR numbers.
  await assert.rejects(call("git.checkout", { branch: "--detach" }), /invalid branch/);
  await assert.rejects(call("git.checkout", { branch: "bad..name" }), /invalid branch/);
  await assert.rejects(call("git.checkout", { branch: "bad name" }), /invalid branch/);
  await assert.rejects(call("git.checkout", { pr: 0 }), /invalid PR number/);
  await assert.rejects(call("git.checkout", { pr: -5 }), /invalid PR number/);
});
