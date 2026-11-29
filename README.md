# Harness

A fast, local, Claude Code desktop–style workspace for the
[pi coding agent](https://github.com/earendil-works/pi). pi does the agent
work (models, tools, sessions, compaction, extensions); Harness adds a polished
UI and a **permission layer pi doesn't have**: every tool call is checked and,
when needed, paused until you approve it.

![Harness, dark](docs/screenshot-dark.png)

![Permission prompt, light](docs/screenshot-light.png)

## Quick start

```bash
npm install
npm run demo            # offline demo model, no API key needed
npm start -- ~/code/my-project          # real models
npm start -- ~/code/my-project --app    # chromeless app window (Chrome/Edge/Chromium)
npm run desktop -- ~/code/my-project    # Electron app (apps/desktop); add --demo for the offline model
```

Desktop app (`apps/desktop`): `npm run build:desktop` type-checks and bundles the Electron
main/preload and the sidecar (`dist/sidecar.mjs`, run under Electron's Node). Tests:
`npm -w @harness/desktop test` (bridge against the real bundled sidecar) and
`xvfb-run -a npm -w @harness/desktop run test:e2e` (Playwright drives the real app).
`HARNESS_SIDECAR_DEV=1` runs the sidecar from TypeScript sources with system Node instead.

Requires Node ≥ 22.19 (Node runs the TypeScript sources directly, so there's no build step).
Add an API key in **Settings → Models & keys**, or set `ANTHROPIC_API_KEY`,
`OPENAI_API_KEY`, etc. Credentials, models and sessions are shared with the pi CLI
(`~/.pi/agent`), so anything you set up in pi works here, and the reverse.

`npm link` installs a `harness` command: `harness [folder] [--port N] [--demo] [--offline] [--trust] [--app] [--no-open]`.

## Features

**Agent (pi underneath)**
- Streaming answers and visible thinking, with a thinking-level control per model
- Every pi provider and model (Anthropic, OpenAI, Google, Bedrock, OpenRouter, local…), switchable mid-session (`⌘M`)
- Steer the current turn (`⌘Enter`) or queue follow-ups (`Enter` while it works); `Esc` interrupts
- Context meter, manual and automatic compaction
- pi sessions: list, search, resume, rename, and **rewind** to an earlier message to branch from it
- Your pi prompt templates and skills work as `/name` commands

**Permissions (Harness)**
- Four modes, cycled with `Shift+Tab`:
  - *Ask before edits*: reads run freely; edits and commands ask
  - *Accept edits*: edits inside the project run; commands ask
  - *Plan mode*: read-only; the agent proposes a plan, and you approve it before anything changes
  - *Bypass*: nothing asks (must be picked explicitly; shows a warning banner)
- Prompts show the exact command or diff: `1` Yes · `2` don't ask again this session ·
  `3` always allow in this project · `Esc` No, or type instructions to decline with feedback
- Always protected (outside bypass): paths outside the project, including symlink
  escapes; writes to `.git`, `.env*`, SSH keys and credential files. Risky shell commands
  (`rm -rf`, `sudo`, `curl | sh`, force pushes…) are flagged and can never be always-allowed.
- Compound commands (`a && b`, pipes, `$(…)`) never match a saved rule
- Project trust: a folder's `.pi/` extensions, skills and settings load only after you trust it

**UI**
- Tool timeline with live output, `+/−` counts, and inline diffs with line numbers
- `@` file mentions, `/` commands, markdown with highlighted code, light and dark themes, responsive layout

## Architecture

```
Renderer (apps/web: Vite + React 19, no UI/state libraries; falls back to apps/legacy-web if not built)
   ⇅  SSE event stream + JSON commands (127.0.0.1 only, per-launch token)
Node server (src/server.ts) ── Host (src/host.ts) ── pi SDK: AgentSession, tools, sessions, models
                                   └── Guard (src/guard.ts): pi `tool_call` hook → allow / ask / deny
```

- **One process.** Node runs the sidecar TypeScript sources directly (no build step); only the renderer is built, once, with `npm run build:web`. The only runtime dependencies are pi's packages and React.
- **Fast.** Token deltas are batched to one network write per frame and painted once per
  animation frame; the page is static and opens instantly.
- **Locked to this machine.** The server binds to `127.0.0.1`, rejects foreign `Host` headers
  (DNS rebinding), requires a random per-launch token on every API call, and sends a strict CSP.
- **Offline-friendly.** `--offline` (or `PI_OFFLINE=1`) skips pi's startup network requests.

## Development

```bash
npm test          # node:test, using pi's scripted fake model, no network or API key needed
npm run build:web            # build apps/web/dist (served automatically by the sidecar)
npm run dev:web              # Vite dev server, proxies /api to a running sidecar (HARNESS_URL)
```

| Path | What |
|---|---|
| `src/guard.ts` | Permission policy, rules, approvals |
| `src/host.ts` | pi runtime, event normalisation, sessions, models, credentials |
| `src/server.ts` | HTTP + SSE server and its safety checks |
| `src/demo.ts` | Offline scripted demo model |
| `src/main.ts` | CLI |
| `apps/web` | React renderer: transport, event store, transcript, work panel, settings |
| `apps/legacy-web/index.html` | Previous single-file UI (fallback) |
