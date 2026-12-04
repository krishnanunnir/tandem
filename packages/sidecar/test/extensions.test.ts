import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { UiBroker, stripAnsi } from "../src/uibroker.ts";
import { Guard, READ_ONLY_TOOLS } from "../src/guard.ts";
import { App } from "../src/app.ts";
import { dispatch } from "../src/api.ts";

describe("UiBroker", () => {
  it("strips ANSI escape codes cleanly", () => {
    assert.equal(stripAnsi("\x1b[38;2;100;200;50mhello\x1b[39m \x1b[1mworld\x1b[22m"), "hello world");
    assert.equal(stripAnsi("\x1b_pi:c\x07clean"), "clean");
  });

  it("handles confirm, select, input, and editor dialogs", async () => {
    const events: any[] = [];
    const broker = new UiBroker((ev) => events.push(ev));
    const ui = broker.createExtensionUIContext();

    // confirm
    const pConfirm = ui.confirm("Delete file?", "This cannot be undone.");
    assert.equal(broker.pendingPrompts().length, 1);
    const confirmId = broker.pendingPrompts()[0].id;
    assert.equal(broker.respond(confirmId, { confirmed: true }), true);
    assert.equal(await pConfirm, true);

    // select (preserves original ANSI option string when matched)
    const pSelect = ui.select("Pick one", ["\x1b[32mAlpha\x1b[39m", "Beta"]);
    const selectReq = broker.pendingPrompts()[0];
    assert.equal(selectReq.kind, "select");
    assert.deepEqual(selectReq.options, ["Alpha", "Beta"]);
    broker.respond(selectReq.id, { value: "Alpha" });
    assert.equal(await pSelect, "\x1b[32mAlpha\x1b[39m");

    // input
    const pInput = ui.input("Name", "Enter name");
    const inputReq = broker.pendingPrompts()[0];
    broker.respond(inputReq.id, { value: "Tandem" });
    assert.equal(await pInput, "Tandem");

    // editor cancelled
    const pEditor = ui.editor("Edit note", "initial");
    const editorReq = broker.pendingPrompts()[0];
    broker.respond(editorReq.id, { cancelled: true });
    assert.equal(await pEditor, undefined);
    assert.equal(broker.pendingPrompts().length, 0);
  });

  it("handles multi-question askQuestions prompts", async () => {
    const events: any[] = [];
    const broker = new UiBroker((ev) => events.push(ev));
    const p = broker.askQuestions([
      { text: "Target framework?", options: ["React", "Vue"] },
      { text: "Any constraints?" },
    ]);
    const req = broker.pendingPrompts()[0];
    assert.equal(req.kind, "questions");
    assert.equal(req.questions.length, 2);
    broker.respond(req.id, { answers: ["React", "Keep it tiny"] });
    const res = await p;
    assert.equal(res.cancelled, false);
    assert.deepEqual(res.answers, [
      { question: "Target framework?", answer: "React" },
      { question: "Any constraints?", answer: "Keep it tiny" },
    ]);
  });

  it("tracks non-blocking UI state (statuses, working message, widgets, title, editor)", () => {
    const events: any[] = [];
    const broker = new UiBroker((ev) => events.push(ev));
    const ui = broker.createExtensionUIContext();

    ui.setStatus("ponytail", "\x1b[32m● ready\x1b[39m");
    ui.setWorkingMessage("\x1b[33mthinking…\x1b[39m");
    ui.setWidget("w1", ["Line 1", "\x1b[1mLine 2\x1b[22m"], { placement: "aboveEditor" });
    ui.setTitle("My Tab");
    ui.notify("All set", "info");
    ui.setEditorText("hello");
    ui.pasteToEditor(" world");

    assert.deepEqual(broker.uiState(), {
      statuses: { ponytail: "● ready" },
      workingMessage: "thinking…",
      widgets: [{ key: "w1", lines: ["Line 1", "Line 2"], placement: "aboveEditor" }],
      title: "My Tab",
    });
    assert.equal(ui.getEditorText(), "hello world");
    assert.ok(events.some((e) => e.t === "ui_notify" && e.message === "All set"));
    assert.ok(events.some((e) => e.t === "ui_editor" && e.text === " world" && e.mode === "paste"));

    ui.setStatus("ponytail", undefined);
    ui.setWorkingMessage();
    ui.setWidget("w1", undefined);
    assert.deepEqual(broker.uiState(), { statuses: {}, workingMessage: null, widgets: [], title: "My Tab" });
  });

  it("runs ctx.ui.custom() virtual TUI components, handles keystrokes, resize, and done()", async () => {
    const events: any[] = [];
    const broker = new UiBroker((ev) => events.push(ev));
    const ui = broker.createExtensionUIContext();

    let disposed = false;
    const pCustom = ui.custom<string>((tui, theme, _kb, done) => {
      let count = 0;
      return {
        render(width: number) {
          return [theme.fg("accent", `Count=${count} W=${width}`)];
        },
        handleInput(data: string) {
          if (data === "+") {
            count++;
            tui.requestRender();
          } else if (data === "\r") {
            done(`final:${count}`);
          }
        },
        invalidate() {},
        dispose() {
          disposed = true;
        },
      };
    });

    // Wait one microtask for factory promise to mount
    await new Promise((r) => setTimeout(r, 10));
    const prompts = broker.pendingPrompts();
    assert.equal(prompts.length, 1);
    const req = prompts[0];
    assert.equal(req.kind, "custom");
    assert.match(stripAnsi(req.lines[0]), /Count=0 W=80/);

    assert.equal(broker.tuiResize(req.id, 60, 20), true);
    assert.ok(events.some((e) => e.t === "ui_tui_frame" && stripAnsi(e.lines[0]).includes("W=60")));

    assert.equal(broker.tuiInput(req.id, "+"), true);
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(events.some((e) => e.t === "ui_tui_frame" && stripAnsi(e.lines[0]).includes("Count=1")));

    assert.equal(broker.tuiInput(req.id, "\r"), true);
    const result = await pCustom;
    assert.equal(result, "final:1");
    assert.equal(disposed, true);
    assert.equal(broker.pendingPrompts().length, 0);
  });

  it("cancels in-flight async ctx.ui.custom() factories cleanly without zombie prompts", async () => {
    const broker = new UiBroker(() => {});
    const ui = broker.createExtensionUIContext();
    let disposed = false;
    let resolveFactory!: (comp: any) => void;
    const p = ui.custom(() => new Promise((res) => { resolveFactory = res; }));
    await new Promise((r) => setTimeout(r, 5));
    broker.cancelAll();
    assert.equal(await p, undefined);
    resolveFactory({ render: () => ["late"], invalidate() {}, dispose() { disposed = true; } });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(broker.pendingPrompts().length, 0);
    assert.equal(disposed, true);
  });

  it("throttles rapid requestRender() bursts on virtual TUI components", async () => {
    const events: any[] = [];
    const broker = new UiBroker((ev) => events.push(ev));
    const ui = broker.createExtensionUIContext();
    let trigger!: () => void;
    let finish!: () => void;
    const p = ui.custom<number>((tui, _theme, _kb, done) => {
      let n = 0;
      trigger = () => { n++; tui.requestRender(); };
      finish = () => done(n);
      return { render: () => [`tick=${n}`], invalidate() {} };
    });
    await new Promise((r) => setTimeout(r, 10));
    for (let i = 0; i < 300; i++) trigger();
    await new Promise((r) => setTimeout(r, 40));
    const frames = events.filter((e) => e.t === "ui_tui_frame");
    assert.ok(frames.length >= 1 && frames.length <= 5, `expected coalesced frames, got ${frames.length}`);
    assert.equal(frames.at(-1)?.lines[0], "tick=300");
    finish();
    assert.equal(await p, 300);
  });
});

describe("Extension guard & RPC integration", () => {
  it("allows ask_user as a read-only tool in ask and plan modes", () => {
    assert.ok(READ_ONLY_TOOLS.has("ask_user"));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-ext-guard-"));
    try {
      const g = new Guard(dir, path.join(dir, "perms.json"));
      assert.equal(g.evaluate("ask_user", { questions: [{ text: "Which?" }] }).action, "allow");
      g.setMode("plan");
      assert.equal(g.evaluate("ask_user", { questions: [{ text: "Which?" }] }).action, "allow");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("loads a project extension, exposes its slash command, supports toggle and reload", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "harness-ext-int-"));
    const agentDir = path.join(tmp, "agent");
    const projectDir = path.join(tmp, "proj");
    const extDir = path.join(projectDir, ".pi", "extensions");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.mkdirSync(extDir, { recursive: true });
    const extFile = path.join(extDir, "hello-ext.ts");
    fs.writeFileSync(
      extFile,
      `export default function (pi: any) {
        pi.registerCommand("hello-ext", {
          description: "Say hello from extension",
          async handler(_args: string, ctx: any) {
            ctx.ui.setStatus("hello", "greeted");
            ctx.ui.notify("Hello from extension", "info");
          },
        });
      }\n`,
    );

    const app = await App.create({
      agentDir,
      storeFile: path.join(tmp, "store.json"),
      offline: true,
      ephemeral: true,
      trustPaths: [projectDir],
    });

    try {
      const proj = await app.openProject(projectDir);
      const host = await app.host(proj.id);

      // Verify command is exposed in Host.state() and runs with mode === "tui", settling cleanly to idle
      const st: any = host.state();
      assert.ok(Array.isArray(st.commands));
      assert.ok(st.commands.some((c: any) => c.name === "hello-ext" && c.source === "extension"));
      assert.equal(host.session.extensionRunner?.hasUI(), true);

      const evs: any[] = [];
      const off = host.subscribe((e) => evs.push(e));
      await host.prompt("/hello-ext");
      await new Promise((r) => setTimeout(r, 50));
      off();
      assert.equal(host.isBusy, false);
      assert.ok(evs.some((e) => e.t === "idle"), "non-streaming extension command must emit idle");
      assert.ok(evs.some((e) => e.t === "ui_notify" && e.message === "Hello from extension"));
      assert.equal(host.ui.uiState().statuses.hello, "greeted");

      // Verify extensions.list returns our extension
      const listed: any = await dispatch(app, "extensions.list", { projectId: proj.id });
      const found = listed.extensions.find((e: any) => e.name === "hello-ext");
      assert.ok(found, "hello-ext should be listed");
      assert.equal(found.enabled, true);
      assert.equal(found.scope, "project");
      assert.equal(found.commands.length, 1);

      // Toggle it off and verify command disappears
      const afterDisable: any = await dispatch(app, "extensions.toggle", { projectId: proj.id, path: found.path, enabled: false });
      const disabledExt = afterDisable.extensions.find((e: any) => e.name === "hello-ext");
      assert.ok(disabledExt, "disabled extension remains visible in list");
      assert.equal(disabledExt.enabled, false);
      const stAfterDisable: any = host.state();
      assert.ok(!stAfterDisable.commands.some((c: any) => c.name === "hello-ext"));

      // Toggle it back on
      const afterEnable: any = await dispatch(app, "extensions.toggle", { projectId: proj.id, path: found.path, enabled: true });
      const enabledExt = afterEnable.extensions.find((e: any) => e.name === "hello-ext");
      assert.equal(enabledExt.enabled, true);
      const stAfterEnable: any = host.state();
      assert.ok(stAfterEnable.commands.some((c: any) => c.name === "hello-ext"));
    } finally {
      await app.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
