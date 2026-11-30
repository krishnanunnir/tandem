import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { CompositeCredentialStore, CRED_KEY_ENV, credentialKeyFromEnv, EncryptedCredentialStore, piAuthStorage } from "../src/credentials.ts";

function tmpFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-cred-"));
  return path.join(dir, "sub", "credentials.enc");
}

test("round-trips credentials through an encrypted file", async () => {
  const file = tmpFile();
  const key = crypto.randomBytes(32);
  const s = new EncryptedCredentialStore(file, key);
  assert.equal(await s.read("anthropic"), undefined);
  assert.deepEqual(await s.list(), []);

  const out = await s.modify("anthropic", async (cur) => {
    assert.equal(cur, undefined);
    return { type: "api_key", key: "sk-ant-SECRET" };
  });
  assert.deepEqual(out, { type: "api_key", key: "sk-ant-SECRET" });
  await s.modify("openai", async () => ({ type: "oauth", access: "a", refresh: "r", expires: 1 }));

  const raw = fs.readFileSync(file, "utf8");
  assert.ok(!raw.includes("SECRET"), "plaintext must not hit disk");
  assert.equal(JSON.parse(raw).alg, "aes-256-gcm");
  if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600);

  // A fresh store with the same key sees the same data.
  const s2 = new EncryptedCredentialStore(file, key);
  assert.deepEqual(await s2.read("anthropic"), { type: "api_key", key: "sk-ant-SECRET" });
  assert.deepEqual([...(await s2.list())].sort((a, b) => a.providerId.localeCompare(b.providerId)), [
    { providerId: "anthropic", type: "api_key" },
    { providerId: "openai", type: "oauth" },
  ]);

  // undefined from fn leaves the entry unchanged and returns the current value.
  assert.deepEqual(await s2.modify("anthropic", async () => undefined), { type: "api_key", key: "sk-ant-SECRET" });

  await s2.delete("anthropic");
  assert.equal(await s2.read("anthropic"), undefined);
  assert.equal(await new EncryptedCredentialStore(file, key).read("anthropic"), undefined);
  assert.ok(await new EncryptedCredentialStore(file, key).read("openai"));
  // no temp files left behind
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ["credentials.enc"]);
});

test("wrong key or tampered file rejects and never overwrites", async () => {
  const file = tmpFile();
  const key = crypto.randomBytes(32);
  await new EncryptedCredentialStore(file, key).modify("x", async () => ({ type: "api_key", key: "k" }));
  const before = fs.readFileSync(file, "utf8");

  const wrong = new EncryptedCredentialStore(file, crypto.randomBytes(32));
  await assert.rejects(wrong.read("x"), /cannot decrypt/);
  await assert.rejects(wrong.modify("y", async () => ({ type: "api_key", key: "k2" })), /cannot decrypt/);
  assert.equal(fs.readFileSync(file, "utf8"), before);

  const o = JSON.parse(before);
  const data = Buffer.from(o.data, "base64");
  data[0] ^= 1;
  fs.writeFileSync(file, JSON.stringify({ ...o, data: data.toString("base64") }));
  await assert.rejects(new EncryptedCredentialStore(file, key).list(), /cannot decrypt/);
});

test("modify is serialized per provider (no lost updates)", async () => {
  const file = tmpFile();
  const s = new EncryptedCredentialStore(file, crypto.randomBytes(32));
  const bump = () =>
    s.modify("p", async (cur: any) => {
      const n = Number(cur?.key ?? 0);
      await new Promise((r) => setTimeout(r, 2));
      return { type: "api_key", key: String(n + 1) };
    });
  const other = s.modify("q", async () => ({ type: "api_key", key: "q" }));
  await Promise.all([bump(), bump(), bump(), bump(), bump(), other]);
  assert.deepEqual(await s.read("p"), { type: "api_key", key: "5" });
  assert.deepEqual(await s.read("q"), { type: "api_key", key: "q" });

  // a failing fn does not poison the chain
  await assert.rejects(s.modify("p", async () => { throw new Error("boom"); }), /boom/);
  assert.deepEqual(await s.modify("p", async () => ({ type: "api_key", key: "6" })), { type: "api_key", key: "6" });
});

test("abort signal rejects queued work", async () => {
  const s = new EncryptedCredentialStore(tmpFile(), crypto.randomBytes(32));
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(s.read("p", { signal: ac.signal }));
  await assert.rejects(s.modify("p", async () => ({ type: "api_key", key: "1" }), { signal: ac.signal }));
  assert.equal(await s.read("p"), undefined);
});

test("credentialKeyFromEnv reads and removes the key", () => {
  const key = crypto.randomBytes(32);
  const env: NodeJS.ProcessEnv = { [CRED_KEY_ENV]: key.toString("base64"), OTHER: "1" };
  assert.deepEqual(credentialKeyFromEnv(env), key);
  assert.equal(CRED_KEY_ENV in env, false);
  assert.equal(credentialKeyFromEnv(env), undefined);

  const bad: NodeJS.ProcessEnv = { [CRED_KEY_ENV]: Buffer.alloc(8).toString("base64") };
  assert.equal(credentialKeyFromEnv(bad), undefined);
  assert.equal(CRED_KEY_ENV in bad, false);

  process.env[CRED_KEY_ENV] = key.toString("base64");
  assert.deepEqual(credentialKeyFromEnv(), key);
  assert.equal(process.env[CRED_KEY_ENV], undefined);
});

test("App uses the encrypted store only for Tandem-only providers; auth.json stays the source for pi's", async () => {
  const { randomBytes } = await import("node:crypto");
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "harness-app-cred-"));
  fs.mkdirSync(path.join(base, "agent"), { recursive: true });
  fs.writeFileSync(path.join(base, "agent", "auth.json"), JSON.stringify({ anthropic: { type: "api_key", key: "sk-test-123" } }));
  const key = randomBytes(32);
  // A stale copy left by the old copy-in must be dropped, never used.
  const encFile = path.join(base, "h", "credentials.enc");
  await new EncryptedCredentialStore(encFile, key).modify("anthropic", async () => ({ type: "api_key", key: "sk-stale" }));
  process.env.HARNESS_CRED_KEY = key.toString("base64");
  const { App } = await import("../src/app.ts");
  const app = await App.create({ offline: true, agentDir: path.join(base, "agent"), storeFile: path.join(base, "h", "state.json") });
  assert.equal(app.credentialStorage, "keychain");
  assert.equal(process.env.HARNESS_CRED_KEY, undefined); // never visible to tools
  const models = await app.listModels();
  assert.ok(models.providers.find((p: any) => p.id === "anthropic")?.stored);
  assert.deepEqual(await new EncryptedCredentialStore(encFile, key).list(), []);
  await app.dispose();
});

async function composite() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-composite-"));
  const authPath = path.join(dir, "agent", "auth.json");
  fs.mkdirSync(path.dirname(authPath), { recursive: true });
  const oauth = { type: "oauth", access: "acc-pi", refresh: "ref-pi", expires: 1 };
  fs.writeFileSync(authPath, JSON.stringify({ anthropic: oauth }));
  const local = new EncryptedCredentialStore(path.join(dir, "credentials.enc"), crypto.randomBytes(32));
  await local.modify("anthropic", async () => ({ type: "oauth", access: "acc-old", refresh: "ref-dead", expires: 1 }));
  const store = new CompositeCredentialStore(await piAuthStorage(authPath), local);
  return { authPath, local, store, oauth };
}

test("composite: a provider in auth.json is read from there, not the older encrypted copy", async () => {
  const { store, oauth } = await composite();
  assert.deepEqual(await store.read("anthropic"), oauth);
  assert.deepEqual((await store.list()).map((c) => c.providerId), ["anthropic"]);
});

test("composite: a refreshed credential for an auth.json provider is written to auth.json", async () => {
  const { authPath, local, store } = await composite();
  const next = { type: "oauth", access: "acc-new", refresh: "ref-new", expires: 2 } as const;
  await store.modify("anthropic", async (cur: any) => {
    assert.equal(cur.refresh, "ref-pi");
    return next;
  });
  assert.deepEqual(JSON.parse(fs.readFileSync(authPath, "utf8")).anthropic, next);
  assert.equal(((await local.read("anthropic")) as any).refresh, "ref-dead"); // untouched; dropShadowed removes it
  await store.dropShadowed();
  assert.equal(await local.read("anthropic"), undefined);
});

test("composite: a Tandem-only provider goes to the encrypted store", async () => {
  const { authPath, local, store } = await composite();
  await store.modify("openrouter", async () => ({ type: "api_key", key: "sk-or-fake" }));
  assert.deepEqual(await local.read("openrouter"), { type: "api_key", key: "sk-or-fake" });
  assert.equal(JSON.parse(fs.readFileSync(authPath, "utf8")).openrouter, undefined);
  assert.deepEqual((await store.list()).map((c) => c.providerId).sort(), ["anthropic", "openrouter"]);
});
