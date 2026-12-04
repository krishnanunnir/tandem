import assert from "node:assert/strict";
import { test } from "node:test";
import { extensionCommands, shortAgo, shortTitle, skillCommands } from "../src/util.ts";

test("shortAgo buckets ages for sidebar rows", () => {
  const now = Date.UTC(2026, 10, 30, 12);
  assert.equal(shortAgo(now - 10_000, now), "now");
  assert.equal(shortAgo(now - 5 * 60_000, now), "5m");
  assert.equal(shortAgo(now - 3 * 3600_000, now), "3h");
  assert.equal(shortAgo(now - 2 * 86400_000, now), "2d");
  assert.match(shortAgo(now - 30 * 86400_000, now), /Oct/);
  assert.equal(shortAgo(now + 5000, now), "now"); // clock skew
});

test("skillCommands: skills join the / menu and send /name args to the agent", () => {
  const sent = [];
  const skills = [{ name: "pdf", description: "Read PDFs" }, { name: "new", description: "Clashes with /new" }];
  const cmds = skillCommands(skills, ["/new", "/clear"], (t) => sent.push(t));
  assert.deepEqual(cmds.map((c) => [c.cmd, c.desc, c.arg, c.skill]), [["/pdf", "Read PDFs", true, true]]);
  cmds[0].run("report.pdf");
  cmds[0].run("");
  assert.deepEqual(sent, ["/pdf report.pdf", "/pdf"]);
  assert.deepEqual(skillCommands(undefined, [], () => {}), []);
});

test("extensionCommands: extension commands and prompt templates join / menu without clobbering built-ins", () => {
  const sent = [];
  const list = [
    { name: "ponytail", description: "Ponytail status", source: "extension" },
    { name: "review-pr", description: "PR checklist", source: "prompt" },
    { name: "new", description: "Clashes with built-in", source: "extension" },
  ];
  const cmds = extensionCommands(list, ["/new", "/clear"], (t) => sent.push(t));
  assert.deepEqual(cmds.map((c) => [c.cmd, c.arg, c.tag]), [
    ["/ponytail", false, "ext"],
    ["/review-pr", true, "prompt"],
  ]);
  cmds[0].run("");
  cmds[1].run("123");
  assert.deepEqual(sent, ["/ponytail", "/review-pr 123"]);
});

test("shortTitle turns verbose prompts into crisp 4-5 word titles", () => {
  assert.equal(shortTitle(""), "");
  assert.equal(shortTitle("(no messages)"), "");
  assert.equal(shortTitle("Go through the repo and make it super easy to use and clean and fast"), "Go through the repo");
  assert.equal(shortTitle("Hey, please help me fix the login redirect bug after OAuth sign in."), "Fix the login redirect bug");
  assert.equal(shortTitle("Add dark mode contrast fixes for buttons"), "Add dark mode contrast fixes");
  assert.equal(shortTitle("/review src/auth.ts"), "/review src/auth.ts");
  assert.equal(shortTitle("Check https://example.com/foo/bar for broken links in docs"), "Check for broken links");
});
