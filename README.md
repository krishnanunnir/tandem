# Harness

A Claude Code-style desktop coding agent UI — with [pi](https://github.com/badlogic/pi-mono) underneath.

Harness is a local, loopback-only desktop harness for the pi agent stack:

- **Agent runtime**: [`@mariozechner/pi-agent-core`](https://www.npmjs.com/package/@mariozechner/pi-agent-core) — pi's stateful agent loop with streaming, steering, tool execution, and aborts.
- **LLM layer**: [`@mariozechner/pi-ai`](https://www.npmjs.com/package/@mariozechner/pi-ai) — multi-provider model catalog, streaming, and thinking levels.
- **UI kit**: [`@mariozechner/pi-web-ui`](https://www.npmjs.com/package/@mariozechner/pi-web-ui) — pi's chat panel, message renderers, model selector, settings, and session storage.
- **Workspace server**: a zero-dependency Bun server (this repo) that executes the coding tools (`bash`, `read`, `write`, `edit`, `ls`, `grep`) against a workspace directory, with path jailing so the agent can never touch files outside the workspace.

## Architecture

```
┌────────────────────────── Browser UI (app/) ──────────────────────────┐
│  Sidebar: sessions, model selector, settings, workspace info          │
│  pi-web-ui ChatPanel: streaming messages, tool renders, input editor  │
│  Agent (pi-agent-core) runs client-side; tools call the server below  │
└──────────────────────────────────┬───────────────────────────────────┘
                                   │ fetch /api/* (loopback only)
┌────────────────────────── ▼ ─────────────────────────────────────────┐
│  Bun workspace server (server/) — 127.0.0.1:8787                     │
│  exec · read · write · edit · ls · grep  (path-jailed, size-capped)   │
└───────────────────────────────────────────────────────────────────────┘
```

The agent loop, model catalog, API-key storage (IndexedDB), and all chat UI come from pi. Harness contributes the desktop shell, the session sidebar, and a hardened local tool server.

## Requirements

- [Bun](https://bun.sh) ≥ 1.1
- An API key for a provider (e.g. Anthropic) — added in-app via Settings → API Keys
- `ripgrep` on PATH for the `grep` tool

## Usage

```sh
bun install

# production: build the UI, then serve it from the workspace server
bun run build
bun run start --workspace /path/to/your/project
# open http://127.0.0.1:8787

# development: Vite dev server with /api proxied to the tool server
bun run dev   # terminal 1: tool server (workspace = cwd)
(cd app && bun run dev)   # terminal 2: http://localhost:5173
```

The server binds to `127.0.0.1` only — it is never reachable from the network.

## Tools

| Tool   | What it does                                                        |
| ------ | ------------------------------------------------------------------- |
| `read` | Read a workspace file (≤ 512 KB)                                     |
| `write`| Create or overwrite a file                                          |
| `edit` | Replace an exact text snippet (unique, or `replaceAll`)             |
| `bash` | Run a shell command in the workspace root (≤ 120 s, output-capped)   |
| `ls`   | List a directory                                                    |
| `grep` | ripgrep search, up to 200 matches                                   |

All paths are resolved inside the workspace root; `..` escapes and symlink escapes are rejected server-side.

## Workspace layout

```
app/      Vite frontend: agent, tools bridge, shell UI
server/   Bun loopback server: tool execution + static file serving
```
