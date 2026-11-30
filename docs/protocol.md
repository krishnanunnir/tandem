# Tandem protocol

All frontends talk to the pi **sidecar** (`packages/sidecar`) through one
transport-neutral API: `call(method, params) → result` and an **event stream**.

| Transport | Used by | Commands | Events |
|---|---|---|---|
| stdio NDJSON (`harness --stdio`) | Electron main process | `{"id","method","params"}` → `{"id","result"}` / `{"id","error":{"code","message"}}` | `{"events":[…]}` lines |
| HTTP | browser + LAN Web UI | `POST /api/call {"method","params"}` → `{"result"}` / `{"error","code"}` | `GET /api/stream` (SSE, each `data:` is a JSON array of events) |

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
`<meta name="harness-token" content="__HARNESS_TOKEN__">`). LAN browsers get an empty
token and must pair: `POST /api/pair {"code":"123456","name":"iPad"}` → `{"token"}`; store
it and use it like the loopback token.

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
| `goal.set` | `{objective, criteria: string[], maxRounds?}` | `State` (starts the goal run) |
| `goal.stop` / `goal.clear` | – | `State` |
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

The model can also call the **`subagent`** tool itself (`{task, title?}` or
`{tasks:[{title, task}]}` for parallel work). Each subagent runs in its own child
session (listed under the parent) and streams `subagent` events.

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
| `plugins.list` | – | `[{id, name, version, description, enabled, contributes, source}]` |
| `plugins.marketplace` | – | `[{id, name, description, source, installed}]` |
| `plugins.install` / `plugins.uninstall` / `plugins.setEnabled` | `{source}` (folder, `.piplug`, git URL, `bundled:<id>`) / `{id}` / `{id, enabled}` | `plugins.list` result |
| `plugins.asset` | `{id, kind: "theme"|"panel", name}` | `{content}` (CSS or HTML of an enabled plugin) |
| `import.scan` | `{projectId?}` | `[{source:"claude-code"|"codex"|"opencode", path, cwd, title, modified, messages, imported, importedAs?, matchesProject}]` (project matches first) |
| `import.run` | `{items:[{source, path}], projectId?, force?}` | `{imported:[{path, title, skipped?}], failed?}` (only sources a scan finds) |
| `services.list` / `services.logs` | – / `{key}` | plugin services `[{key, pluginId, id, status, pid, restarts}]` / `{lines}` |
| `bus.publish` | `{topic, data, from?}` | `{ok}` (≤ 64 KB JSON; topics `[\w.:-]{1,100}`) |
| `mcpControl.status` / `.enable` / `.disable` | – | `{enabled, url, configFile}` |
| `lan.status` / `lan.enable` / `lan.disable` / `lan.newCode` / `lan.revoke` | – / `{port?}` / – / – / `{id}` | `{enabled, urls, code, expiresAt, devices}` |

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
| `goal` | `goal: {objective, criteria:[{text, met}], status, round, maxRounds, note?}` | goal progress |
| `subagent` | `id, parentToolCallId, title, status, sessionFile?, text?, tools?` | subagent progress |
| `worker` | `runId, id, title, status, sessionFile?, summary?` | orchestrator worker progress |
| `oauth` | `flowId, kind: "url"|"prompt"|"progress"|"done"|"error", url?, message?, promptType?` | provider sign-in flow |
| `lan` | `status` | LAN Web UI status changed |
| `sidecar` | `state: "starting"\|"ready"\|"restarting"\|"stopped"\|"failed", restarts, pid?, startupMs?, exitCode?, signal?, retryInMs?, error?` | desktop only: sidecar process status (after `ready` following a restart, re-fetch state) |
| `plugins` | – | installed plugins changed |
| `services` | `services` | plugin service status changed |
| `bus` | `topic, data, from` | message-bus message (from the UI, a plugin frame or a service) |
| `update` | `state, version?, percent?, message?` | desktop auto-update progress (Electron only) |

`State` = `{projectId, cwd, project, branch, sessionId, sessionFile, name, model, thinking,
thinkingLevels, busy, compacting, queue, context, stats, mode, rules, trust, tools,
autoCompaction, modelError, goal?, interrupted?}`.

Wire messages (snapshot / `msg` / `a_end`) are `{role: "user", text, images}`,
`{role: "assistant", blocks: [{k:"text",text}|{k:"thinking",text}|{k:"tool",id,name,args}], stop, error, usage, model}`,
`{role: "toolResult", id, name, isError, text, details}`, `{role: "bash", command, output, exitCode}`,
`{role: "compaction", summary, tokensBefore}`, `{role: "branch", summary}`, `{role: "custom", customType, text}`.
