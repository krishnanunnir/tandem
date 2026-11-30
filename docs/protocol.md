# Tandem protocol

All frontends talk to the pi **sidecar** (`packages/sidecar`) through one
transport-neutral API: `call(method, params) → result` and an **event stream**.

| Transport | Used by | Commands | Events |
|---|---|---|---|
| stdio NDJSON (`harness --stdio`) | Electron main process | `{"id","method","params"}` → `{"id","result"}` / `{"id","error":{"code","message"}}` | `{"events":[…]}` lines |
| HTTP | browser (loopback) | `POST /api/call {"method","params"}` → `{"result"}` / `{"error","code"}` | `GET /api/stream` (SSE, each `data:` is a JSON array of events) |

The Electron preload exposes the same shape to the renderer:

```ts
window.harness = {
  call(method: string, params?: object): Promise<any>,   // rejects with Error(message) & .code
  onEvents(cb: (events: WireEvent[]) => void): () => void,
  onMenu(cb: (action: string) => void): () => void,       // native menu / shortcuts
  desktop: { pickFolder(): Promise<string|null>, openExternal(url), notify(title, body), setBadge(n), installUpdate(), checkUpdate(), platform }
}
```

Desktop specifics: the renderer is served from `app://harness/` (no token: `__HARNESS_TOKEN__`
becomes `""`). Menu actions: `session.new` (⌘N), `folder.open` (⌘O, the renderer calls
`desktop.pickFolder()` then `projects.open`), `palette` (⌘K), `settings` (⌘,),
`sidebar.toggle` (⌘B), `workPanel.toggle` (⌘J). Folders passed on the command line
(`harness-desktop /path`) or via macOS open-file are opened by the main process and arrive as
a `projects` event. Calls made while the sidecar (re)starts wait for it; calls in flight when
it dies reject with code `sidecar_exited`.

HTTP auth: header `X-Harness-Token` (or `?token=` for SSE). The page served on
loopback embeds the token as the literal `__HARNESS_TOKEN__` (renderer reads it from
`<meta name="harness-token" content="__HARNESS_TOKEN__">`).

Project-scoped methods take `projectId` (optional: defaults to the most recently
opened project). Every event emitted by a project carries `p: projectId`.

## Methods

### App, projects, settings
| method | params | result |
|---|---|---|
| `app.info` | – | `{projects, methods}` |
| `projects.list` | – | `Project[]` = `{id, path, name, pinned?, lastOpened, open}` |
| `projects.open` | `{path}` | `Project` (registers + starts it) |
| `projects.remove` / `projects.pin` | `{id}` / `{id, pinned}` | `Project[]` |
| `settings.get` / `settings.set` | – / `{key, value}` | settings object |

### Models & providers (global)
| method | params | result |
|---|---|---|
| `models.list` | – | `{providers:[{id,name,stored,configured,oauth,authTypes,custom}], models:[{provider,id,name,reasoning,contextWindow,cost,available}]}` |
| `providers.setKey` / `providers.removeKey` | `{provider, key}` / `{provider}` | `models.list` result |
| `providers.addCustom` | `{id, name, baseUrl, api, apiKey?, models:[{id,name?,contextWindow?,reasoning?}]}` | `models.list` result |
| `providers.removeCustom` | `{id}` | `models.list` result |
| `providers.discover` | `{baseUrl}` | `{models:[{id}]}` (OpenAI-compatible `/models`, e.g. Ollama, LM Studio) |
| `providers.oauthStart` | `{provider}` | `{flowId}`; progress arrives as `oauth` events |
| `providers.oauthRespond` / `providers.oauthCancel` | `{flowId, value}` / `{flowId}` | `{ok}` |
| `models.getOverride` / `models.setOverride` | `{provider, id}` / `{provider, id, temperature?, maxTokens?, contextWindow?}` | override object (pi `modelOverrides` in models.json) |

### Conversation (project-scoped)
| method | params | result |
|---|---|---|
| `snapshot` | – | `{state, messages, approvals}` |
| `state` | – | `State` |
| `prompt` | `{text, as?: "steer"|"followUp", images?: [{data(base64), mimeType}]}` | `{status: "started"|"queued"|"handled"}` |
| `bash` | `command`, `exclude?` | `{id}`; streams `bash_start` / `bash_delta` / `bash_end` events. User-typed shell command (`!cmd`; `exclude` = `!!cmd`, output kept out of the model context). Runs through the host core (root-confined, audited), no approval. |
| `abort` | – | `{restored}` |
| `approve` | `{id, allow, remember?: "session"|"project", feedback?}` | `{ok}` |
| `mode.set` | `{mode: "ask"|"acceptEdits"|"plan"|"bypass"}` | `State` |
| `model.set` / `thinking.set` | `{provider, id}` / `{level}` | `State` |
| `compact` | `{instructions?}` | `State` |
| `plan.save` / `plan.list` | `{markdown, title?}` / – | `{path}` / `[{path,title,modified}]` (`.pi/plan/*.md`) |

### Sessions (project-scoped)
| method | params | result |
|---|---|---|
| `sessions.list` | `{query?}` (full-text) | `[{path,id,name,title,created,modified,messages,parent,pinned?,archived?,snippet?}]` |
| `session.new` / `session.open` | – / `{path}` | `State` |
| `session.rename` | `{name}` | `State` |
| `session.forkPoints` / `session.fork` | – / `{entryId}` | `[{entryId,text}]` / `{text}` |
| `session.flags` | `{path, pinned?, archived?, section?}` (`section: null` takes it out of its section) | sessions list |
| `sections.list` | – | `[{id, name}]` user sidebar sections, in order |
| `sections.create` | `{name}` | sections |
| `sections.rename` | `{id, name}` | sections |
| `sections.delete` | `{id}` (its sessions go back to the date groups) | sections |
| `sections.reorder` | `{ids}` (every section id once, new order) | sections |
| `session.resume` | – | `{status}` (continues interrupted work) |

### Delegation (project-scoped)
| method | params | result |
|---|---|---|
| `orchestrate.start` | `{objective, workers:[{title, task}]}` | `{runId}`; progress as `worker` events |
| `orchestrate.stop` | `{runId}` | `{ok}` |
| `children.list` | – | `[{id, parentId, title, status, sessionFile?, model?}]` live child sessions |
| `children.stop` | `{id}` | `children.list` result (disposes the child; its transcript stays nested under the parent) |

The model delegates with the same tools as Claude Code. **`Agent`**
`{description, prompt, subagent_type?, model?, run_in_background?, isolation?}` starts
one agent per call (several calls in one message run in parallel). `subagent_type` is
`general-purpose` (default), `Explore` or `Plan` (both read-only), or a custom agent
from `~/.claude/agents/**/*.md` or, in a trusted project, `.claude/agents/**/*.md`
(project files win). Frontmatter: `name` (at most 256 characters, no `:`, not starting
with `-`), `description`, `tools` and `disallowedTools` (comma or YAML list;
`disallowedTools` applies first), `model`, `background`, `isolation: worktree`,
`maxTurns` (stops the agent after that many turns and returns what it has),
`omitClaudeMd`, `effort` (the agent's thinking level), `permissionMode` (`default`/`manual`,
`acceptEdits`, `plan`, `bypassPermissions`, `dontAsk` which refuses whatever would ask, and
`auto`, which runs as `default` here; ignored while the session is in bypass or accept-edits
mode), `skills` (their full text goes in the agent's context at start), `memory` (`user`,
`project` or `local`: a folder under `.claude/agent-memory[-local]/<name>` or
`~/.claude/agent-memory/<name>`, with MEMORY.md's first 200 lines in the prompt and read,
write and edit turned on), `mcpServers` (configured server names or inline `{name: config}`
definitions; without it the agent gets the session's MCP servers), `hooks` (command hooks
for `PreToolUse`, `PostToolUse` and `Stop`, run as SubagentStop, with Claude Code's JSON
stdin and exit-code-2 protocol) and `color` (shown in the Agents panel); other fields,
such as `initialPrompt`, which only applies to an agent run as the main session, are ignored. The body is the agent's system prompt, which
replaces the main one. Explore and Plan leave out project instructions. Custom agents
started by the session run in the background unless `run_in_background: false`
(`background: true` always does). A `deny` policy for `Agent(<type>)` removes that type. `model` takes an alias (`sonnet`, `haiku`…),
`provider/id` or `inherit`. `isolation: "worktree"` runs the agent in a new git worktree
at `.claude/worktrees/agent-<id>` on branch `worktree-agent-<id>`; the worktree is removed
afterwards if nothing changed, otherwise its path and branch are in the result; the
worktree starts from the default branch (`origin/HEAD`, else `HEAD`). Agents get
`Agent`, `SendMessage` and `TaskStop` for agents of their own, up to 3 levels deep
(an agent whose `tools` leave out `Agent` cannot nest), but never the session tools; a
nested background agent's note goes to the agent that started it while it runs,
otherwise to the session. At most 20 agents run at once ("Concurrent subagent limit
reached"). `CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH` and `CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS`
change the two limits, as in Claude Code. An agent's permission prompts appear in the
session and name the agent; declining refuses only that call. On an API error the result is the agent's partial output, or "Agent
terminated early due to an API error: …". The result ends with `agentId: …` and
`<usage>subagent_tokens, tool_uses, duration_ms</usage>`. A background agent returns at
once and later posts a `<task-notification>`. **`SendMessage`** `{to, message}` reaches
a running agent at its next tool round, or resumes a finished one in the background
with its context; **`TaskStop`** `{task_id}` stops a running agent, which then refuses
further messages. None of these ask for
approval (the agent's own tool calls do). Each agent runs in its own session (listed
under the parent) and streams `subagent` events.

**Started sessions** are full sessions a parent's agent starts with **`start_session`**
(`{title, prompt, model?, context?, use_worktree?, report_back?, initiation?}`; `context: "fork"`
starts it from a copy of the parent's conversation, `"fresh"` is the default;
`use_worktree` runs it in its own worktree, removed on `stop_session` if unchanged).
`initiation` works like the desktop app's: `offer` (default) shows the user an approval
card with **New session** / **Do it here** in every permission mode and waits (on "Do
it here" the agent is told to do the task itself); `user_asked` starts it at once;
`own_initiative` returns at once with a `proposal_id` and leaves the card up, starting
the session if the user accepts it later (an unanswered proposal expires after a week). The parent drives it with `SendMessage` (`to` is the
session id), **`list_sessions`** (`{session_id?}`) and **`stop_session`**
(`{session_id}`). A session's id works as a `projectId` for every project-scoped
method, so the UI opens it like any session; its `State` carries
`child: {parentId, title, reportBack}`. A started session has `SendMessage` and
`TaskStop` for its own agents, but not `start_session`.

Notes: when a started session ends a turn, a `<child-session id title>…</child-session>`
note with the first 400 characters of its reply goes to the parent (unless
`report_back` is false); background agents post `<task-notification>`s. Notes from
turns the parent started wake it, as one follow-up message, once the parent is idle
and nothing it started is still working. Notes from turns the user drove in the
session, or that were stopped or failed, wait for the parent's next turn, as do all
notes after 8 wake-ups in a row with no turn from the user. The UI shows each note as
a one-line notice. After a restart, `SendMessage` and `list_sessions` reopen a session
(and its worktree) from the parent's transcript, including sessions started with the
earlier `session_start` tool. The UI still labels the earlier tool names (`subagent`,
`session_*`) in old transcripts.

### Workspace (project-scoped)
| method | params | result |
|---|---|---|
| `files.search` | `{query}` | `string[]` |
| `files.list` | `{dir?}` | `[{name, path, dir}]` |
| `files.read` | `{path}` | `{text, truncated, binary, size}` |
| `git.status` | – | `{branch, ahead, behind, files:[{path, index, worktree, added, removed}]}` |
| `git.diff` | `{path, staged?}` | `{patch}` |
| `git.stage` / `git.unstage` / `git.revert` | `{paths}` | `git.status` result |
| `git.commit` | `{message}` | `git.status` result |
| `git.worktrees` / `git.worktree.create` | – / `{name}` | `[{path, branch}]` / `Project` |
| `trust.set` | `{trusted}` | `State` |
| `rules.remove` | `{key}` | `State` |
| `policy.get` / `policy.set` | – / `{tool, action: "allow"|"ask"|"deny"|null}` | `{tools: Record<string, action>}` |

### Extensions (global)
| method | params | result |
|---|---|---|
| `mcp.list` | `{projectId?}` | `[{name, scope:"user"|"project", command?, args?, url?, status, tools, error?}]` |
| `mcp.add` / `mcp.remove` | `{name, scope, command?, args?, url?, env?, headers?, description?}` / `{name, scope}` | `mcp.list` result |
| `mcp.setEnabled` | `{name, scope, enabled}` | `mcp.list` result |

## Events

Every event is `{t: string, p?: projectId, ...}`.

| t | fields | meaning |
|---|---|---|
| `hello` | `projects` | stream opened |
| `projects` | `projects` | project list changed |
| `reset` | `snapshot` | the project's session was (re)loaded: re-render |
| `state` | `state` | state changed |
| `busy` / `idle` | – / `aborted, error` | turn started / settled |
| `msg` | `msg` | a non-assistant message was appended (user, bash, compaction…) |
| `a_start` / `delta` / `a_end` | `id` / `id, i, k: "text"|"thinking", d` / `id, msg` | assistant message streaming |
| `tool_start` / `tool_update` / `tool_end` | `id, name, args, parent?` / `id, text` / `id, name, isError, text, details, ms` | tool execution |
| `approval` / `approval_done` | `req` / `id, allow` | permission prompt |
| `queue` | `steering, followUp` | queued messages |
| `compaction` / `retry` / `error` | … | |
| `sessions_changed` | – | session list changed (flags, new files) |
| `subagent` | `id, parentToolCallId, title, status, sessionFile?, text?, tools?` | subagent progress |
| `children` | `children` | live child sessions changed (no `p`) |
| `worker` | `runId, id, title, status, sessionFile?, summary?` | orchestrator worker progress |
| `oauth` | `flowId, kind: "url"|"prompt"|"progress"|"done"|"error", url?, message?, promptType?` | provider sign-in flow |
| `sidecar` | `state: "starting"\|"ready"\|"restarting"\|"stopped"\|"failed", restarts, pid?, startupMs?, exitCode?, signal?, retryInMs?, error?` | desktop only: sidecar process status (after `ready` following a restart, re-fetch state) |
| `update` | `state, version?, percent?, message?` | desktop auto-update progress (Electron only) |

`State` = `{projectId, cwd, project, branch, sessionId, sessionFile, name, model, thinking,
thinkingLevels, busy, compacting, queue, context, stats, mode, rules, trust, tools,
autoCompaction, modelError, interrupted?}`.

Wire messages (snapshot / `msg` / `a_end`) are `{role: "user", text, images}`,
`{role: "assistant", blocks: [{k:"text",text}|{k:"thinking",text}|{k:"tool",id,name,args}], stop, error, usage, model}`,
`{role: "toolResult", id, name, isError, text, details}`, `{role: "bash", command, output, exitCode}`,
`{role: "compaction", summary, tokensBefore}`, `{role: "branch", summary}`, `{role: "custom", customType, text}`.
