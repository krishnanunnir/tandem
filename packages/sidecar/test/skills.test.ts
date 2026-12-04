/** Skills: ~/.claude/skills and project .claude/skills, the Skill tool, `/name args`, and the list in state. */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "harness-skills-")));
process.env.HOME = path.join(base, "home");
process.env.USERPROFILE = process.env.HOME;
process.env.PI_CODING_AGENT_DIR = path.join(base, "agent");
process.env.HARNESS_HOME = path.join(base, "harness");
process.env.PI_OFFLINE = "1";
for (const k of Object.keys(process.env)) if (/^(AWS_|AZURE_|GOOGLE_APPLICATION|ANTHROPIC_|OPENAI_)/.test(k)) delete process.env[k];

const { fauxAssistantMessage, fauxProvider, fauxToolCall } = await import("@earendil-works/pi-ai");
const { App } = await import("../src/app.ts");
const { dispatch } = await import("../src/api.ts");

const proj = path.join(base, "proj");
let app: any;
let faux: any;
const call = (method: string, params: any = {}) => dispatch(app, method, params) as Promise<any>;
const textOf = (m: any) => (typeof m?.content === "string" ? m.content : (m?.content ?? []).map((b: any) => b.text ?? "").join(""));
const skill = (dir: string, name: string, fm: string, body: string) => {
  fs.mkdirSync(path.join(dir, name), { recursive: true });
  fs.writeFileSync(path.join(dir, name, "SKILL.md"), `---\nname: ${name}\n${fm}---\n${body}\n`);
};

async function run(text: string) {
  const idle = new Promise<void>((resolve) => {
    const off = app.subscribe((e: any) => { if (e.t === "idle") { off(); resolve(); } });
  });
  await call("prompt", { text });
  await idle;
}

before(async () => {
  skill(path.join(process.env.HOME!, ".claude", "skills"), "greet", "description: Greets people warmly\nallowed-tools: Read\n", "USER-SKILL-BODY");
  skill(path.join(process.env.HOME!, ".claude", "skills"), "deploy", "description: Deploys the app\ndisable-model-invocation: true\n", "DEPLOY-BODY");
  skill(path.join(proj, ".claude", "skills"), "proj-lint", "description: Project lint rules\n", "PROJECT-SKILL-BODY");
  app = await App.create({ offline: true, ephemeral: true, storeFile: path.join(base, "state.json"), setupModels: (rt: any) => {
    faux = fauxProvider({ provider: "test", models: [{ id: "m1" }], tokensPerSecond: 1e6 });
    rt.registerNativeProvider(faux.provider);
    return { provider: "test", id: "m1" };
  } });
  await app.openProject(proj);
});
after(async () => app?.dispose());

test("discovery: user skills always, project .claude/skills once trusted", async () => {
  let st = await call("state");
  assert.deepEqual(st.skills.map((s: any) => s.name).sort(), ["deploy", "greet"]);
  const greet = st.skills.find((s: any) => s.name === "greet");
  assert.equal(greet.description, "Greets people warmly");
  assert.equal(greet.scope, "user");
  assert.equal(greet.path, path.join("~", ".claude", "skills", "greet", "SKILL.md"));
  assert.equal(st.skills.find((s: any) => s.name === "deploy").userOnly, true);
  assert.ok(st.trust.resources.includes(".claude/skills"));
  assert.ok(st.tools.includes("Skill"));

  await call("trust.set", { trusted: true });
  st = await call("state");
  const p = st.skills.find((s: any) => s.name === "proj-lint");
  assert.equal(p?.scope, "project");
});

test("the agent sees the skill list and loads one with the Skill tool, without asking", async () => {
  await call("session.rename", { name: "Skills test" });
  await call("mode.set", { mode: "ask" });
  let sys = "";
  faux.setResponses([
    (ctx: any) => {
      sys = JSON.stringify(ctx);
      return fauxAssistantMessage([fauxToolCall("Skill", { skill: "greet", args: "Bob" }), fauxToolCall("Skill", { skill: "deploy" })], { stopReason: "toolUse" });
    },
    (ctx: any) => fauxAssistantMessage(`results: ${ctx.messages.filter((m: any) => m.role === "toolResult").map(textOf).join(" | ")}`),
  ]);
  await run("say hi");
  assert.match(sys, /Greets people warmly/);
  assert.match(sys, /Use the Skill tool to load a skill/);
  assert.doesNotMatch(sys, /Deploys the app/); // disable-model-invocation hides it from the model
  const { messages, approvals } = await call("snapshot");
  assert.equal(approvals.length, 0);
  const last = messages.at(-1).blocks[0].text;
  assert.match(last, /<skill name="greet"[^]*USER-SKILL-BODY[^]*<\/skill>\n\nBob/);
  assert.match(last, /can only be run by the user \(\/deploy\)/);
});

test("/name args runs a skill, as the user typed it in the transcript", async () => {
  let seen = "";
  faux.setResponses([(ctx: any) => {
    seen = textOf(ctx.messages.findLast((m: any) => m.role === "user"));
    return fauxAssistantMessage("done");
  }]);
  await run("/deploy to staging");
  assert.match(seen, /^<skill name="deploy"[^]*DEPLOY-BODY[^]*<\/skill>\n\nto staging$/);
  const { messages } = await call("snapshot");
  assert.equal(messages.findLast((m: any) => m.role === "user").text, "/deploy to staging");

  // Not a skill: sent as typed.
  faux.setResponses([(ctx: any) => fauxAssistantMessage("plain")]);
  await run("/nope here");
  assert.equal((await call("snapshot")).messages.findLast((m: any) => m.role === "user").text, "/nope here");
});

test("skillCommand: a run skill reads as /name args, even when cut short (session titles)", async () => {
  const { skillCommand } = await import("../src/host.ts");
  assert.equal(skillCommand('<skill name="x" location="/s/SKILL.md">\nbody\n</skill>\n\ndo it'), "/x do it");
  assert.equal(skillCommand('<skill name="x" location="/s/SKILL.md">\nbody\n</skill>'), "/x");
  assert.equal(skillCommand('<skill name="x" location="/s/SKILL.md">\nbody that was trunc'), "/x");
  assert.equal(skillCommand("plain text"), "plain text");
});
