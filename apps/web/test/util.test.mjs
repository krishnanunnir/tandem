import assert from "node:assert/strict";
import { test } from "node:test";
import { shortAgo } from "../src/util.ts";

test("shortAgo buckets ages for sidebar rows", () => {
  const now = Date.UTC(2026, 10, 30, 12);
  assert.equal(shortAgo(now - 10_000, now), "now");
  assert.equal(shortAgo(now - 5 * 60_000, now), "5m");
  assert.equal(shortAgo(now - 3 * 3600_000, now), "3h");
  assert.equal(shortAgo(now - 2 * 86400_000, now), "2d");
  assert.match(shortAgo(now - 30 * 86400_000, now), /Oct/);
  assert.equal(shortAgo(now + 5000, now), "now"); // clock skew
});
