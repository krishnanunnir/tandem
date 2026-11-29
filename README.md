# Harness

A fast, local-first desktop workspace for the [pi coding agent](https://github.com/earendil-works/pi),
in the style of the Claude Code desktop app. **pi** runs the agent: models, tools, sessions, compaction,
skills and extensions. Harness adds the desktop app around it, plus a security layer pi doesn't
have: every tool call passes a permission policy and runs inside a Rust sandbox that confines it to
your project.

![Harness desktop: transcript with the Work Panel showing git changes](docs/screenshot-dark.png)

![Permission prompt with the exact diff](docs/screenshot-light.png)

## Architecture

The same layers as PI-Desktop, written from scratch (MIT):

```
┌──────────── Electron main (apps/desktop) ─ thin orchestrator ─────────────┐
│ window, app:// protocol + CSP, IPC bridge, OS-keychain key, keep-awake,   │
│ notifications, menu, sidecar supervision                                   │
└───────┬─────────────────────────────────────────────┬──────────────────────┘
        │ preload: window.harness (contextIsolation,  │ NDJSON over stdio
        │ sandboxed renderer, no Node)                │
┌───────┴────────────────────┐     ┌──────────────────┴─────────────────────────┐
│ React renderer (apps/web)  │     │ Node pi sidecar (packages/sidecar)          │
│ chat, approvals, Work      │     │ pi SDK: AgentSession, models, sessions,     │
│ Panel, settings, palette   │     │ MCP, skills · projects · goal · subagents · │
└────────────────────────────┘     │ plugins · importers · LAN + MCP servers     │
        ▲ HTTP + SSE (browser /    └──────────────────┬─────────────────────────┘
        │ LAN Web UI, paired)                         │ NDJSON over stdio
        └──────────────── same API ───────────────────┤
                                   ┌──────────────────┴─────────────────────────┐
                                   │ Rust host core (crates/host-core)           │
                                   │ permission policy · project-root enforcement│
                                   │ sandboxed fs + exec · env scrubbing · audit │
                                   └─────────────────────────────────────────────┘
```

- **One API for every frontend.** `call(method, params)` plus an event stream, over Electron IPC,
  HTTP/SSE or stdio. See [docs/protocol.md](docs/protocol.md).
- **pi owns the agent loop.** Its built-in tools keep their exact semantics, but their file and
  shell operations are routed through the Rust core (pi's pluggable tool operations). Subagents get
  the same sandboxed tools.
- **Graceful fallback.** Without the Rust binary, the same policy runs in-process (`HARNESS_NO_CORE=1`).
  Without Electron, `harness` serves the same UI in your browser.

## Features (PI-Desktop parity)

| Area | What you get |
|---|---|
| **Sessions** | Persistent pi sessions per project. Pin, archive, rename, full-text search with snippets, rewind and branch from any message, child sessions nested under their parent, resume interrupted work, queue prompts while the agent runs (Enter) or steer it (⌘Enter). |
| **Projects** | Several projects open at once, each with its own agent. Busy dots and approval badges per project. Git worktrees as separate projects. |
| **Modes** | **Ask**, **Accept edits**, **Plan** (read-only; approve the plan before anything changes; plans saved to `.pi/plan/*.md`), **Goal** (an objective plus acceptance criteria; the agent works in rounds and reports each criterion until all are met), **Bypass** (explicit only). |
| **Delegation** | The model's `subagent` tool runs focused tasks in child sessions with their own context, up to 4 in parallel. The **orchestrator** runs worker sessions you define, in parallel. Both appear live in the Agents tab. |
| **Permissions** | Allow / Ask / Deny per tool, plus "don't ask again" rules per session or project. Always protected (outside bypass): paths outside the project (symlink-safe), `.git`, `.env*`, keys and credentials, risky shell commands. Every decision, write and command is audited to `~/.harness/audit/`. |
| **Sandbox** | Rust core: file operations are confined to the project unless you approved a path; commands run in their own process group with timeouts; secret-looking environment variables are stripped from commands. |
| **Models** | Every pi provider. API keys or OAuth / subscription sign-in. Custom endpoints (Ollama, LM Studio, any OpenAI- or Anthropic-compatible gateway) with model discovery. Per-model temperature, output limit and context window. Thinking levels. A different model per session. |
| **Credentials** | Desktop: encrypted with a key protected by the OS keychain (Electron `safeStorage`). Browser: pi's `auth.json`, shared with the pi CLI. |
| **Work Panel** | **Changes** (git status, diffs, stage / unstage / revert, commit), **Files** (tree and preview), **Terminal** (every command with full output), **Plan**, **Agents**, and plugin panels. |
| **Extensions** | MCP servers (pi's MCP client; user and project `mcp.json`). **Plugins** with a marketplace (bundled catalog plus an optional remote index), installable from a folder, a `.piplug` file or a git URL. Plugins can contribute commands, skills, prompt templates, pi extensions, themes, panels and MCP servers. Plugins that run code stay disabled until you enable them. |
| **Import** | Sessions from Claude Code, Codex and OpenCode, converted into pi sessions you can continue. |
| **Remote** | Optional **LAN Web UI**: pair a phone or tablet with a 6-digit code (single use, 5 minutes, rate-limited), revoke devices. No ports opened on your router, no tunnel. Optional loopback **MCP control server** so other agents (Claude Code, Cursor, pi) can drive Harness. |
| **UI** | Streaming text and thinking, live tool timeline, diffs with line numbers, `@` file mentions, image paste/drop, `/` commands, ⌘K palette, light/dark plus plugin themes, responsive layout. |
| **Privacy** | No telemetry, no account. Model requests go directly to your provider. `--offline` skips pi's startup network requests. |

## Performance

Measured on Linux (4 cores) with the offline demo model:

| | |
|---|---|
| Rust core cold start → ready | ~3 ms (2.35 MB binary) |
| Permission check through the core | ~50 µs (p99 ~150 µs) |
| Sidecar start, app + first project | ~55 ms in-process; ~0.55 s as a process (mostly importing pi) |
| Renderer ↔ sidecar IPC round trip | ~2 ms |
| Session list, 300 sessions (warm, mtime cache) | ~2 ms (search ~27 ms) |
| Initial UI bundle | 102 KB gzip; settings, palette and panels lazy-loaded |

Token deltas are batched to one write per frame and painted at most once per animation frame.
Completed turns use `content-visibility: auto`, and transcript rows are memoized.

## Quick start

Requirements: Node ≥ 22.19, Rust (stable) for the host core.

```bash
npm install
npm run build              # web UI + Rust core + desktop bundle

npm run desktop            # the desktop app
npm run demo               # or: browser UI with the offline demo model (no API key)
npm start -- ~/code/app    # browser UI for a project
```

Add an API key or sign in under **Settings → Models & keys**, or set `ANTHROPIC_API_KEY`,
`OPENAI_API_KEY`, etc. Packages: `npm -w @harness/desktop run dist` (electron-builder: dmg/zip, nsis,
AppImage/deb).

## Development

```bash
npm test                         # sidecar (node:test, scripted fake model) + desktop bridge tests
cargo test -p host-core          # Rust policy parity, sandbox and protocol tests
npm -w @harness/web run dev      # Vite dev server (proxy /api to a running sidecar)
xvfb-run -a node apps/desktop/test/e2e.mjs   # real Electron app, end to end
```

| Path | What |
|---|---|
| `apps/desktop` | Electron main, preload, sidecar client, packaging |
| `apps/web` | React 19 + Vite renderer |
| `packages/sidecar/src` | `app.ts` (projects), `host.ts` (pi runtime), `guard.ts` (policy), `api.ts` (dispatcher), `server.ts` / `rpc.ts` (transports), `hostcore.ts` (Rust client), `features/` (goal, subagents, workspace, providers, MCP, MCP control, plugins, LAN), `importers/` |
| `packages/sidecar/plugins` | Bundled marketplace plugins |
| `crates/host-core` | Rust host core |
| `docs/protocol.md` | Frontend ↔ sidecar contract |

Not yet included: auto-update (no release feed is configured), QR codes for LAN pairing (use the
6-digit code), and notarized/signed installers. macOS and Windows builds are configured but have
only been tested on Linux.
