import assert from "node:assert/strict";
import { test } from "node:test";
import { lineDiff } from "../src/diff.ts";

test("lineDiff produces exact minimal edits with prefix/suffix fast path", () => {
  assert.deepEqual(lineDiff("a\nb\nc", "a\nb\nc"), [
    { t: "same", s: "a" },
    { t: "same", s: "b" },
    { t: "same", s: "c" },
  ]);
  assert.deepEqual(lineDiff("a\nb\nc\nd", "a\nB\nc\nd"), [
    { t: "same", s: "a" },
    { t: "del", s: "b" },
    { t: "add", s: "B" },
    { t: "same", s: "c" },
    { t: "same", s: "d" },
  ]);
  assert.deepEqual(lineDiff("one\ntwo", "one\nmid\ntwo"), [
    { t: "same", s: "one" },
    { t: "add", s: "mid" },
    { t: "same", s: "two" },
  ]);
  assert.deepEqual(lineDiff("one\nmid\ntwo", "one\ntwo"), [
    { t: "same", s: "one" },
    { t: "del", s: "mid" },
    { t: "same", s: "two" },
  ]);
});
