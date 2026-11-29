<div align="center">

<img src="apps/desktop/build/icon.png" alt="" width="96" height="96">

# Tandem

**A fast, secure desktop workspace for AI coding agents.**

Tandem wraps the open-source [pi coding agent](https://github.com/earendil-works/pi) in a native desktop app
with a permission layer, a Rust sandbox, and a workspace built for reviewing what the agent does.

[![CI](https://github.com/krishnanunnir/Harness/actions/workflows/ci.yml/badge.svg)](https://github.com/krishnanunnir/Harness/actions/workflows/ci.yml)
![Platforms](https://img.shields.io/badge/platforms-macOS%20%7C%20Windows%20%7C%20Linux-555)
![Electron](https://img.shields.io/badge/Electron-45-47848f)
![Rust](https://img.shields.io/badge/core-Rust-b7410e)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

<img src="docs/screenshots/hero-dark.png" alt="Tandem: a finished agent turn with the Work Panel showing the git diff of src/orders.js" width="100%">

</div>

## Why Tandem

- **You stay in control.** Every file edit and shell command passes a permission policy. You see the exact
  diff or command before it runs, and can allow it once, for the session, or for the project.
- **Sandboxed by default.** File and shell operations run through a small Rust core that confines them to
  your project, strips secrets from the environment and writes an audit log.
- **Built on pi.** Models, tools, sessions, compaction, skills, extensions and MCP come from pi, so Tandem
  works with every provider pi supports and shares sessions and settings with the pi CLI.
- **Fast.** The core starts in about 3 ms, a permission check takes about 50 µs, and the UI's first load is
  about 100 KB gzipped.
- **Private.** No account and no telemetry. Requests go straight from your machine to your model provider.

## Screenshots

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/approval-light.png" alt="Permission prompt showing the exact file diff before a write"></td>
    <td width="50%"><img src="docs/screenshots/terminal-light.png" alt="Shell commands typed with ! and the Terminal tab listing every command"></td>
  </tr>
  <tr>
    <td><b>Review before it runs.</b> Writes show the exact diff; commands show the exact command line.</td>
    <td><b>Shell mode.</b> Type <code>!cmd</code> to run a command yourself. The Terminal tab keeps every command and its output.</td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/plugins-dark.png" alt="Plugin marketplace in Settings"></td>
    <td><img src="docs/screenshots/palette-dark.png" alt="Command palette filtered to 'mode'"></td>
  </tr>
  <tr>
    <td><b>Plugins and MCP.</b> Install from the marketplace, a folder, a <code>.piplug</code> file or a git URL.</td>
    <td><b>Keyboard first.</b> ⌘K opens a palette with every command, setting and session.</td>
  </tr>
  <tr>
    <td colspan="2"><img src="docs/screenshots/settings-light.png" alt="Settings: models and API keys for every pi provider"></td>
  </tr>
  <tr>
    <td colspan="2" align="center"><b>Every pi provider.</b> API keys, OAuth / subscription sign-in, or any OpenAI- or Anthropic-compatible endpoint.</td>
  </tr>
</table>

## Features

| | |
|---|---|
| **Sessions** | Persistent per project. Pin, archive, rename and search them. Rewind or branch from any message. Queue follow-ups while the agent works (Enter), or steer the current turn (⌘Enter). |
| **Projects** | Several projects open at once, each with its own agent, busy indicator and approval badge. Git worktrees open as separate projects. |
| **Modes** | **Ask** before edits, **Accept edits**, **Plan** (read-only until you approve the plan), **Goal** (works in rounds until every acceptance criterion is met), **Bypass** (only when chosen explicitly). |
| **Delegation** | The agent can hand focused tasks to subagents (up to 4 in parallel). The orchestrator runs worker sessions you define. Both show live in the Agents tab. |
| **Work Panel** | **Changes** (status, diffs, stage, unstage, revert, commit), **Files**, **Terminal**, **Plan**, **Agents**, and panels added by plugins. |
| **Shell mode** | `!cmd` runs a command in the project and shares the output with the model; `!!cmd` keeps the output out of the model's context. |
| **Permissions** | Allow / Ask / Deny per tool, plus "don't ask again" rules per session or project. Paths outside the project, `.git`, `.env*`, keys and credentials, and risky commands are always protected outside Bypass. |
| **Models** | Every pi provider, OAuth sign-in, custom endpoints (Ollama, LM Studio, gateways) with model discovery, per-model settings, thinking levels, and a different model per session. |
| **Extensions** | MCP servers (shared `mcp.json` with pi). Plugins can add commands, skills, prompts, pi extensions, themes, panels and MCP servers; plugins that run code stay off until you enable them. |
| **Import** | Continue sessions from Claude Code, Codex and OpenCode. |
| **Remote** | Optional LAN web UI. Pair a phone or tablet with a QR code or a 6-digit code; no router ports, no tunnel. An optional MCP server lets other agents drive Tandem. |
| **Updates** | Automatic updates from GitHub Releases, with Stable and Beta channels. |

## Install

Signed installers will be published on the [Releases](https://github.com/krishnanunnir/Harness/releases) page
(`.dmg` for macOS, `.exe` for Windows, `.AppImage` / `.deb` for Linux).

To build from source you need **Node.js ≥ 22.19** and **Rust** (stable):

```bash
git clone https://github.com/krishnanunnir/Harness.git
cd Harness
npm install
npm run build          # web UI + Rust core + desktop bundle

npm run desktop        # launch the desktop app
npm run demo           # or try it in the browser with an offline demo model (no API key)
npm start -- ~/code/app  # browser UI for a specific project
```

Installers for your platform: `npm -w @harness/desktop run dist`.

## Getting started

1. Open a project folder.
2. Add a model under **Settings → Models & keys**: paste an API key, sign in with a subscription, or point
   to a local endpoint. Environment variables such as `ANTHROPIC_API_KEY` and `OPENAI_API_KEY` also work.
3. Describe what you want. Approve or decline each change as it comes, or switch modes with ⇧Tab.

| Shortcut | Action |
|---|---|
| ⌘K | Command palette |
| ⌘⇧O | New session |
| ⌘J | Toggle the Work Panel |
| ⌘B | Toggle the sidebar |
| ⌘M | Choose a model |
| ⌘, | Settings (⌘/ for all shortcuts) |
| ⇧Tab | Cycle permission mode |
| ⌘Enter | Steer the current turn |
| Esc | Interrupt |

On Windows and Linux, use Ctrl instead of ⌘.

## How it works

```
┌──────────── Electron main (apps/desktop) ─ thin orchestrator ─────────────┐
│ window, app:// protocol + CSP, IPC bridge, OS-keychain key, auto-update,  │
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
        │ LAN web UI, paired)                         │ NDJSON over stdio
        └──────────────── same API ───────────────────┤
                                   ┌──────────────────┴─────────────────────────┐
                                   │ Rust host core (crates/host-core)           │
                                   │ permission policy · project-root enforcement│
                                   │ sandboxed fs + exec · env scrubbing · audit │
                                   └─────────────────────────────────────────────┘
```

- **One API for every frontend:** `call(method, params)` plus an event stream, over Electron IPC, HTTP/SSE
  or stdio. See [docs/protocol.md](docs/protocol.md).
- **pi owns the agent loop.** Its tools keep their exact behaviour, but their file and shell operations are
  routed through the Rust core. Subagents use the same sandboxed tools.
- **Graceful fallback.** Without the Rust binary the same policy runs in-process (`HARNESS_NO_CORE=1`).
  Without Electron, `harness` serves the same UI in your browser.

## Security

| Layer | Protection |
|---|---|
| Renderer | Context isolation, sandboxed renderer, no Node globals, strict CSP, no remote content, `window.open` denied |
| Policy | Per-tool allow / ask / deny, session and project rules, protected paths, risky-command detection |
| Sandbox | Project-root enforcement (symlink- and short-name-safe), process groups with timeouts, secret-scrubbed environment |
| Credentials | Encrypted with a key held by the OS keychain (Electron `safeStorage`) |
| Audit | Every decision, write and command logged to `~/.harness/audit/` |
| Remote | Loopback by default; LAN pairing uses single-use, rate-limited codes and revocable hashed device tokens |
| Projects | Project-level `.pi` resources and plugins that run code load only after you trust them |

## Performance

Measured on Linux (4 cores) with the offline demo model:

| | |
|---|---|
| Rust core cold start → ready | ~3 ms (2.35 MB binary) |
| Permission check through the core | ~50 µs (p99 ~150 µs) |
| Sidecar start, app + first project | ~55 ms in-process; ~0.55 s as a process |
| Renderer ↔ sidecar IPC round trip | ~2 ms |
| Session list, 300 sessions (warm) | ~2 ms (search ~27 ms) |
| Initial UI bundle | ~103 KB gzip; settings, palette and panels load lazily |

Streaming tokens are batched to one write and at most one paint per animation frame; finished turns use
`content-visibility: auto` and memoized rows.

## Development

```bash
npm test                         # sidecar + desktop tests (node:test, scripted fake model)
cargo test -p host-core          # Rust policy, sandbox and protocol tests
npm -w @harness/web run dev      # Vite dev server (proxies /api to a running sidecar)
xvfb-run -a node apps/desktop/test/e2e.mjs   # the real Electron app, end to end
```

CI runs the full suite, including the Electron end-to-end test, on macOS, Windows and Linux. Tagging `v*`
builds and publishes signed installers as a draft release.

| Path | Contents |
|---|---|
| `apps/desktop` | Electron main process, preload, sidecar client, updater, packaging |
| `apps/web` | React 19 + Vite renderer |
| `packages/sidecar` | pi runtime host, permission guard, API, transports, features (goal, subagents, workspace, providers, MCP, plugins, LAN), importers, bundled plugins |
| `crates/host-core` | Rust host core |
| `docs/protocol.md` | Frontend ↔ sidecar API |

## License

[MIT](LICENSE). Tandem builds on [pi](https://github.com/earendil-works/pi), which is also MIT-licensed.
