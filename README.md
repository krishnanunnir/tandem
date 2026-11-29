# Harness

A terminal + web coding-agent harness, built from scratch. It runs an LLM in a
tool-use loop (Claude Code style) against your repository, with **zero Python
dependencies** — pure standard library, so it runs comfortably on a Raspberry Pi
or any low-power box.

## Features

- **Agent loop** — user message → LLM → tool calls → results → LLM → answer
- **Tools** — `read_file`, `write_file`, `edit_file` (exact search/replace),
  `list_dir`, `grep`, `bash`
- **Two UIs**
  - `harness` — terminal REPL
  - `harness ui` — a desktop-app-style web UI on `127.0.0.1` (see below)
- **Permissions** — destructive tools (`bash`, `write_file`, `edit_file`)
  require explicit approval; opt out with `auto_approve` or `HARNESS_AUTO_APPROVE=1`
- **Sandboxing basics** — file tools are restricted to the working directory,
  reads are capped at 200 KB, tool output is truncated
- **Session transcripts** — append-only JSONL logs in `.harness/sessions/`
- **Providers** — Anthropic, any OpenAI-compatible endpoint, and a built-in
  `mock` provider for offline testing

## Install

```bash
pip install .          # or run straight from the repo: python -m harness.cli
```

Python 3.9+ — nothing else.

## Configure

```bash
export ANTHROPIC_API_KEY=sk-...            # or OPENAI_API_KEY
export HARNESS_PROVIDER=anthropic          # or openai, or mock
export HARNESS_MODEL=claude-sonnet-4-20250514
```

Optional `~/.harness/config.json`:

```json
{
  "provider": "anthropic",
  "model": "claude-sonnet-4-20250514",
  "auto_approve": false,
  "max_iterations": 40,
  "max_output_bytes": 20000
}
```

For OpenAI-compatible endpoints (Ollama, vLLM, etc.) set `base_url` there too.

## Use

```bash
harness                 # terminal REPL in the current directory
harness /path/to/repo   # work on a specific repo
harness . "explain the build"   # one-shot query
harness ui              # web UI at http://127.0.0.1:8765
```

REPL commands: `/exit`, `/clear`, `/model`, `/ui`.

### Web UI

`harness ui` opens a polished, Claude Code desktop-style workspace:

![Harness web UI, dark](docs/screenshot-dark.png)

![Harness web UI, light](docs/screenshot-light.png)

- **Session sidebar** — every conversation is saved; search, grouped by day,
  click to resume where you left off (context is rebuilt from the transcript)
- **Tool timeline** — compact `Read` / `Search` / `Update` / `Bash` rows with
  live status, durations, `+/−` line counts, inline diffs for edits and a
  `⎿` preview of command output; click any row to expand
- **Permission prompts** — preview the exact command or diff, then
  `1` Yes · `2` Always allow this tool for the session · `3` No (or `Esc`)
- **Permission mode** — `Shift+Tab` toggles *Ask before edits* / *Auto-accept*
- **Interrupt** — `Esc` or the stop button cancels the current turn
- **Slash commands** — type `/` for `/new`, `/stop`, `/auto`, `/theme`, `/help`…
- **Markdown** answers with highlighted, copyable code blocks and tables
- Light and dark themes (follows the system), keyboard shortcuts
  (`⌘/Ctrl+B` sidebar, `⌘/Ctrl+Shift+O` new session, `⌘/Ctrl+/` help),
  and a responsive layout for phones and tablets

Offline demo without any API key:

```bash
HARNESS_PROVIDER=mock harness
```

## Performance on low-power hardware

- No Node/Electron/npm — the web UI is a single static HTML file (~80 KB
  uncompressed, vanilla JS, no framework, no external fonts or CDNs) served by stdlib `http.server`
- Threaded loopback server; the agent runs in a worker thread and the browser
  polls a compact incremental event log (`/api/events?since=N`) instead of
  holding streaming connections open
- Bounded I/O everywhere: capped file reads, truncated tool output, capped grep
  results — no runaway memory on a Pi

## Tests

```bash
python -m unittest discover tests
```
