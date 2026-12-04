/** Wire types from docs/protocol.md. Everything is optional-tolerant: backends evolve. */

export type Mode = "ask" | "acceptEdits" | "plan" | "bypass";

export interface WireEvent {
  t: string;
  p?: string;
  [k: string]: any;
}

export interface Project {
  id: string;
  path: string;
  name: string;
  pinned?: boolean;
  scratch?: boolean;
  lastOpened: number;
  open?: boolean;
}

export interface ModelRef {
  provider: string;
  id: string;
  name: string;
  reasoning?: boolean;
  contextWindow?: number;
}

export interface State {
  projectId?: string;
  cwd: string;
  project: string;
  scratch?: boolean;
  branch?: string;
  sessionId?: string;
  sessionFile?: string;
  name?: string;
  model: ModelRef | null;
  thinking?: string;
  thinkingLevels?: string[];
  busy?: boolean;
  compacting?: boolean;
  queue?: { steering: string[]; followUp: string[] };
  context?: { tokens?: number; contextWindow?: number; percent?: number } | null;
  stats?: { cost?: number; tokens?: number; toolCalls?: number } | null;
  mode: Mode;
  rules?: { session: string[]; project: string[] };
  trust?: { needed: boolean; trusted: boolean; resources: string[] };
  tools?: string[];
  autoCompaction?: boolean;
  modelError?: string | null;
  interrupted?: boolean | { reason?: string } | null;
  /** Skills from ~/.claude/skills, the project's .claude/skills and pi's skill folders; run as /name. */
  skills?: { name: string; description: string; path: string; scope: "user" | "project"; userOnly?: boolean }[];
  /** Slash commands registered by pi extensions and prompt templates; run as /name. */
  commands?: ExtensionCommandInfo[];
  /** Live non-blocking extension UI state (statuses, working message, widgets, title). */
  ui?: ExtensionUiState;
  /** Number of user/project/package extensions currently loaded. */
  extensionCount?: number;
  /** Set when this is a live child session started by a parent session's agent. */
  child?: { parentId: string; title: string; reportBack?: boolean; side?: boolean };
}

export interface ExtensionCommandInfo {
  name: string;
  description: string;
  source: "extension" | "prompt";
}

export interface AskUserQuestion {
  text: string;
  context?: string;
  options?: string[];
  multi?: boolean;
}

export type UiPromptReq =
  | { id: string; kind: "select"; title: string; options: string[]; timeout?: number; createdAt: number }
  | { id: string; kind: "confirm"; title: string; message: string; timeout?: number; createdAt: number }
  | { id: string; kind: "input"; title: string; placeholder?: string; timeout?: number; createdAt: number }
  | { id: string; kind: "editor"; title: string; prefill?: string; createdAt: number }
  | { id: string; kind: "questions"; questions: AskUserQuestion[]; toolCallId?: string; createdAt: number }
  | { id: string; kind: "custom"; title?: string; cols: number; rows: number; lines: string[]; createdAt: number };

export interface UiWidget {
  key: string;
  lines: string[];
  placement: "aboveEditor" | "belowEditor";
}

export interface ExtensionUiState {
  statuses: Record<string, string>;
  workingMessage: string | null;
  widgets: UiWidget[];
  title: string | null;
}

/** A live child session (children.list / "children" event). Its id works as a projectId. */
export interface ChildInfo {
  id: string;
  parentId: string;
  title: string;
  status: string;
  sessionFile?: string;
  model?: string;
  /** Opened by the user while the project's session was busy; not started by another session. */
  side?: boolean;
}

export type Block =
  | { k: "text"; text: string }
  | { k: "thinking"; text: string; redacted?: boolean }
  | { k: "tool"; id: string; name: string; args: any }
  | { k: "other" };

export type WireMessage =
  | { role: "user"; text: string; images?: number | { data: string; mimeType: string }[]; ts?: number }
  | { role: "assistant"; blocks: Block[]; stop?: string; error?: string; usage?: { input?: number; output?: number; cost?: number }; model?: string; ts?: number }
  | { role: "toolResult"; id: string; name: string; isError: boolean; text: string; details?: any }
  | { role: "bash"; command: string; output: string; exitCode?: number | null; excluded?: boolean; cancelled?: boolean }
  | { role: "compaction"; summary: string; tokensBefore?: number }
  | { role: "branch"; summary: string }
  | { role: "custom"; customType?: string; text: string };

export interface ApprovalReq {
  id: string;
  toolCallId: string;
  toolName: string;
  input: any;
  reason: string;
  warning?: string;
  rule?: { key: string; label: string };
  /** The agent asking, when it is not the session itself. */
  agent?: string;
  createdAt?: number;
}

export interface Snapshot {
  state: State;
  messages: WireMessage[];
  approvals: ApprovalReq[];
  prompts?: UiPromptReq[];
}

export interface SessionInfo {
  path: string;
  id: string;
  name?: string;
  title: string;
  created: number;
  modified: number;
  messages: number;
  parent?: string;
  /** Linked to a parent: "agent" is a subagent's transcript, "session" a full child session. */
  kind?: "agent" | "session";
  pinned?: boolean;
  archived?: boolean;
  /** Id of the user section it is filed under. */
  section?: string;
  snippet?: string;
}

/** A user-made sidebar section (per project, in display order). */
export interface Section {
  id: string;
  name: string;
}

export interface ProviderInfo {
  id: string;
  name: string;
  stored: boolean;
  configured: boolean;
  oauth?: boolean;
  authTypes?: string[];
  custom?: boolean;
}

export interface ModelInfo {
  provider: string;
  id: string;
  name: string;
  reasoning?: boolean;
  contextWindow?: number;
  cost?: { input?: number; output?: number };
  available: boolean;
}

export interface ModelsList {
  providers: ProviderInfo[];
  models: ModelInfo[];
}

export interface AgentRecord {
  key: string;
  kind: "subagent" | "worker";
  id: string;
  runId?: string;
  title: string;
  status: string;
  sessionFile?: string;
  text?: string;
  summary?: string;
  tools?: number;
  /** The agent file's color. */
  color?: string;
  updated: number;
}

