/**
 * Workspace methods behind the Work Panel: git review (status, diff, stage,
 * revert, commit), worktrees, file browsing, saved plans, session resume and
 * the per-tool permission policy.
 */

import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { ApiError, registerMethod } from "../api.ts";
import type { Params } from "../api.ts";
import type { App } from "../app.ts";
import { isInside, realResolve } from "../guard.ts";
import type { Host } from "../host.ts";

const host = (p: Params, app: App): Promise<Host> => app.host(typeof p.projectId === "string" ? p.projectId : undefined);

export function run(cwd: string, cmd: string, args: string[], input?: string, timeout = 20_000): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve) => {
    const child = execFile(cmd, args, { cwd, timeout, maxBuffer: 64 << 20, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1" } }, (err: any, out, errOut) => {
      resolve({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, out: String(out), err: String(errOut) });
    });
    if (input !== undefined) child.stdin?.end(input);
  });
}

async function git(cwd: string, args: string[]) {
  const r = await run(cwd, "git", args);
  if (r.code !== 0) throw new ApiError("git", (r.err || r.out).trim() || `git ${args[0]} failed`);
  return r.out;
}

/** Resolve a user-supplied path, refusing anything outside the project. */
function inside(h: Host, rel: unknown): string {
  if (typeof rel !== "string" || !rel || rel.length > 4096) throw new ApiError("bad_request", "path required");
  const abs = realResolve(h.cwd, rel);
  if (!isInside(h.guard.root, abs)) throw new ApiError("forbidden", "path is outside the project");
  return abs;
}

export const IMAGE_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  avif: "image/avif",
};

/** An image the agent referenced or read, as a data URL. Outside the project only where the agent was allowed to read. */
export function readImage(h: Host, rel: unknown) {
  if (typeof rel !== "string" || !rel || rel.length > 4096) throw new ApiError("bad_request", "path required");
  const abs = realResolve(h.cwd, rel);
  if (!isInside(h.guard.root, abs) && !h.guard.allowsOutside(abs) && !h.readImagePaths.has(abs)) {
    throw new ApiError("forbidden", "path is outside the project");
  }
  const mime = IMAGE_MIME[path.extname(abs).slice(1).toLowerCase()];
  if (!mime) throw new ApiError("bad_request", "not an image");
  const st = fs.statSync(abs);
  if (!st.isFile() || st.size > 10 * 1024 * 1024) throw new ApiError("bad_request", "not a file, or over 10 MB");
  let data = fs.readFileSync(abs);
  // Browsers won't draw an SVG image without its namespace, which agents often leave out.
  if (mime === "image/svg+xml" && !/\sxmlns=/.test(data.toString())) data = Buffer.from(data.toString().replace(/<svg\b/, '<svg xmlns="http://www.w3.org/2000/svg"'));
  return { dataUrl: `data:${mime};base64,${data.toString("base64")}` };
}

function paths(h: Host, list: unknown): string[] {
  if (!Array.isArray(list) || !list.length || list.length > 2000) throw new ApiError("bad_request", "paths required");
  return list.map((p) => path.relative(h.guard.root, inside(h, p)) || ".");
}

/** A project-relative path for the UI: always "/"-separated, whatever the OS. */
const rel = (from: string, to: string) => path.relative(from, to).split(path.sep).join("/");

export async function gitStatus(cwd: string) {
  const isRepo = (await run(cwd, "git", ["rev-parse", "--is-inside-work-tree"])).out.trim() === "true";
  if (!isRepo) return { repo: false, branch: "", ahead: 0, behind: 0, files: [], more: 0 };
  const out = await git(cwd, ["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all"]);
  let branch = "";
  let ahead = 0;
  let behind = 0;
  const files: { path: string; index: string; worktree: string; added?: number; removed?: number; orig?: string }[] = [];
  const parts = out.split("\0");
  // porcelain v2 writes "." for an unchanged side; callers use v1's " ".
  const xy = (c: string) => (c === "." ? " " : c);
  for (let i = 0; i < parts.length; i++) {
    const line = parts[i];
    if (!line) continue;
    if (line.startsWith("# branch.head ")) branch = line.slice(14);
    else if (line.startsWith("# branch.ab ")) {
      const m = /\+(\d+) -(\d+)/.exec(line);
      if (m) (ahead = +m[1]), (behind = +m[2]);
    } else if (line[0] === "1") {
      const f = line.split(" ");
      files.push({ path: f.slice(8).join(" "), index: xy(f[1][0]), worktree: xy(f[1][1]) });
    } else if (line[0] === "2") {
      const f = line.split(" ");
      files.push({ path: f.slice(9).join(" "), index: xy(f[1][0]), worktree: xy(f[1][1]), orig: parts[++i] });
    } else if (line[0] === "u") {
      const f = line.split(" ");
      files.push({ path: f.slice(10).join(" "), index: "U", worktree: "U" });
    } else if (line[0] === "?") files.push({ path: line.slice(2), index: "?", worktree: "?" });
  }
  // Line counts for the change list (cheap: two numstat calls).
  const counts = new Map<string, [number, number]>();
  for (const args of [["diff", "--numstat", "-z"], ["diff", "--cached", "--numstat", "-z"]]) {
    const r = await run(cwd, "git", args);
    for (const rec of r.out.split("\0")) {
      const m = /^(\d+|-)\t(\d+|-)\t(.*)$/.exec(rec);
      if (!m) continue;
      const prev = counts.get(m[3]) ?? [0, 0];
      counts.set(m[3], [prev[0] + (m[1] === "-" ? 0 : +m[1]), prev[1] + (m[2] === "-" ? 0 : +m[2])]);
    }
  }
  // Untracked files have no numstat; count their lines asynchronously, and only for the first few,
  // so a big un-ignored folder never blocks the sidecar's one thread.
  let toCount = UNTRACKED_COUNTED;
  await Promise.all(files.map(async (f) => {
    const c = counts.get(f.path);
    if (c) (f.added = c[0]), (f.removed = c[1]);
    else if (f.index === "?" && toCount-- > 0) {
      try {
        const file = path.join(cwd, f.path);
        if ((await fs.promises.stat(file)).size < 2_000_000) f.added = (await fs.promises.readFile(file, "utf8")).split("\n").length;
      } catch {
        /* ignore */
      }
    }
  }));
  // The panel renders every row; past the cap it shows "+N more" and stages everything with ".".
  return { repo: true, branch, ahead, behind, files: files.slice(0, STATUS_FILES_MAX), more: Math.max(0, files.length - STATUS_FILES_MAX) };
}

const STATUS_FILES_MAX = 1000;
const UNTRACKED_COUNTED = 200;

export const SKIP_DIRS = new Set([".git", "node_modules", ".venv", "__pycache__", ".next", "dist", "build", "target", ".cache"]);

export interface BranchInfo {
  name: string;
  current: boolean;
  remote?: boolean;
  upstream?: string;
  updated?: number;
  subject?: string;
}

export interface PrInfo {
  number: number;
  title: string;
  branch: string;
  base: string;
  author?: string;
  isDraft?: boolean;
  url?: string;
}

export async function gitBranches(cwd: string): Promise<{ repo: boolean; current: string; dirty: boolean; branches: BranchInfo[] }> {
  const [isRepo, refs, dirtyOut] = await Promise.all([
    run(cwd, "git", ["rev-parse", "--is-inside-work-tree"]),
    run(cwd, "git", [
      "for-each-ref",
      "--sort=-committerdate",
      "--format=%(refname:short)\t%(HEAD)\t%(refname)\t%(upstream:short)\t%(committerdate:unix)\t%(contents:subject)",
      "refs/heads",
      "refs/remotes",
    ]),
    run(cwd, "git", ["status", "--porcelain", "--untracked-files=no"]),
  ]);
  if (isRepo.out.trim() !== "true") return { repo: false, current: "", dirty: false, branches: [] };
  const local: BranchInfo[] = [];
  const localNames = new Set<string>();
  const remotes: BranchInfo[] = [];
  let current = "";
  for (const line of refs.out.split("\n")) {
    if (!line) continue;
    const [name, head, fullRef, upstream, ts, ...subj] = line.split("\t");
    if (!name || !fullRef) continue;
    const isRemote = fullRef.startsWith("refs/remotes/");
    if (isRemote && (name.endsWith("/HEAD") || !name.includes("/"))) continue;
    const isCurrent = head === "*";
    if (isCurrent) current = name;
    const info: BranchInfo = {
      name,
      current: isCurrent,
      ...(isRemote ? { remote: true } : {}),
      ...(upstream ? { upstream } : {}),
      ...(ts && Number(ts) > 0 ? { updated: Number(ts) * 1000 } : {}),
      ...(subj.length ? { subject: subj.join("\t").slice(0, 120) } : {}),
    };
    if (isRemote) remotes.push(info);
    else {
      localNames.add(name);
      local.push(info);
    }
  }
  if (!current) current = (await run(cwd, "git", ["rev-parse", "--short", "HEAD"])).out.trim();
  const dedupedRemotes = remotes.filter((r) => {
    const slash = r.name.indexOf("/");
    const short = slash > 0 ? r.name.slice(slash + 1) : r.name;
    return !localNames.has(short);
  });
  return { repo: true, current, dirty: dirtyOut.out.trim().length > 0, branches: [...local, ...dedupedRemotes] };
}

export async function gitPrs(cwd: string): Promise<{ prs: PrInfo[]; unavailable?: string }> {
  const remotes = await run(cwd, "git", ["remote"]);
  if (remotes.code !== 0 || !remotes.out.trim()) return { prs: [], unavailable: "no_remote" };
  const r = await run(
    cwd,
    "gh",
    ["pr", "list", "--state", "open", "--limit", "30", "--json", "number,title,headRefName,baseRefName,author,isDraft,url"],
    undefined,
    6_000,
  );
  if (r.code !== 0) {
    const msg = (r.err || r.out).trim();
    return { prs: [], unavailable: /not found|ENOENT/i.test(msg) ? "gh_missing" : msg.slice(0, 160) || "gh_failed" };
  }
  try {
    const raw = JSON.parse(r.out);
    if (!Array.isArray(raw)) return { prs: [] };
    const prs: PrInfo[] = raw
      .filter((p) => p && typeof p.number === "number" && typeof p.headRefName === "string")
      .map((p) => ({
        number: p.number,
        title: String(p.title ?? "").slice(0, 140),
        branch: String(p.headRefName),
        base: String(p.baseRefName ?? ""),
        author: typeof p.author?.login === "string" ? p.author.login : "",
        isDraft: !!p.isDraft,
        url: typeof p.url === "string" ? p.url : "",
      }));
    return { prs };
  } catch {
    return { prs: [], unavailable: "parse_error" };
  }
}

async function assertValidBranch(cwd: string, name: string) {
  if (!name || name.length > 200 || name.startsWith("-") || /[\s~^:?*[\\\x00-\x1f]/.test(name) || name.includes("..")) {
    throw new ApiError("bad_request", "invalid branch name");
  }
  const check = await run(cwd, "git", ["check-ref-format", "--branch", name]);
  if (check.code !== 0) throw new ApiError("bad_request", `invalid branch name: ${name}`);
}

export function registerWorkspace() {
  registerMethod("git.status", async (p, app) => gitStatus((await host(p, app)).cwd));
  registerMethod("git.branches", async (p, app) => gitBranches((await host(p, app)).cwd));
  registerMethod("git.prs", async (p, app) => gitPrs((await host(p, app)).cwd));
  registerMethod("git.checkout", async (p, app) => {
    const h = await host(p, app);
    if (p.pr !== undefined && p.pr !== null) {
      const pr = Number(p.pr);
      if (!Number.isInteger(pr) || pr <= 0) throw new ApiError("bad_request", "invalid PR number");
      const r = await run(h.cwd, "gh", ["pr", "checkout", String(pr)], undefined, 25_000);
      if (r.code !== 0) {
        const msg = (r.err || r.out).trim();
        if (/not found|ENOENT/i.test(msg)) {
          // Fallback without gh CLI: fetch the PR ref directly from origin.
          await git(h.cwd, ["fetch", "origin", `pull/${pr}/head:pr-${pr}`]);
          await git(h.cwd, ["checkout", `pr-${pr}`]);
        } else {
          throw new ApiError("git", msg || `gh pr checkout #${pr} failed`);
        }
      }
    } else {
      const branch = typeof p.branch === "string" ? p.branch.trim() : "";
      if (p.remote) {
        if (!branch || branch.startsWith("-") || !branch.includes("/") || /[\s~^:?*[\\\x00-\x1f]/.test(branch) || branch.includes("..")) {
          throw new ApiError("bad_request", "invalid remote branch");
        }
        const short = branch.slice(branch.indexOf("/") + 1);
        await assertValidBranch(h.cwd, short);
        const hasLocal = (await run(h.cwd, "git", ["show-ref", "--verify", "--quiet", `refs/heads/${short}`])).code === 0;
        await git(h.cwd, hasLocal ? ["checkout", short] : ["checkout", "--track", branch]);
      } else {
        await assertValidBranch(h.cwd, branch);
        await git(h.cwd, p.create ? ["checkout", "-b", branch] : ["checkout", branch]);
      }
    }
    await h.refreshBranch(true);
    const state = h.state();
    return { branch: state.branch, state };
  });
  registerMethod("git.diff", async (p, app) => {
    const h = await host(p, app);
    const file = path.relative(h.guard.root, inside(h, p.path));
    const tracked = (await run(h.cwd, "git", ["ls-files", "--error-unmatch", "--", file])).code === 0;
    let patch: string;
    if (!tracked) patch = (await run(h.cwd, "git", ["diff", "--no-index", "--", "/dev/null", file])).out;
    else patch = await git(h.cwd, ["diff", ...(p.staged ? ["--cached"] : []), "--", file]);
    return { patch: patch.length > 2_000_000 ? patch.slice(0, 2_000_000) + "\n… [diff truncated]" : patch, tracked };
  });
  registerMethod("git.stage", async (p, app) => {
    const h = await host(p, app);
    await git(h.cwd, ["add", "--", ...paths(h, p.paths)]);
    return gitStatus(h.cwd);
  });
  registerMethod("git.unstage", async (p, app) => {
    const h = await host(p, app);
    await git(h.cwd, ["restore", "--staged", "--", ...paths(h, p.paths)]);
    return gitStatus(h.cwd);
  });
  registerMethod("git.revert", async (p, app) => {
    const h = await host(p, app);
    const list = paths(h, p.paths);
    // Ask git directly: the status list is capped, so it may not hold every path.
    const others = new Set((await git(h.cwd, ["ls-files", "--others", "--exclude-standard", "-z", "--", ...list])).split("\0"));
    const untracked = list.filter((f) => others.has(f.split(path.sep).join("/")));
    const tracked = list.filter((f) => !untracked.includes(f));
    if (tracked.length) await git(h.cwd, ["restore", "--source=HEAD", "--staged", "--worktree", "--", ...tracked]);
    for (const f of untracked) fs.rmSync(inside(h, f), { force: true });
    return gitStatus(h.cwd);
  });
  registerMethod("git.commit", async (p, app) => {
    const h = await host(p, app);
    const message = typeof p.message === "string" ? p.message.trim() : "";
    if (!message) throw new ApiError("bad_request", "commit message required");
    const r = await run(h.cwd, "git", ["commit", "-F", "-"], message);
    if (r.code !== 0) throw new ApiError("git", (r.err || r.out).trim());
    return gitStatus(h.cwd);
  });
  registerMethod("git.worktrees", async (p, app) => {
    const h = await host(p, app);
    const out = (await run(h.cwd, "git", ["worktree", "list", "--porcelain"])).out;
    return out.split("\n\n").filter(Boolean).map((block) => {
      const wt = /^worktree (.*)$/m.exec(block)?.[1] ?? "";
      const br = /^branch refs\/heads\/(.*)$/m.exec(block)?.[1] ?? (/^detached$/m.test(block) ? "(detached)" : "");
      return { path: wt, branch: br, current: path.resolve(wt) === path.resolve(h.cwd) };
    });
  });
  registerMethod("git.worktree.create", async (p, app) => {
    const h = await host(p, app);
    const name = typeof p.name === "string" ? p.name.trim() : "";
    if (!/^[\w.-]{1,60}$/.test(name)) throw new ApiError("bad_request", "name: letters, digits, . _ - only");
    const top = (await git(h.cwd, ["rev-parse", "--show-toplevel"])).trim();
    const dir = path.join(path.dirname(top), `${path.basename(top)}-${name}`);
    if (fs.existsSync(dir)) throw new ApiError("exists", `${dir} already exists`);
    await git(top, ["worktree", "add", "-b", `harness/${name}`, dir]);
    return app.openProject(dir);
  });

  registerMethod("files.list", async (p, app) => {
    const h = await host(p, app);
    const dir = p.dir ? inside(h, p.dir) : h.guard.root;
    let rawEntries: fs.Dirent[];
    try {
      rawEntries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (e: any) {
      throw new ApiError(e?.code === "ENOENT" ? "not_found" : "bad_request", e?.code === "ENOENT" ? "folder not found" : String(e?.message ?? e));
    }
    const entries = rawEntries
      .filter((e) => !(e.isDirectory() && SKIP_DIRS.has(e.name)))
      .map((e) => {
        const full = path.join(dir, e.name);
        // Dirent.isDirectory() is false for a symlink; follow it (a broken link stays a file).
        let isDir = e.isDirectory();
        if (e.isSymbolicLink()) try { isDir = fs.statSync(full).isDirectory(); } catch { /* broken or looping link: a file */ }
        return { name: e.name, path: rel(h.guard.root, full), dir: isDir };
      })
      .sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));
    return entries.slice(0, 2000);
  });
  registerMethod("files.read", async (p, app) => {
    const h = await host(p, app);
    if (p.image) return readImage(h, p.path);
    const file = inside(h, p.path);
    let st: fs.Stats;
    try {
      st = fs.statSync(file);
    } catch (e: any) {
      throw new ApiError(e?.code === "ENOENT" ? "not_found" : "bad_request", e?.code === "ENOENT" ? "file not found" : String(e?.message ?? e));
    }
    if (!st.isFile()) throw new ApiError("bad_request", "not a file");
    const max = 512 * 1024;
    const fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(Math.min(st.size, max));
    try {
      fs.readSync(fd, buf, 0, buf.length, 0);
    } finally {
      fs.closeSync(fd);
    }
    const binary = buf.subarray(0, 8000).includes(0);
    return { text: binary ? "" : buf.toString("utf8"), truncated: st.size > max, binary, size: st.size };
  });

  registerMethod("plan.save", async (p, app) => {
    const h = await host(p, app);
    const markdown = typeof p.markdown === "string" && p.markdown.trim() ? p.markdown : h.lastAssistantText();
    if (!markdown.trim()) throw new ApiError("bad_request", "nothing to save");
    const title = (typeof p.title === "string" && p.title.trim()) || /^#+\s*(.+)$/m.exec(markdown)?.[1] || "plan";
    const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 50) || "plan";
    const dir = path.join(h.cwd, ".pi", "plan");
    fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:T]/g, "-").slice(0, 16);
    const file = path.join(dir, `${stamp}-${slug}.md`);
    fs.writeFileSync(file, markdown.endsWith("\n") ? markdown : markdown + "\n");
    return { path: rel(h.cwd, file) };
  });
  registerMethod("plan.list", async (p, app) => {
    const h = await host(p, app);
    const dir = path.join(h.cwd, ".pi", "plan");
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir)
      .filter((f) => f.endsWith(".md"))
      .map((f) => {
        const full = path.join(dir, f);
        const text = fs.readFileSync(full, "utf8");
        return { path: rel(h.cwd, full), title: /^#+\s*(.+)$/m.exec(text)?.[1] ?? f.replace(/\.md$/, ""), modified: fs.statSync(full).mtimeMs, markdown: text };
      })
      .sort((a, b) => b.modified - a.modified);
  });

  registerMethod("session.resume", async (p, app) => ({ status: await (await host(p, app)).resume() }));

  registerMethod("policy.get", (_p, app) => ({ tools: app.policy.tools }));
  registerMethod("policy.set", (p, app) => {
    const tool = typeof p.tool === "string" ? p.tool.trim() : "";
    // A tool name, or Agent(<type>) to turn off one agent type, as in Claude Code.
    if (!/^[\w.:-]{1,100}(\([\w.:-]{1,256}\))?$/.test(tool)) throw new ApiError("bad_request", "invalid tool name");
    if (![null, undefined, "allow", "ask", "deny"].includes(p.action)) throw new ApiError("bad_request", "action must be allow, ask, deny or null");
    app.policy.set(tool, p.action ?? null);
    return { tools: app.policy.tools };
  });
}
