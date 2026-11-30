import assert from "node:assert/strict";
import { test } from "node:test";
import { shortAgo, skillCommands } from "../src/util.ts";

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
