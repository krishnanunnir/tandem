import { basename, resolve, sep } from "node:path";

export class WorkspaceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkspaceError";
  }
}

export class Workspace {
  readonly root: string;

  constructor(root: string) {
    this.root = resolve(root);
  }

  /** Resolve a workspace-relative path, rejecting escapes and symlink breaks. */
  async resolvePath(rel: string): Promise<string> {
    if (typeof rel !== "string" || rel.length === 0 || rel.includes("\0")) {
      throw new WorkspaceError("Invalid path");
    }
    const abs = resolve(this.root, rel);
    if (abs !== this.root && !abs.startsWith(this.root + sep)) {
      throw new WorkspaceError(`Path escapes workspace: ${rel}`);
    }
    const { realpath } = await import("node:fs/promises");
    let realAbs: string;
    let realRootAbs: string;
    try {
      realAbs = await realpath(abs);
      realRootAbs = await realpath(this.root);
    } catch (err: any) {
      if (err?.code === "ENOENT") {
        return abs;
      }
      throw new WorkspaceError(`Cannot access path: ${rel}`);
    }
    if (realAbs !== realRootAbs && !realAbs.startsWith(realRootAbs + sep)) {
      throw new WorkspaceError(`Symlink escapes workspace: ${rel}`);
    }
    return abs;
  }

  display(rel: string): string {
    return rel || basename(this.root) || this.root;
  }
}

export function exec(command: string, cwd: string, timeoutMs: number) {
  return new Promise<{ code: number; stdout: string; stderr: string; timedOut: boolean }>((res) => {
    const proc = Bun.spawn(["/bin/sh", "-c", command], {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, HARNESS_WORKSPACE: cwd },
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill(9);
    }, timeoutMs);
    (async () => {
      const [stdout, stderr] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      clearTimeout(timer);
      const code = await proc.exited;
      res({ code, stdout, stderr, timedOut });
    })();
  });
}

export function grep(pattern: string, path: string, glob: string | undefined, maxMatches: number) {
  return new Promise<{ matches: { path: string; line: number; text: string }[]; truncated: boolean }>((res, rej) => {
    const args = ["-n", "--color=never", "-S"];
    if (glob) args.push("--glob", glob);
    args.push("--", pattern, path);
    const proc = Bun.spawn(["rg", ...args], {
      stdout: "pipe",
      stderr: "pipe",
    });
    (async () => {
      const [stdout, stderr] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      const code = await proc.exited;
      if (code === 2) {
        rej(new WorkspaceError(stderr.slice(0, 500) || "grep failed"));
        return;
      }
      const matches: { path: string; line: number; text: string }[] = [];
      let truncated = false;
      for (const line of stdout.split("\n")) {
        if (!line) continue;
        const m = line.match(/^(.*?):(\d+):(.*)$/s);
        if (!m) continue;
        if (matches.length >= maxMatches) {
          truncated = true;
          break;
        }
        matches.push({ path: m[1], line: Number(m[2]), text: m[3].slice(0, 400) });
      }
      res({ matches, truncated });
    })();
  });
}

