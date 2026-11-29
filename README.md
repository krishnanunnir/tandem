# Harness

A desktop coding-agent harness with [pi](https://github.com/badlogic/pi-mono) underneath — a Claude Code desktop–style UI on top of the pi coding agent engine.

## Architecture

```
┌────────────────────────────┐
│  apps/ui (React 19 + Vite) │  chat, tool cards, session sidebar, model picker
└────────────┬───────────────┘
             │ WebSocket (JSON, 127.0.0.1, bearer token)
┌────────────┴───────────────┐
│  @harness/bridge            │  one pi process per workspace, event fan-out,
│  (packages/bridge)          │  session/model/steering orchestration
└────────────┬───────────────┘
             │ pi RPC (JSON lines over stdio)
┌────────────┴───────────────┐
│  @mariozechner/pi-coding-   │  the actual agent: tools, sessions, providers
│  agent (pi --mode rpc)      │
└────────────────────────────┘
```

- **`packages/protocol`** — shared TypeScript types for the bridge↔UI wire protocol.
- **`packages/bridge`** — spawns one pi RPC process per workspace via `RpcClient`, exposes a typed request/response + event-stream protocol over an authenticated loopback WebSocket. Also lists sessions through pi's `SessionManager`.
- **`apps/ui`** — Claude Code desktop–style interface: streaming markdown answers, thinking blocks, collapsible tool cards (bash/read/write/edit/grep), session sidebar, model & thinking-level pickers, steer/queue/abort controls.
- **`apps/desktop`** — Electron shell. The main process runs the bridge and hands the renderer a one-time token over a context bridge; includes a native workspace picker.

The bridge binds to `127.0.0.1` only and requires a bearer token; in desktop mode the token never touches the renderer bundle (delivered via preload IPC).

## Getting started

Requires Node ≥ 20 or Bun ≥ 1.2.

```bash
bun install

# run everything (bridge + UI with hot reload)
bun run dev
# UI: http://localhost:5173 (bridge port/token written to ~/.harness/server.json)

# or run the bridge standalone
bun run dev:server
```

The pi agent reads provider credentials from its usual places (`~/.pi/agent/` or environment variables). Open a workspace path in the sidebar and start prompting.

### Desktop app

```bash
cd apps/desktop
bunx electron .
```

Electron must be able to download its platform binary; in restricted environments install it with `ELECTRON_SKIP_BINARY_DOWNLOAD=0` and a reachable mirror.

## Scripts

| Command | Description |
| --- | --- |
| `bun run typecheck` | Typecheck all packages |
| `bun run build` | Build all packages |
| `bun test` | Integration tests (spawns a real pi process) |

## Protocol

Requests are `{ id, method, params? }`; responses are `{ id, ok, result | error }`. Server pushes events:

- `agent_event` — pi agent events (streaming deltas, tool execution start/update/end, turn boundaries)
- `state` — session state snapshot (model, thinking level, streaming flag, message count)

Methods: `workspace/open`, `workspace/list`, `session/{list,new,switch,name}`, `state/get`, `messages/get`, `commands/get`, `model/{list,set,cycle}`, `thinking/{set,cycle}`, `agent/{prompt,steer,followUp,abort}`, `stats/get`, `bash/{exec,abort}`.
