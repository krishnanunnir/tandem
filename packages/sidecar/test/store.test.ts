import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Store } from "../src/store.ts";

const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "harness-store-")), "state.json");

test("a corrupt state.json is moved aside, not overwritten (#14)", () => {
  const file = tmp();
  fs.writeFileSync(file, '{"projects":[{"id":"a","pa');
  const s = new Store(file);
  assert.deepEqual(s.data.projects, []);
  const backups = fs.readdirSync(path.dirname(file)).filter((f) => f.startsWith("state.json.corrupt-"));
  assert.equal(backups.length, 1);
  assert.equal(fs.readFileSync(path.join(path.dirname(file), backups[0]), "utf8"), '{"projects":[{"id":"a","pa');
});

test("malformed entries are dropped one by one (#14)", () => {
  const file = tmp();
  fs.writeFileSync(file, JSON.stringify({
    projects: [null, { id: "x" }, 5, { id: "a", path: "/a", name: "a", lastOpened: 1 }],
    sessions: { s1: { pinned: true }, s2: null },
    sections: { "/a": [{ id: "k", name: "K" }, null], "/b": "nope" },
    settings: ["not", "an", "object"],
  }));
  const s = new Store(file);
  assert.deepEqual(s.data.projects.map((p) => p.id), ["a"]);
  assert.deepEqual(s.data.sessions, { s1: { pinned: true } });
  assert.deepEqual(s.data.sections, { "/a": [{ id: "k", name: "K" }] });
  assert.deepEqual(s.data.settings, {});
});
