/**
 * The provider sign-in flow end to end through the API: oauthStart -> `oauth`
 * events (auth URL, code prompt) -> oauthRespond -> credential stored -> the
 * provider's models become available. The provider implements pi's OAuth
 * contract (auth.oauth.login with an interaction), like pi's built-in ones.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const base = fs.mkdtempSync(path.join(os.tmpdir(), "harness-oauth-"));
process.env.PI_CODING_AGENT_DIR = path.join(base, "agent");
process.env.HARNESS_HOME = path.join(base, "harness");
process.env.PI_OFFLINE = "1";

const { fauxProvider } = await import("@earendil-works/pi-ai");
const { App } = await import("../src/app.ts");
const { dispatch } = await import("../src/api.ts");

let issued = "";
const app = await App.create({
  offline: true,
  storeFile: path.join(base, "state.json"),
  setupModels: (rt: any) => {
    const faux = fauxProvider({ provider: "acme", models: [{ id: "acme-1" }] });
    const provider = {
      ...faux.provider,
      name: "Acme AI",
      auth: {
        oauth: {
          name: "Acme account",
          async login(interaction: any) {
            interaction.notify({ type: "auth_url", url: "https://login.acme.example/authorize?client=harness", instructions: "Sign in, then paste the code" });
            const code = await interaction.prompt({ type: "manual_code", message: "Paste the authorization code" });
            if (code !== "good-code") throw new Error("invalid code");
            issued = "acme-access-token";
            return { type: "oauth", access: issued, refresh: "r1", expires: Date.now() + 3600_000 };
          },
          async refresh(cred: any) {
            return cred;
          },
          async resolve(ctx: any) {
            return ctx?.credential?.access ? { apiKey: ctx.credential.access } : undefined;
          },
        },
      },
    };
    rt.registerNativeProvider(provider);
  },
});
const call = (m: string, p: any = {}) => dispatch(app, m, p) as Promise<any>;
after(() => app.dispose());

test("OAuth sign-in: URL, code prompt, respond, stored, models available", async () => {
  const before = await call("models.list");
  const acme = before.providers.find((p: any) => p.id === "acme");
  assert.ok(acme.authTypes.includes("oauth"));

  const events: any[] = [];
  const done = new Promise<any>((resolve) => {
    const off = app.subscribe((e: any) => {
      if (e.t !== "oauth") return;
      events.push(e);
      if (e.kind === "prompt") call("providers.oauthRespond", { flowId: e.flowId, value: "good-code" });
      if (e.kind === "done" || e.kind === "error") (off(), resolve(e));
    });
  });
  const { flowId } = await call("providers.oauthStart", { provider: "acme" });
  const end = await done;
  assert.equal(end.kind, "done", JSON.stringify(events));
  assert.equal(end.flowId, flowId);
  assert.deepEqual(events.map((e) => e.kind), ["url", "prompt", "done"]);
  assert.equal(events[0].url, "https://login.acme.example/authorize?client=harness");
  assert.equal(issued, "acme-access-token");

  const afterList = await call("models.list");
  assert.equal(afterList.providers.find((p: any) => p.id === "acme").stored, true);

  // A wrong code reports an error event and stores nothing new.
  const failed = new Promise<any>((resolve) => {
    const off = app.subscribe((e: any) => {
      if (e.t !== "oauth") return;
      if (e.kind === "prompt") call("providers.oauthRespond", { flowId: e.flowId, value: "bad" });
      if (e.kind === "done" || e.kind === "error") (off(), resolve(e));
    });
  });
  await call("providers.oauthStart", { provider: "acme" });
  assert.equal((await failed).kind, "error");

  // Cancel mid-flow.
  const cancelled = new Promise<any>((resolve) => {
    const off = app.subscribe((e: any) => {
      if (e.t !== "oauth") return;
      if (e.kind === "prompt") call("providers.oauthCancel", { flowId: e.flowId });
      if (e.kind === "done" || e.kind === "error") (off(), resolve(e));
    });
  });
  await call("providers.oauthStart", { provider: "acme" });
  assert.equal((await cancelled).kind, "error");
});
