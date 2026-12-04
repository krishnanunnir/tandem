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

test("skills CRUD: create, read with companion files, save, reload, and delete", async () => {
  // Reject invalid skill names and blank descriptions.
  await assert.rejects(() => call("skills.create", { name: "Bad_Name", description: "desc" }), /lowercase letters/);
  await assert.rejects(() => call("skills.create", { name: "valid-one", description: "   " }), /description is required/);

  // Create a user skill with YAML-special characters in description and manual-only flag.
  const created = await call("skills.create", {
    name: "release-notes",
    scope: "user",
    description: "Draft release notes: summarize PRs & commits",
    body: "# Release notes\n\nGroup changes by area.",
    userOnly: true,
  });
  assert.equal(created.name, "release-notes");
  assert.equal(created.scope, "user");
  const listed = created.state.skills.find((s: any) => s.name === "release-notes");
  assert.ok(listed);
  assert.equal(listed.description, "Draft release notes: summarize PRs & commits");
  assert.equal(listed.userOnly, true);

  // Duplicate name is rejected.
  await assert.rejects(() => call("skills.create", { name: "release-notes", description: "dup" }), /already exists/);

  // Add a companion file inside the skill directory and verify skills.read returns it.
  const skillDir = path.join(process.env.PI_CODING_AGENT_DIR!, "skills", "release-notes");
  fs.mkdirSync(path.join(skillDir, "scripts"), { recursive: true });
  fs.writeFileSync(path.join(skillDir, "scripts", "gen.sh"), "#!/bin/sh\necho hi\n");

  const detail = await call("skills.read", { name: "release-notes" });
  assert.equal(detail.name, "release-notes");
  assert.equal(detail.editable, true);
  assert.equal(detail.userOnly, true);
  assert.match(detail.body, /Group changes by area\./);
  assert.deepEqual(detail.files, ["scripts/gen.sh"]);

  // Save updated SKILL.md (and reject frontmatter missing description).
  await assert.rejects(() => call("skills.save", { name: "release-notes", raw: "---\nname: release-notes\n---\nbody\n" }), /non-empty description/);
  const updatedRaw = "---\nname: release-notes\ndescription: Updated release summary\n---\n\nUpdated instructions.\n";
  const saved = await call("skills.save", { name: "release-notes", raw: updatedRaw });
  assert.equal(saved.name, "release-notes");
  const afterSave = saved.state.skills.find((s: any) => s.name === "release-notes");
  assert.equal(afterSave.description, "Updated release summary");
  assert.equal(afterSave.userOnly, undefined);

  // Reload picks up external edits.
  fs.writeFileSync(path.join(skillDir, "SKILL.md"), "---\nname: release-notes\ndescription: External edit\n---\n\nEdited on disk.\n");
  const reloaded = await call("skills.reload");
  assert.equal(reloaded.skills.find((s: any) => s.name === "release-notes")?.description, "External edit");

  // Create a project-scoped skill (project is already trusted from earlier test).
  const projCreated = await call("skills.create", {
    name: "repo-check",
    scope: "project",
    description: "Run repository checks",
    body: "Run tests before pushing.",
  });
  assert.equal(projCreated.state.skills.find((s: any) => s.name === "repo-check")?.scope, "project");

  // Delete both created skills and verify removal from disk and state.
  const afterDel1 = await call("skills.delete", { name: "release-notes" });
  assert.equal(afterDel1.skills.find((s: any) => s.name === "release-notes"), undefined);
  assert.equal(fs.existsSync(skillDir), false);

  const afterDel2 = await call("skills.delete", { name: "repo-check" });
  assert.equal(afterDel2.skills.find((s: any) => s.name === "repo-check"), undefined);
});
