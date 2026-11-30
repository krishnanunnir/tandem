/**
 * Encrypted credential storage (OS keychain parity for the desktop app).
 *
 * The Electron main process keeps a random 32-byte key sealed with the OS
 * keychain (`safeStorage`) and hands it to the sidecar in `HARNESS_CRED_KEY`.
 * `credentialKeyFromEnv()` takes it out of the environment immediately so
 * child processes (the agent's bash tool, MCP servers…) never inherit it.
 *
 * File format (JSON): `{"v":1,"alg":"aes-256-gcm","iv","tag","data"}`, all
 * base64; `data` decrypts to `{ [providerId]: Credential }`. Every write uses a
 * fresh IV and an atomic temp-file + rename, mode 0600.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "./fsutil.ts";
import type { AuthOperationOptions, Credential, CredentialInfo, CredentialStore } from "@earendil-works/pi-ai";

export const CRED_KEY_ENV = "HARNESS_CRED_KEY";
const AAD = Buffer.from("harness-credentials-v1");

/** Read the credential key from the environment and remove it so subprocesses never see it. */
export function credentialKeyFromEnv(env: NodeJS.ProcessEnv = process.env): Buffer | undefined {
  const raw = env[CRED_KEY_ENV];
  delete env[CRED_KEY_ENV];
  if (!raw) return undefined;
  const key = Buffer.from(raw, "base64");
  return key.length === 32 ? key : undefined;
}

export function encrypt(key: Buffer, plaintext: string): string {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", key, iv);
  c.setAAD(AAD);
  const data = Buffer.concat([c.update(plaintext, "utf8"), c.final()]);
  return JSON.stringify({ v: 1, alg: "aes-256-gcm", iv: iv.toString("base64"), tag: c.getAuthTag().toString("base64"), data: data.toString("base64") });
}

export function decrypt(key: Buffer, file: string): string {
  const o = JSON.parse(file);
  if (o?.v !== 1 || o?.alg !== "aes-256-gcm") throw new Error("unsupported credential file format");
  const d = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(o.iv, "base64"));
  d.setAAD(AAD);
  d.setAuthTag(Buffer.from(o.tag, "base64"));
  return Buffer.concat([d.update(Buffer.from(o.data, "base64")), d.final()]).toString("utf8");
}

function abortError(signal: AbortSignal) {
  return signal.reason instanceof Error ? signal.reason : Object.assign(new Error("aborted"), { name: "AbortError" });
}

/** Resolve `p`, or reject as soon as `signal` aborts (the underlying work still settles). */
function race<T>(p: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return p;
  if (signal.aborted) return Promise.reject(abortError(signal));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(
      (v) => (signal.removeEventListener("abort", onAbort), resolve(v)),
      (e) => (signal.removeEventListener("abort", onAbort), reject(e)),
    );
  });
}

export class EncryptedCredentialStore implements CredentialStore {
  readonly file: string;
  private key: Buffer;
  private cache: Map<string, Credential> | undefined;
  private chains = new Map<string, Promise<unknown>>();

  constructor(file: string, key: Buffer) {
    if (key.length !== 32) throw new Error("credential key must be 32 bytes");
    this.file = file;
    this.key = key;
  }

  /** Load (once) and decrypt. Throws on a corrupt file or wrong key: never silently overwritten. */
  private load(): Map<string, Credential> {
    if (this.cache) return this.cache;
    let raw: string | undefined;
    try {
      raw = fs.readFileSync(this.file, "utf8");
    } catch (err: any) {
      if (err?.code !== "ENOENT") throw err;
    }
    const map = new Map<string, Credential>();
    if (raw !== undefined && raw.trim()) {
      let obj: Record<string, Credential>;
      try {
        obj = JSON.parse(decrypt(this.key, raw));
      } catch (err: any) {
        throw new Error(`cannot decrypt ${this.file}: ${err?.message ?? err}`);
      }
      for (const [k, v] of Object.entries(obj ?? {})) if (v && typeof v === "object") map.set(k, v);
    }
    this.cache = map;
    return map;
  }

  private persist(map: Map<string, Credential>) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    writeFileAtomic(this.file, encrypt(this.key, JSON.stringify(Object.fromEntries(map))));
  }

  /** Serialize tasks per provider id; the chain is not released before active work settles. */
  private enqueue<T>(providerId: string, task: () => Promise<T>, options?: AuthOperationOptions): Promise<T> {
    const signal = options?.signal;
    const previous = this.chains.get(providerId) ?? Promise.resolve();
    const queued = (async () => {
      await previous.catch(() => {});
      signal?.throwIfAborted();
      return task();
    })();
    const tail = queued.catch(() => {});
    this.chains.set(providerId, tail);
    void tail.then(() => {
      if (this.chains.get(providerId) === tail) this.chains.delete(providerId);
    });
    return race(queued, signal);
  }

  async read(providerId: string, options?: AuthOperationOptions): Promise<Credential | undefined> {
    options?.signal?.throwIfAborted();
    const c = this.load().get(providerId);
    return c ? structuredClone(c) : undefined;
  }

  async list(options?: AuthOperationOptions): Promise<readonly CredentialInfo[]> {
    options?.signal?.throwIfAborted();
    return [...this.load()].map(([providerId, c]) => ({ providerId, type: c.type }));
  }

  modify(providerId: string, fn: (current: Credential | undefined) => Promise<Credential | undefined>, options?: AuthOperationOptions): Promise<Credential | undefined> {
    return this.enqueue(providerId, async () => {
      const current = this.load().get(providerId);
      const next = await fn(current ? structuredClone(current) : undefined);
      options?.signal?.throwIfAborted();
      if (next === undefined) return current ? structuredClone(current) : undefined;
      // Re-read the map after the await: other providers may have written meanwhile.
      const map = new Map(this.load());
      map.set(providerId, structuredClone(next));
      this.persist(map);
      this.cache = map;
      return structuredClone(next);
    }, options);
  }

  delete(providerId: string, options?: AuthOperationOptions): Promise<void> {
    return this.enqueue(providerId, async () => {
      const map = new Map(this.load());
      if (!map.delete(providerId)) return;
      this.persist(map);
      this.cache = map;
    }, options);
  }
}

/**
 * pi's own auth.json store (file locking, revision reloads, same format as the pi CLI).
 * shortcut: AuthStorage is not in pi-coding-agent's exports map, so it is loaded by file next to the
 * package entry; switch to a normal import once pi exports it.
 */
export async function piAuthStorage(authPath: string): Promise<CredentialStore> {
  const url = new URL("./core/auth-storage.js", import.meta.resolve("@earendil-works/pi-coding-agent"));
  const { AuthStorage } = await import(url.href);
  return AuthStorage.create(authPath);
}

/**
 * One source of truth per provider: anything in pi's auth.json is read and written there (OAuth
 * refresh tokens are single-use, so a second copy goes stale the moment either side refreshes);
 * only Tandem-only providers live in the encrypted store.
 */
export class CompositeCredentialStore implements CredentialStore {
  readonly pi: CredentialStore;
  readonly local: CredentialStore;
  constructor(pi: CredentialStore, local: CredentialStore) {
    this.pi = pi;
    this.local = local;
  }

  private async inPi(providerId: string, options?: AuthOperationOptions) {
    return (await this.pi.list(options)).some((c) => c.providerId === providerId);
  }

  async read(providerId: string, options?: AuthOperationOptions) {
    return (await this.inPi(providerId, options)) ? this.pi.read(providerId, options) : this.local.read(providerId, options);
  }

  async list(options?: AuthOperationOptions) {
    const pi = await this.pi.list(options);
    const ids = new Set(pi.map((c) => c.providerId));
    return [...pi, ...(await this.local.list(options)).filter((c) => !ids.has(c.providerId))];
  }

  async modify(providerId: string, fn: (current: Credential | undefined) => Promise<Credential | undefined>, options?: AuthOperationOptions) {
    return (await this.inPi(providerId, options)) ? this.pi.modify(providerId, fn, options) : this.local.modify(providerId, fn, options);
  }

  async delete(providerId: string, options?: AuthOperationOptions) {
    if (await this.inPi(providerId, options)) await this.pi.delete(providerId, options);
    await this.local.delete(providerId, options);
  }

  /** Drop encrypted copies of providers pi owns (left by the old copy-in; their refresh tokens are dead). */
  async dropShadowed() {
    const ids = new Set((await this.pi.list()).map((c) => c.providerId));
    for (const c of await this.local.list()) if (ids.has(c.providerId)) await this.local.delete(c.providerId);
  }
}
