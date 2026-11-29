export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export interface FileEntry {
  name: string;
  type: "file" | "dir" | "other";
  size: number;
}

export interface GrepMatch {
  path: string;
  line: number;
  text: string;
}

export interface HealthInfo {
  ok: boolean;
  workspace: string;
  version: string;
}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: { "content-type": "application/json", ...init?.headers },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const message = (body as { error?: string }).error ?? `Request failed (${res.status})`;
    throw new Error(message);
  }
  return body as T;
}

export const api = {
  health: () => call<HealthInfo>("/api/health"),
  ls: (p = ".") =>
    call<{ root: string; entries: FileEntry[] }>(`/api/ls?p=${encodeURIComponent(p)}`),
  readFile: (p: string) =>
    call<{ path: string; content: string; size: number }>(`/api/file?p=${encodeURIComponent(p)}`),
  writeFile: (p: string, content: string) =>
    call<{ ok: boolean; path: string; bytes: number }>("/api/file", {
      method: "PUT",
      body: JSON.stringify({ p, content }),
    }),
  editFile: (p: string, oldText: string, newText: string, replaceAll = false) =>
    call<{ ok: boolean; path: string; replacements: number }>("/api/edit", {
      method: "POST",
      body: JSON.stringify({ p, oldText, newText, replaceAll }),
    }),
  exec: (command: string, timeoutMs?: number) =>
    call<ExecResult>("/api/exec", {
      method: "POST",
      body: JSON.stringify({ command, timeoutMs }),
    }),
  grep: (pattern: string, glob?: string, p?: string) =>
    call<{ matches: GrepMatch[]; truncated: boolean }>("/api/grep", {
      method: "POST",
      body: JSON.stringify({ pattern, glob, p }),
    }),
};
