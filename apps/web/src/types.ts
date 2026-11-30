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

export interface GoalState {
  objective: string;
  criteria: { text: string; met?: boolean }[];
  status: string;
  round?: number;
  maxRounds?: number;
  note?: string;
}

export interface State {
  projectId?: string;
  cwd: string;
  project: string;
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
  goal?: GoalState | null;
  interrupted?: boolean | { reason?: string } | null;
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
  createdAt?: number;
}

export interface Snapshot {
  state: State;
  messages: WireMessage[];
  approvals: ApprovalReq[];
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
  updated: number;
}

export interface PluginInfo {
  id: string;
  name: string;
  version?: string;
  description?: string;
  enabled: boolean;
  runsCode?: boolean;
  source?: string;
  contributes?: {
    commands?: { name: string; description?: string; prompt: string }[];
    /** html / css are paths inside the plugin; fetch content with plugins.asset. */
    panels?: { id: string; title: string; html?: string; icon?: string }[];
    themes?: { id: string; name: string; css?: string; dark?: boolean }[];
    [k: string]: any;
  };
}
