<div align="center">

<img src="apps/desktop/build/icon.png" alt="" width="96" height="96">

# Tandem

**A fast, secure desktop workspace for AI coding agents.**

Tandem wraps the open-source [pi coding agent](https://github.com/earendil-works/pi) in a native desktop app
with a permission layer, a Rust sandbox, and a workspace built for reviewing what the agent does.

[![CI](https://github.com/krishnanunnir/tandem/actions/workflows/ci.yml/badge.svg)](https://github.com/krishnanunnir/tandem/actions/workflows/ci.yml)
![Platforms](https://img.shields.io/badge/platforms-macOS%20%7C%20Windows%20%7C%20Linux-555)
![Electron](https://img.shields.io/badge/Electron-45-47848f)
![Rust](https://img.shields.io/badge/core-Rust-b7410e)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

<img src="docs/screenshots/hero-light.png" alt="Tandem: a finished agent turn on the left and the Work Panel showing the git diff of src/orders.js on the right" width="100%">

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
    <td colspan="2"><img src="docs/screenshots/palette-dark.png" alt="Command palette filtered to 'mode'"></td>
  </tr>
  <tr>
    <td colspan="2" align="center"><b>Keyboard first.</b> ⌘K opens a palette with every command, setting and session.</td>
  </tr>
  <tr>
    <td colspan="2"><img src="docs/screenshots/settings-light.png" alt="Settings: models and API keys for every pi provider"></td>
  </tr>
  <tr>
    <td colspan="2" align="center"><b>Every pi provider.</b> API keys, OAuth / subscription sign-in, or any OpenAI- or Anthropic-compatible endpoint.</td>
  </tr>
</table>

### Themes

Light, dark or follow the system, with an Indigo, Forest or Plum accent. Pick them under
**Settings → Appearance**. Colour is kept for the accent and for status; everything else stays neutral.

<table>
  <tr>
    <td width="33%"><img src="docs/screenshots/theme-forest.png" alt="Tandem in the light theme with the Forest accent"></td>
    <td width="33%"><img src="docs/screenshots/theme-plum.png" alt="Tandem in the light theme with the Plum accent"></td>
    <td width="33%"><img src="docs/screenshots/theme-dark.png" alt="Tandem in the dark theme with the Indigo accent"></td>
  </tr>
  <tr>
    <td align="center">Forest</td>
    <td align="center">Plum</td>
    <td align="center">Indigo, dark</td>
  </tr>
</table>

## Features

| | |
|---|---|
| **Sessions** | Persistent per project, with a status on each one in the sidebar (working, needs approval, interrupted, done). Pin, archive, rename and search them. Rewind or branch from any message. Queue follow-ups while the agent works (Enter), or steer the current turn (⌘Enter). |
| **Projects** | Several projects open at once, each with its own agent, busy indicator and approval badge. Git worktrees open as separate projects. |
| **Modes** | **Ask** before edits, **Accept edits**, **Plan** (read-only until you approve the plan), **Bypass** (only when chosen explicitly). |
| **Delegation** | The same delegation tools as Claude Code: `Agent` (Explore, Plan, general-purpose or your `.claude/agents`, in the foreground or background, optionally in a git worktree, nesting up to 3 levels), `SendMessage`, `TaskStop`, and full started sessions (`start_session`, with offer / user_asked / own_initiative cards). The orchestrator runs worker sessions you define. All show live in the Agents tab. |
| **Work Panel** | **Changes** (status, diffs, stage, unstage, revert, commit), **Files**, **Terminal**, **Plan**, **Agents**. |
| **Shell mode** | `!cmd` runs a command in the project and shares the output with the model; `!!cmd` keeps the output out of the model's context. |
| **Permissions** | Allow / Ask / Deny per tool, plus "don't ask again" rules per session or project. Paths outside the project, `.git`, `.env*`, keys and credentials, and risky commands are always protected outside Bypass. |
| **Models** | Every pi provider, OAuth sign-in, custom endpoints (Ollama, LM Studio, gateways) with model discovery, per-model settings, thinking levels, and a different model per session. |
| **Extensions** | MCP servers (shared `mcp.json` with pi), plus your pi extensions, skills and prompts from `~/.pi/agent`. |
| **Appearance** | Light, dark or system theme, and three accents: Indigo, Forest and Plum. |
| **Updates** | Automatic updates from GitHub Releases, with Stable and Beta channels. |

## Install

Signed installers will be published on the [Releases](https://github.com/krishnanunnir/tandem/releases) page
(`.dmg` for macOS, `.exe` for Windows, `.AppImage` / `.deb` for Linux).

To build from source you need **Node.js ≥ 22.19** and **Rust** (stable):

```bash
git clone https://github.com/krishnanunnir/tandem.git
cd tandem
npm install
npm run build          # web UI + Rust core + desktop bundle

npm run desktop        # launch the desktop app
npm run demo           # or try it in the browser with an offline demo model (no API key)
npm start -- ~/code/app  # browser UI for a specific project
```

Installers for your platform: `npm run dist`.

## Getting started

1. Open a project folder.
2. Add a model under **Settings → Models & keys**: paste an API key, sign in with a subscription, or point
   to a local endpoint. Environment variables such as `ANTHROPIC_API_KEY` and `OPENAI_API_KEY` also work.
3. Describe what you want. Approve or decline each change as it comes, or switch modes with ⇧Tab.

| Shortcut | Action |
|---|---|
| ⌘K | Command palette |
| ⌘N or ⌘⇧O | New session |
| ⌘O | Open folder |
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
│ window, app:// protocol + CSP, IPC bridge, auto-update,                 │
│ notifications, menu, sidecar supervision                                   │
└───────┬─────────────────────────────────────────────┬──────────────────────┘
        │ preload: window.harness (contextIsolation,  │ NDJSON over stdio
        │ sandboxed renderer, no Node)                │
┌───────┴────────────────────┐     ┌──────────────────┴─────────────────────────┐
│ React renderer (apps/web)  │     │ Node pi sidecar (packages/sidecar)          │
│ chat, approvals, Work      │     │ pi SDK: AgentSession, models, sessions,     │
│ Panel, settings, palette   │     │ MCP, skills · projects · subagents ·        │
└────────────────────────────┘     │ workspace · providers                       │
        ▲ HTTP + SSE (browser,     └──────────────────┬─────────────────────────┘
        │ loopback only)                              │ NDJSON over stdio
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
| Credentials | Stored in `~/.pi/agent/auth.json` (mode `0600`), shared with the `pi` CLI |
| Audit | Every decision, write and command logged to `~/.harness/audit/` |
| Web UI | Loopback only, with a per-launch token |
| Projects | Project-level `.pi` resources load only after you trust them |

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
npm run dev                      # sidecar + Vite dev server with hot reload (add -- --demo for no API key)
npm test                         # sidecar + desktop + web tests (node:test, scripted fake model)
npm run test:all                 # all JS/TS tests + Rust host-core tests
cargo test -p host-core          # Rust policy, sandbox and protocol tests
xvfb-run -a node apps/desktop/test/e2e.mjs   # the real Electron app, end to end
```

CI runs the full suite, including the Electron end-to-end test, on macOS, Windows and Linux. Tagging `v*`
builds and publishes signed installers as a draft release.

| Path | Contents |
|---|---|
| `apps/desktop` | Electron main process, preload, sidecar client, updater, packaging |
| `apps/web` | React 19 + Vite renderer |
| `packages/sidecar` | pi runtime host, permission guard, API, transports, features (subagents, workspace, providers, MCP) |
| `crates/host-core` | Rust host core |
| `docs/protocol.md` | Frontend ↔ sidecar API |

## License

[MIT](LICENSE). Tandem builds on [pi](https://github.com/earendil-works/pi), which is also MIT-licensed.
