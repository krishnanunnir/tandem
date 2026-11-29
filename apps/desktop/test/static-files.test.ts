import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { contentSecurityPolicy, renderIndex, resolveStatic } from "../src/static-files.ts";

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "harness-static-")));
const root = path.join(tmp, "dist");
fs.mkdirSync(path.join(root, "assets"), { recursive: true });
fs.writeFileSync(path.join(root, "index.html"), '<meta name="harness-token" content="__HARNESS_TOKEN__"><b>__HARNESS_VERSION__</b>');
fs.writeFileSync(path.join(root, "assets", "app-1234.js"), "console.log(1)");
fs.writeFileSync(path.join(tmp, "secret.txt"), "nope");
fs.symlinkSync(path.join(tmp, "secret.txt"), path.join(root, "link.txt"));

test("serves files under the root with types and cache hints", () => {
  const r = resolveStatic(root, "/assets/app-1234.js");
  assert.equal(r.kind, "file");
  if (r.kind === "file") {
    assert.equal(r.type, "text/javascript; charset=utf-8");
    assert.equal(r.immutable, true);
  }
  assert.equal(resolveStatic(root, "/").kind, "index");
  assert.equal(resolveStatic(root, "/sessions/abc").kind, "index", "SPA fallback");
  assert.equal(resolveStatic(root, "/missing.png").kind, "not_found");
});

test("blocks traversal, encoded traversal and symlink escapes", () => {
  for (const p of ["/../secret.txt", "/..%2fsecret.txt", "/%2e%2e/secret.txt", "/assets/..%2f..%2fsecret.txt", "/..\\secret.txt", "/link.txt", "/%00", "/%E0%A4%A"]) {
    const r = resolveStatic(root, p);
    assert.ok(r.kind === "forbidden" || r.kind === "not_found" || (r.kind === "index" && !p.includes("secret")), `${p} → ${r.kind}`);
    if (r.kind === "file") assert.fail(`${p} served ${r.file}`);
  }
});

test("index placeholders and CSP", () => {
  assert.equal(renderIndex(path.join(root, "index.html"), "1.2.3"), '<meta name="harness-token" content=""><b>1.2.3</b>');
  assert.doesNotMatch(contentSecurityPolicy(false), /unsafe-inline'; style|script-src 'self' 'unsafe-inline'/);
  assert.match(contentSecurityPolicy(true), /script-src 'self' 'unsafe-inline'/);
});
