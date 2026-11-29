import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Icon } from "../icons";
import { MODE_INFO, approve, compact, cycleMode, newSession, onUi, openSettings, pcall, renameSession, sendText, setMode, stop, ui } from "../actions";
import { app, toast } from "../store";
import type { ProjectView } from "../store";
import { toggleTheme } from "../theme";
import { cx, storage } from "../util";
import { tryCall } from "../transport";
import type { PluginInfo } from "../types";
import { composer } from "./composerApi";
import { ContextPopover, ContextRing, ModePopover, ModelPopover } from "./Pickers";

export interface Command {
  cmd: string;
  desc: string;
  arg?: boolean;
  run: (arg: string) => void;
}

export const COMMANDS: Command[] = [
  { cmd: "/new", desc: "Start a fresh session", run: () => newSession() },
  { cmd: "/clear", desc: "Start a fresh session (alias of /new)", run: () => newSession() },
  { cmd: "/compact", desc: "Summarise older turns to free context", arg: true, run: (a) => compact(a) },
  { cmd: "/plan", desc: "Switch to read-only plan mode", run: () => setMode("plan") },
  { cmd: "/ask", desc: "Ask before edits and commands", run: () => setMode("ask") },
  { cmd: "/accept", desc: "Auto-accept edits inside the project", run: () => setMode("acceptEdits") },
  { cmd: "/goal", desc: "Work toward a goal with acceptance criteria", run: () => ui({ t: "goal" }) },
  { cmd: "/orchestrate", desc: "Split a task across parallel workers", run: () => ui({ t: "orchestrate" }) },
  { cmd: "/model", desc: "Pick a model and thinking level", run: () => ui({ t: "model" }) },
  { cmd: "/rewind", desc: "Branch from an earlier message", run: () => ui({ t: "rewind" }) },
  { cmd: "/rename", desc: "Name this session", arg: true, run: (a) => (a ? renameSession(a) : ui({ t: "rename" })) },
  { cmd: "/stop", desc: "Interrupt the current turn", run: () => stop() },
  { cmd: "/changes", desc: "Review uncommitted changes", run: () => ui({ t: "workpanel", tab: "changes" }) },
  { cmd: "/files", desc: "Browse project files", run: () => ui({ t: "workpanel", tab: "files" }) },
  { cmd: "/keys", desc: "Manage provider API keys", run: () => openSettings("models") },
  { cmd: "/permissions", desc: "Permission mode and saved rules", run: () => openSettings("permissions") },
  { cmd: "/mcp", desc: "Manage MCP servers", run: () => openSettings("mcp") },
  { cmd: "/plugins", desc: "Manage plugins", run: () => openSettings("plugins") },
  { cmd: "/import", desc: "Import sessions from other agents", run: () => openSettings("import") },
  { cmd: "/remote", desc: "Use Harness from another device on your network", run: () => openSettings("remote") },
  { cmd: "/theme", desc: "Switch light / dark", run: () => toggleTheme() },
  { cmd: "/help", desc: "Shortcuts and help", run: () => openSettings("shortcuts") },
];

const IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];
interface Attached {
  id: number;
  url: string;
  data: string;
  mimeType: string;
  name: string;
}
let attachSeq = 0;

/** Read an image file; downscale anything over 2000px on a side with a canvas. */
async function readImage(file: File): Promise<Attached | null> {
  if (!IMAGE_TYPES.includes(file.type)) return null;
  const url = await new Promise<string>((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(String(r.result));
    r.onerror = () => rej(r.error);
    r.readAsDataURL(file);
  });
  let out = url;
  let mimeType = file.type;
  if (file.type !== "image/gif") {
    const img = await new Promise<HTMLImageElement | null>((res) => {
      const im = new Image();
      im.onload = () => res(im);
      im.onerror = () => res(null);
      im.src = url;
    });
    const max = 2000;
    if (img && (img.naturalWidth > max || img.naturalHeight > max)) {
      const scale = max / Math.max(img.naturalWidth, img.naturalHeight);
      const c = document.createElement("canvas");
      c.width = Math.round(img.naturalWidth * scale);
      c.height = Math.round(img.naturalHeight * scale);
      c.getContext("2d")!.drawImage(img, 0, 0, c.width, c.height);
      mimeType = file.type === "image/png" ? "image/png" : "image/jpeg";
      out = c.toDataURL(mimeType, 0.9);
    }
  }
  return { id: ++attachSeq, url: out, data: out.slice(out.indexOf(",") + 1), mimeType, name: file.name || "image" };
}

type Snippet = { label: string; insert?: string; description?: string; plugin: string };
type Menu =
  | { kind: "cmd"; items: Command[]; sel: number }
  | { kind: "file"; items: string[]; sel: number; range: [number, number] }
  | { kind: "snip"; items: Snippet[]; sel: number; range: [number, number]; trigger: string }
  | null;

export function Composer({ view }: { view: ProjectView }) {
  const st = view.state;
  const q = useRef<HTMLTextAreaElement>(null);
  const [text, setText] = useState(() => storage.get("draft", "") || "");
  const [menu, setMenu] = useState<Menu>(null);
  const [images, setImages] = useState<Attached[]>([]);
  const [pop, setPop] = useState<{ kind: "mode" | "model" | "ctx"; el: HTMLElement } | null>(null);
  const [drag, setDrag] = useState(false);
  const [narrow, setNarrow] = useState(() => innerWidth < 600);
  const mentionSeq = useRef(0);
  const file = useRef<HTMLInputElement>(null);
  const modelBtn = useRef<HTMLButtonElement>(null);

  const busy = view.busy;
  const top = view.approvals[view.approvals.length - 1];

  useEffect(() => {
    composer.bind({
      get: () => q.current?.value ?? "",
      set: (v) => {
        setText(v);
        storage.set("draft", v);
      },
      focus: () => q.current?.focus(),
    });
    const onResize = () => setNarrow(innerWidth < 600);
    addEventListener("resize", onResize);
    return () => (composer.bind(null), removeEventListener("resize", onResize));
  }, []);

  useEffect(
    () =>
      // Commands from elsewhere (palette, shortcuts) that need the model button as anchor.
      onUi((c) => {
        if (c.t === "model" && modelBtn.current) setPop({ kind: "model", el: modelBtn.current });
      }),
    [],
  );

  // Plugin-contributed slash commands expand to prompts.
  const pluginCmds = useRef<Command[]>([]);
  // Plugin-contributed completions: trigger character -> items.
  const pluginSnips = useRef<Map<string, Snippet[]>>(new Map());
  useEffect(() => {
    const load = () =>
      tryCall<PluginInfo[]>("plugins.list", {}, []).then((list) => {
        pluginCmds.current = (Array.isArray(list) ? list : [])
          .filter((p) => p.enabled)
          .flatMap((p) =>
            (p.contributes?.commands ?? []).map((c: any) => ({
              cmd: "/" + c.name.replace(/^\//, ""),
              desc: `${c.description ?? "Plugin command"} · ${p.name}`,
              run: (arg: string) => sendText(c.prompt + (arg ? "\n\n" + arg : "")),
            })),
          );
        const snips = new Map<string, Snippet[]>();
        for (const p of (Array.isArray(list) ? list : []).filter((p) => p.enabled)) {
          for (const comp of (p.contributes as any)?.completions ?? []) {
            snips.set(comp.trigger, [...(snips.get(comp.trigger) ?? []), ...(comp.items ?? []).map((i: any) => ({ ...i, plugin: p.name }))]);
          }
        }
        pluginSnips.current = snips;
      });
    load();
    return app.on("plugins", load);
  }, []);
  const allCommands = () => [...COMMANDS, ...pluginCmds.current.filter((c) => !COMMANDS.some((b) => b.cmd === c.cmd))];

  useLayoutEffect(() => {
    const el = q.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight, innerHeight * 0.4) + "px";
  }, [text]);

  const updateMenu = useCallback(async (v: string, pos: number) => {
    const before = v.slice(0, pos);
    const slash = /^\/(\S*)$/.exec(before);
    const at = /(^|\s)@([^\s@]*)$/.exec(before);
    const snip = /(^|\s)([#!%&~^$])([\w-]*)$/.exec(before);
    const snipItems = snip ? pluginSnips.current.get(snip[2]) : undefined;
    if (snip && snipItems?.length) {
      const f = snip[3].toLowerCase();
      const items = snipItems.filter((i) => i.label.toLowerCase().startsWith(f)).slice(0, 30);
      setMenu(items.length ? { kind: "snip", items, sel: 0, range: [pos - snip[3].length - 1, pos], trigger: snip[2] } : null);
    } else if (slash) {
      const f = slash[1].toLowerCase();
      const items = allCommands().filter((c) => c.cmd.slice(1).startsWith(f));
      setMenu(items.length ? { kind: "cmd", items, sel: 0 } : null);
    } else if (at) {
      const seq = ++mentionSeq.current;
      const files = await pcall<string[]>("files.search", { query: at[2] }).catch(() => [] as string[]);
      if (seq !== mentionSeq.current) return;
      setMenu(files.length ? { kind: "file", items: files.slice(0, 40), sel: 0, range: [pos - at[2].length - 1, pos] } : null);
    } else setMenu(null);
  }, []);

  const change = (v: string) => {
    setText(v);
    storage.set("draft", v);
  };

  const acceptMenu = (m: Menu = menu) => {
    if (!m) return;
    if (m.kind === "snip") {
      const it = m.items[m.sel];
      if (!it) return;
      const [a, b] = m.range;
      const ins = (it.insert ?? m.trigger + it.label) + " ";
      change(text.slice(0, a) + ins + text.slice(b));
      setMenu(null);
      requestAnimationFrame(() => {
        const el = q.current;
        if (el) el.selectionStart = el.selectionEnd = a + ins.length;
      });
      return;
    }
    if (m.kind === "cmd") {
      const c = m.items[m.sel];
      if (!c) return;
      if (c.arg) {
        change(c.cmd + " ");
        setMenu(null);
        return;
      }
      change("");
      setMenu(null);
      c.run("");
    } else {
      const f = m.items[m.sel];
      if (!f) return;
      const [a, b] = m.range;
      const ins = "@" + (/\s/.test(f) ? `"${f}"` : f) + " ";
      const v = text.slice(0, a) + ins + text.slice(b);
      change(v);
      setMenu(null);
      requestAnimationFrame(() => {
        const el = q.current;
        if (el) el.selectionStart = el.selectionEnd = a + ins.length;
      });
    }
  };

  const addFiles = async (files: FileList | File[]) => {
    const list = [...files].filter((f) => IMAGE_TYPES.includes(f.type));
    if (!list.length) return toast("Only PNG, JPEG, GIF and WebP images can be attached");
    const read = (await Promise.all(list.map(readImage))).filter(Boolean) as Attached[];
    setImages((prev) => [...prev, ...read].slice(0, 8));
  };

  const submit = (steer: boolean) => {
    const t = text.trim();
    if (!t && !images.length) return;
    if (t.startsWith("/") && !images.length) {
      const [head, ...rest] = t.split(/\s+/);
      const c = allCommands().find((c) => c.cmd === head);
      if (c) {
        change("");
        setMenu(null);
        return c.run(rest.join(" "));
      }
    }
    change("");
    setMenu(null);
    // A shell command (`!cmd`) runs even while a tool call waits for approval.
    if (top && t && !t.startsWith("!")) {
      approve(top.id, "deny", t);
      app.active?.localUser(t);
      return;
    }
    const imgs = images;
    setImages([]);
    sendText(t || "(see attached image)", {
      as: busy ? (steer ? "steer" : "followUp") : undefined,
      images: imgs.map((i) => ({ data: i.data, mimeType: i.mimeType })),
      urls: imgs.map((i) => i.url),
    });
  };

  const onKey = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (menu) {
      const n = menu.items.length;
      if (e.key === "ArrowDown") return e.preventDefault(), setMenu({ ...menu, sel: (menu.sel + 1) % n } as Menu);
      if (e.key === "ArrowUp") return e.preventDefault(), setMenu({ ...menu, sel: (menu.sel - 1 + n) % n } as Menu);
      if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) return e.preventDefault(), acceptMenu();
      if (e.key === "Escape") return e.preventDefault(), e.stopPropagation(), setMenu(null);
    }
    if (e.key === "Tab" && e.shiftKey) {
      e.preventDefault();
      cycleMode();
      return;
    }
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      submit(e.metaKey || e.ctrlKey);
    }
  };

  const has = !!text.trim() || images.length > 0;
  const placeholder = top
    ? "Type to decline and tell Harness what to do instead…"
    : busy
      ? narrow ? "Queue a follow-up…" : "Queue a follow-up · ⌘Enter steers the current turn"
      : narrow ? "Ask Harness anything…" : "Ask Harness to build, fix or explain anything…";
  const mode = st?.mode ?? "ask";
  const mi = MODE_INFO[mode] ?? MODE_INFO.ask;
  const queue = [...(view.queue.steering || []).map((t) => ["steer", t]), ...(view.queue.followUp || []).map((t) => ["queued", t])];

  return (
    <>
      <div
        className={cx("composer", drag && "drag")}
        onDragOver={(e) => {
          if ([...e.dataTransfer.items].some((i) => i.kind === "file")) {
            e.preventDefault();
            setDrag(true);
          }
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node)) setDrag(false);
        }}
        onDrop={(e) => {
          if (!e.dataTransfer.files.length) return;
          e.preventDefault();
          setDrag(false);
          addFiles(e.dataTransfer.files);
        }}
      >
        {menu && (
          <div className="menu" role="listbox">
            <div className="menu-h">{menu.kind === "cmd" ? "Commands" : menu.kind === "snip" ? "Snippets" : "Files"}</div>
            {menu.kind === "snip"
              ? menu.items.map((it, k) => (
                  <button
                    key={it.label + k}
                    className={cx("menu-i", k === menu.sel && "sel")}
                    onMouseEnter={() => setMenu({ ...menu, sel: k })}
                    onMouseDown={(e) => (e.preventDefault(), acceptMenu({ ...menu, sel: k }))}
                  >
                    <span className="cmd">{menu.trigger + it.label}</span>
                    <span className="desc">{(it.description ?? it.insert ?? "") + " · " + it.plugin}</span>
                  </button>
                ))
              : menu.kind === "cmd"
              ? menu.items.map((c, k) => (
                  <button
                    key={c.cmd}
                    className={cx("menu-i", k === menu.sel && "sel")}
                    onMouseEnter={() => setMenu({ ...menu, sel: k })}
                    onMouseDown={(e) => (e.preventDefault(), acceptMenu({ ...menu, sel: k }))}
                  >
                    <span className="cmd">{c.cmd}</span>
                    <span className="desc">{c.desc}</span>
                  </button>
                ))
              : menu.items.map((f, k) => (
                  <button
                    key={f}
                    className={cx("menu-i", k === menu.sel && "sel")}
                    onMouseEnter={() => setMenu({ ...menu, sel: k })}
                    onMouseDown={(e) => (e.preventDefault(), acceptMenu({ ...menu, sel: k }))}
                  >
                    <Icon name="file" />
                    <span className="file">{"\u200e" + f + "\u200e"}</span>
                  </button>
                ))}
          </div>
        )}
        {queue.length > 0 && (
          <div className="queue">
            {queue.map(([k, t], i) => (
              <div key={i} className={cx("queue-i", k === "steer" && "steer")}>
                <span className="k">{k}</span>
                <span className="x">{t}</span>
              </div>
            ))}
          </div>
        )}
        {images.length > 0 && (
          <div className="attach-row">
            {images.map((im) => (
              <div key={im.id} className="thumb" title={im.name}>
                <img src={im.url} alt={im.name} />
                <button aria-label={`Remove ${im.name}`} onClick={() => setImages((p) => p.filter((x) => x.id !== im.id))}>
                  <Icon name="x" />
                </button>
              </div>
            ))}
          </div>
        )}
        <textarea
          ref={q}
          rows={1}
          value={text}
          placeholder={placeholder}
          autoComplete="off"
          spellCheck
          aria-label="Message"
          onChange={(e) => {
            change(e.target.value);
            updateMenu(e.target.value, e.target.selectionStart ?? e.target.value.length);
          }}
          onClick={(e) => updateMenu(e.currentTarget.value, e.currentTarget.selectionStart ?? 0)}
          onKeyDown={onKey}
          onBlur={() => setTimeout(() => setMenu(null), 120)}
          onPaste={(e) => {
            const files = [...e.clipboardData.items].filter((i) => i.kind === "file").map((i) => i.getAsFile()).filter(Boolean) as File[];
            if (files.length) {
              e.preventDefault();
              addFiles(files);
            }
          }}
        />
        <div className="c-bar">
          <button className="icon-btn attach" title="Attach images" aria-label="Attach images" onClick={() => file.current?.click()}>
            <Icon name="clip" />
          </button>
          <input ref={file} type="file" accept={IMAGE_TYPES.join(",")} multiple hidden onChange={(e) => (e.target.files && addFiles(e.target.files), (e.target.value = ""))} />
          <button className={cx("pill", `m-${mode}`)} title="Permission mode (⇧Tab)" onClick={(e) => setPop({ kind: "mode", el: e.currentTarget })}>
            <Icon name={mi.icon} />
            <span className="pill-l">{mi.label}</span>
            <span className="k hide-sm">⇧⇥</span>
          </button>
          <div className="grow" />
          {st && <ContextRing state={st} onClick={(el) => setPop({ kind: "ctx", el })} />}
          <button
            ref={modelBtn}
            className={cx("model-btn", !st?.model && "warn")}
            title={st?.model ? `${st.model.provider} · ${st.model.id}` : "Add an API key"}
            onClick={(e) => (st ? setPop({ kind: "model", el: e.currentTarget }) : undefined)}
          >
            <span className="nm">{st?.model ? st.model.name : st ? "Connect a model" : "—"}</span>
            {st?.model && !!st.thinkingLevels?.length && st.thinking && st.thinking !== "off" && <span className="th">{st.thinking}</span>}
            <Icon name="chevdown" />
          </button>
          {busy && !has ? (
            <button className="send stop" title="Stop (Esc)" aria-label="Stop" onClick={() => stop()}>
              <Icon name="stop" />
            </button>
          ) : (
            <button className="send" disabled={!has} title={top && !text.trimStart().startsWith("!") ? "Decline with these instructions" : busy ? "Queue (Enter) · steer now (⌘Enter)" : "Send (Enter)"} aria-label="Send" onClick={() => submit(false)}>
              <Icon name="up" />
            </button>
          )}
        </div>
        {drag && <div className="drop-hint"><Icon name="image" /> Drop images to attach</div>}
      </div>
      <div className="dock-hint">
        {text.trimStart().startsWith("!") ? (
          <>
            <span className="kbd">!</span> shell command in the project · output shared with the model · <span className="kbd">!!</span> keep it private
          </>
        ) : busy ? (
          <>
            <span className="kbd">⏎</span> queue · <span className="kbd">⌘⏎</span> steer now · <span className="kbd">esc</span> interrupt
          </>
        ) : (
          <>
            <span className="kbd">/</span> commands · <span className="kbd">@</span> files · <span className="kbd">!</span> shell · <span className="kbd">⇧⏎</span> new line · <span className="kbd">⇧⇥</span> mode · <span className="kbd">⌘K</span> palette
          </>
        )}
      </div>
      {pop?.kind === "mode" && <ModePopover anchor={pop.el} mode={mode} onClose={() => setPop(null)} />}
      {pop?.kind === "model" && st && <ModelPopover anchor={pop.el} state={st} onClose={() => setPop(null)} />}
      {pop?.kind === "ctx" && st && <ContextPopover anchor={pop.el} state={st} onClose={() => setPop(null)} />}
    </>
  );
}
