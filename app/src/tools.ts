import type { AgentTool } from "@mariozechner/pi-agent-core";
import { Type, type Static } from "typebox";
import { api } from "./api";

const BashSchema = Type.Object({
  command: Type.String({ description: "The shell command to run in the workspace root" }),
});
const ReadSchema = Type.Object({
  path: Type.String({ description: "Workspace-relative file path" }),
});
const WriteSchema = Type.Object({
  path: Type.String({ description: "Workspace-relative file path" }),
  content: Type.String({ description: "Full file content to write" }),
});
const EditSchema = Type.Object({
  path: Type.String({ description: "Workspace-relative file path" }),
  oldText: Type.String({ description: "Exact existing text to replace" }),
  newText: Type.String({ description: "Replacement text" }),
  replaceAll: Type.Optional(Type.Boolean({ description: "Replace every occurrence" })),
});
const LsSchema = Type.Object({
  path: Type.Optional(Type.String({ description: "Workspace-relative directory (default: root)" })),
});
const GrepSchema = Type.Object({
  pattern: Type.String({ description: "Regular expression to search for" }),
  glob: Type.Optional(Type.String({ description: "File glob filter, e.g. *.ts" })),
  path: Type.Optional(Type.String({ description: "Workspace-relative directory to search" })),
});

function text<T>(details: T, textContent: string) {
  return {
    content: [{ type: "text" as const, text: textContent }],
    details,
  };
}

async function run<T>(
  op: string,
  fn: () => Promise<{ content: { type: "text"; text: string }[]; details: T }>
) {
  try {
    return await fn();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`${op} failed: ${message}`);
  }
}

export const bashTool: AgentTool<typeof BashSchema, { command: string; code: number; stdout: string; stderr: string }> = {
  name: "bash",
  label: "Bash",
  description:
    "Run a shell command in the workspace root via /bin/sh. Use for builds, tests, git, and inspection. Output is truncated to 100KB.",
  parameters: BashSchema,
  executionMode: "sequential",
  async execute(_id, params) {
    const result = await run("bash", async () => {
      const r = await api.exec(params.command);
      let out = `$ ${params.command}\n`;
      if (r.stdout) out += r.stdout;
      if (r.stderr) out += (r.stdout ? "\n" : "") + `[stderr]\n${r.stderr}`;
      out += `\n[exit code: ${r.code}${r.timedOut ? " (timed out)" : ""}]`;
      return text({ command: params.command, code: r.code, stdout: r.stdout, stderr: r.stderr }, out);
    });
    return result;
  },
};

export const readTool: AgentTool<typeof ReadSchema, { path: string; size: number }> = {
  name: "read",
  label: "Read",
  description: "Read a text file from the workspace (max 512KB).",
  parameters: ReadSchema,
  async execute(_id, params) {
    return run("read", async () => {
      const r = await api.readFile(params.path);
      return text({ path: r.path, size: r.size }, r.content);
    });
  },
};

export const writeTool: AgentTool<typeof WriteSchema, { path: string; bytes: number }> = {
  name: "write",
  label: "Write",
  description: "Create or overwrite a file in the workspace with the given content.",
  parameters: WriteSchema,
  async execute(_id, params) {
    return run("write", async () => {
      const r = await api.writeFile(params.path, params.content);
      return text(r, `Wrote ${r.bytes} bytes to ${r.path}`);
    });
  },
};

export const editTool: AgentTool<typeof EditSchema, { path: string; replacements: number }> = {
  name: "edit",
  label: "Edit",
  description:
    "Replace an exact text snippet in a file. oldText must appear exactly once unless replaceAll is true.",
  parameters: EditSchema,
  async execute(_id, params) {
    return run("edit", async () => {
      const r = await api.editFile(params.path, params.oldText, params.newText, params.replaceAll);
      return text(r, `Applied ${r.replacements} replacement(s) in ${r.path}`);
    });
  },
};

export const lsTool: AgentTool<typeof LsSchema, { path: string; entries: unknown[] }> = {
  name: "ls",
  label: "List",
  description: "List the entries of a workspace directory.",
  parameters: LsSchema,
  async execute(_id, params) {
    return run("ls", async () => {
      const r = await api.ls(params.path ?? ".");
      const listing = r.entries
        .map((e) => `${e.type === "dir" ? "d" : e.type === "file" ? "f" : "?"} ${e.name}${e.type === "file" ? ` (${e.size}B)` : ""}`)
        .join("\n");
      return text({ path: params.path ?? ".", entries: r.entries }, listing || "(empty directory)");
    });
  },
};

export const grepTool: AgentTool<typeof GrepSchema, { matches: unknown[]; truncated: boolean }> = {
  name: "grep",
  label: "Grep",
  description: "Search the workspace with a regular expression using ripgrep. Returns up to 200 matches.",
  parameters: GrepSchema,
  async execute(_id, params) {
    return run("grep", async () => {
      const r = await api.grep(params.pattern, params.glob, params.path);
      const out = r.matches.map((m) => `${m.path}:${m.line}: ${m.text}`).join("\n");
      return text(
        { matches: r.matches, truncated: r.truncated },
        (out || "No matches") + (r.truncated ? "\n[truncated]" : "")
      );
    });
  },
};

export type { Static };
