/**
 * Runs the main-process bridge (SidecarClient) against the real, bundled
 * sidecar (dist/sidecar.mjs, built by scripts/build.mjs) with the offline demo
 * model. Also prints the startup / latency measurements.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { SidecarClient, SidecarError } from "../src/sidecar-client.ts";
import type { SidecarStatus, WireEvent } from "../src/sidecar-client.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const bundle = path.join(here, "..", "dist", "sidecar.mjs");
if (!fs.existsSync(bundle)) throw new Error("run `npm run build` in apps/desktop first (dist/sidecar.mjs missing)");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "harness-desktop-"));
const home = path.join(tmp, "home");
const proj = path.join(tmp, "proj");
fs.mkdirSync(home);
fs.mkdirSync(proj);
fs.writeFileSync(path.join(proj, "README.md"), "# demo\n\nTODO: something\n");
const env = { ...process.env, HOME: home, USERPROFILE: home, HARNESS_HOME: path.join(home, ".harness"), PI_OFFLINE: "1" };

const clients: SidecarClient[] = [];
after(async () => {
  await Promise.all(clients.map((c) => c.stop()));
  fs.rmSync(tmp, { recursive: true, force: true });
});

function client(extra: Partial<ConstructorParameters<typeof SidecarClient>[0]> = {}) {
  const c = new SidecarClient({ command: process.execPath, args: [bundle, "--stdio", "--demo"], env, backoffBaseMs: 50, ...extra });
  c.on("stderr", () => {});
  clients.push(c);
  return c;
}

function waitFor<T>(c: SidecarClient, ev: "events" | "status", pred: (v: any) => T | undefined, ms = 15_000): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => (c.off(ev, fn), reject(new Error(`timeout waiting for ${ev}`))), ms);
    const fn = (v: any) => {
      const r = pred(v);
      if (r !== undefined) (clearTimeout(t), c.off(ev, fn), resolve(r));
    };
    c.on(ev, fn);
  });
}

test("bridge: open a project, read state, stream a demo prompt", async () => {
  const c = client();
  const st = await c.start();
  assert.equal(st.state, "ready");
  assert.ok(st.pid);
  console.log(`  # sidecar cold start (spawn → ready): ${st.startupMs}ms`);

  let t = performance.now();
  const p = (await c.call("projects.open", { path: proj })) as any;
  console.log(`  # projects.open (first, starts pi runtime): ${Math.round(performance.now() - t)}ms`);
  assert.equal(p.path, fs.realpathSync(proj) === proj ? proj : p.path);
  assert.equal(p.name, "proj");
  t = performance.now();
  await c.call("projects.open", { path: proj });
  console.log(`  # projects.open (again): ${(performance.now() - t).toFixed(1)}ms`);

  t = performance.now();
  const list = (await c.call("projects.list")) as any[];
  console.log(`  # projects.list round trip: ${(performance.now() - t).toFixed(1)}ms`);
  assert.ok(list.some((x) => x.id === p.id && x.open));

  const state = (await c.call("state", { projectId: p.id })) as any;
  assert.equal(state.projectId, p.id);
  assert.equal(state.model?.provider, "demo");
  assert.equal(state.busy, false);

  const events: WireEvent[] = [];
  c.on("events", (b) => events.push(...b));
  const idle = waitFor(c, "events", (b: WireEvent[]) => b.find((e) => e.t === "idle" && e.p === p.id));
  const r = (await c.call("prompt", { projectId: p.id, text: "hello" })) as any;
  assert.equal(r.status, "started");
  await idle;
  const kinds = new Set(events.map((e) => e.t));
  for (const k of ["busy", "msg", "a_start", "delta", "a_end", "idle"]) assert.ok(kinds.has(k), `missing ${k} event`);
  assert.ok(events.every((e) => e.t === "projects" || e.p === p.id), "events are tagged with the project id");
  const text = events.filter((e) => e.t === "delta" && e.k === "text").map((e) => e.d).join("");
  assert.match(text, /offline demo model/);
});

test("bundle: bundled plugins resolve from dist/plugins", async () => {
  const c = client();
  await c.start();
  const market = (await c.call("plugins.marketplace")) as any[];
  assert.ok(market.length >= 1, "marketplace lists bundled plugins");
  const theme = market.find((m) => m.id === "theme-nord") ?? market[0];
  const installed = (await c.call("plugins.install", { source: theme.source })) as any[];
  assert.ok(installed.some((p) => p.id === theme.id));
});

test("bridge: errors carry the sidecar code", async () => {
  const c = client();
  await c.start();
  await assert.rejects(c.call("nope.nothing"), (e: any) => e instanceof SidecarError && e.code === "not_found");
  await assert.rejects(c.call("projects.open", { path: 42 }), (e: any) => e.code === "bad_request");
  await assert.rejects(c.call("projects.open", { path: path.join(tmp, "missing") }), (e: any) => /not a folder/.test(e.message));
});

test("bridge: restarts a crashed sidecar with backoff and keeps serving calls", async () => {
  const c = client();
  const first = await c.start();
  const statuses: SidecarStatus[] = [];
  c.on("status", (s) => statuses.push({ ...s }));
  const inflight = c.call("projects.list");
  process.kill(first.pid!, "SIGKILL");
  // in-flight call either raced the kill and succeeded, or was rejected as sidecar_exited
  await inflight.catch((e) => assert.equal(e.code, "sidecar_exited"));
  const ready = await waitFor(c, "status", (s: SidecarStatus) => (s.state === "ready" ? s : undefined));
  assert.notEqual(ready.pid, first.pid);
  assert.equal(ready.restarts, 1);
  assert.deepEqual(statuses.map((s) => s.state), ["restarting", "starting", "ready"]);
  // Windows has no signals: a killed process reports a null signal.
  if (process.platform !== "win32") assert.equal(statuses[0].signal, "SIGKILL");
  // projects persisted by the sidecar survive the restart
  const list = (await c.call("projects.list")) as any[];
  assert.ok(list.some((x) => x.name === "proj"));
});

test("bridge: gives up after repeated start failures", async () => {
  const c = client({ command: process.execPath, args: ["-e", "process.exit(3)"], maxConsecutiveFailures: 2, backoffBaseMs: 10 });
  await assert.rejects(c.start(), (e: any) => e.code === "sidecar_unavailable");
  assert.equal(c.status.state, "failed");
  assert.equal(c.status.exitCode, 3);
  await assert.rejects(c.call("projects.list"), (e: any) => e.code === "sidecar_unavailable");
});

test("bridge: stop() shuts the sidecar down cleanly", async () => {
  const c = client();
  const st = await c.start();
  await c.stop();
  assert.equal(c.status.state, "stopped");
  assert.throws(() => process.kill(st.pid!, 0));
  await assert.rejects(c.call("projects.list"), (e: any) => e.code === "sidecar_unavailable");
});
