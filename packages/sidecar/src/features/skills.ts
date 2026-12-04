/**
 * Skills, as Claude Code has them: folders with a SKILL.md in ~/.claude/skills and the
 * project's .claude/skills, on top of pi's own skill locations. Pi discovers, lists and
 * expands them (`/skill:name`); this adds the folders, a `Skill` tool that loads one
 * without a read prompt for files outside the project, and the list for the UI.
 */

import fs, { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseFrontmatter, stripFrontmatter } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { ApiError, registerMethod } from "../api.ts";
import type { Params } from "../api.ts";
import type { App } from "../app.ts";
import { writeFileAtomic } from "../fsutil.ts";
import type { Host } from "../host.ts";

const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_SKILL_NAME = 64;
const MAX_SKILL_DESC = 1024;
const MAX_SKILL_RAW = 200_000;
const SKIP_DIRS = new Set([".git", "node_modules", ".DS_Store"]);

/** Claude Code's skill folders that exist (pi reports a missing folder as an error). Project ones are gated by trust in Host. */
export function claudeSkillDirs(cwd: string): string[] {
  return [path.join(os.homedir(), ".claude", "skills"), path.join(cwd, ".claude", "skills")].filter((d) => existsSync(d));
}

const skillsOf = (h: Host): any[] => (h.session as any).resourceLoader?.getSkills?.().skills ?? [];

const shortHome = (p: string) => {
  const home = os.homedir();
  return p.startsWith(home + path.sep) ? "~" + p.slice(home.length) : p;
};

/** The skill list for the UI (composer `/` menu, Settings). */
export function skillState(h: Host) {
  return {
    skills: skillsOf(h).map((s) => ({
      name: s.name,
      description: s.description,
      path: shortHome(s.filePath),
      scope: s.sourceInfo?.scope === "project" || s.filePath.startsWith(h.cwd + path.sep) ? "project" : "user",
      ...(s.disableModelInvocation ? { userOnly: true } : {}),
    })),
  };
}

function localSkillRoots(app: App, h?: Host): string[] {
  const raw = [path.join(app.agentDir, "skills"), path.join(os.homedir(), ".claude", "skills")];
  if (h) raw.push(path.join(h.cwd, ".pi", "skills"), path.join(h.cwd, ".claude", "skills"));
  const out = new Set<string>();
  for (const r of raw) {
    out.add(path.resolve(r));
    try {
      out.add(fs.realpathSync.native(r));
    } catch {
      /* folder may not exist yet */
    }
  }
  return [...out];
}

function isInsideRoot(target: string, root: string): boolean {
  const t = path.resolve(target);
  const r = path.resolve(root);
  if (t === r) return false;
  return t.startsWith(r + path.sep);
}

function findContainingRoot(filePath: string, roots: string[]): string | undefined {
  const resolved = path.resolve(filePath);
  for (const r of roots) {
    if (isInsideRoot(resolved, r)) return r;
  }
  return undefined;
}

/** Companion files inside a skill's folder (excluding SKILL.md), up to depth 3 and 40 entries. */
function listCompanionFiles(skill: any): string[] {
  if (!skill.baseDir || path.basename(skill.filePath).toLowerCase() !== "skill.md") return [];
  const out: string[] = [];
  const walk = (dir: string, relPrefix: string, depth: number) => {
    if (depth > 3 || out.length >= 40) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (out.length >= 40) break;
      if (SKIP_DIRS.has(e.name) || e.name.startsWith(".")) continue;
      const rel = relPrefix ? `${relPrefix}/${e.name}` : e.name;
      if (depth === 0 && e.name.toLowerCase() === "skill.md") continue;
      if (e.isDirectory()) {
        walk(path.join(dir, e.name), rel, depth + 1);
      } else {
        out.push(rel);
      }
    }
  };
  walk(skill.baseDir, "", 0);
  return out;
}

function yamlScalar(s: string): string {
  const clean = s.replace(/\r?\n+/g, " ").trim();
  if (!clean) return '""';
  if (/[:#[\]{}&*!|>'"%@`]|^\s|\s$/.test(clean) || /^(true|false|null|yes|no|on|off|~)$/i.test(clean)) {
    return JSON.stringify(clean);
  }
  return clean;
}

function buildSkillMarkdown(name: string, description: string, body: string, userOnly: boolean): string {
  const lines = ["---", `name: ${name}`, `description: ${yamlScalar(description)}`];
  if (userOnly) lines.push("disable-model-invocation: true");
  lines.push("---", "");
  const trimmedBody = body.replace(/\r\n/g, "\n").trim();
  return lines.join("\n") + (trimmedBody ? trimmedBody + "\n" : "");
}

function validateSkillName(name: string): string {
  const n = name.trim();
  if (!n) throw new ApiError("bad_request", "name is required");
  if (n.length > MAX_SKILL_NAME) throw new ApiError("bad_request", `name must be at most ${MAX_SKILL_NAME} characters`);
  if (!SKILL_NAME.test(n)) throw new ApiError("bad_request", "name must use lowercase letters, digits, and single hyphens (e.g. code-review)");
  return n;
}

async function reloadAll(app: App) {
  for (const h of await app.openHosts()) {
    try {
      h.refreshTrustResources();
      if (!h.isBusy) await h.session.reload?.();
      h.pushState();
    } catch {
      /* best effort */
    }
  }
}

const host = (p: Params, app: App) => app.host(typeof p.projectId === "string" ? p.projectId : undefined);

export function registerSkills() {
  registerMethod("skills.read", async (p, app) => {
    const h = await host(p, app);
    const name = String(p.name ?? "").trim();
    const s = skillsOf(h).find((k) => k.name === name);
    if (!s) throw new ApiError("not_found", `unknown skill "${name}"`);
    let raw: string;
    try {
      raw = readFileSync(s.filePath, "utf8");
    } catch (e: any) {
      throw new ApiError("error", `could not read ${s.filePath}: ${e?.message ?? e}`);
    }
    const roots = localSkillRoots(app, h);
    const root = findContainingRoot(s.filePath, roots);
    const scope = s.sourceInfo?.scope === "project" || s.filePath.startsWith(h.cwd + path.sep) ? "project" : "user";
    return {
      name: s.name,
      description: s.description,
      path: shortHome(s.filePath),
      absPath: s.filePath,
      scope,
      userOnly: !!s.disableModelInvocation,
      raw,
      body: stripFrontmatter(raw).trim(),
      files: listCompanionFiles(s),
      editable: !!root && !s.filePath.includes(`${path.sep}node_modules${path.sep}`),
    };
  });

  registerMethod("skills.create", async (p, app) => {
    const h = await host(p, app);
    const name = validateSkillName(String(p.name ?? ""));
    const description = String(p.description ?? "").trim();
    if (!description) throw new ApiError("bad_request", "description is required");
    if (description.length > MAX_SKILL_DESC) throw new ApiError("bad_request", `description must be at most ${MAX_SKILL_DESC} characters`);
    const body = String(p.body ?? "");
    if (body.length > MAX_SKILL_RAW) throw new ApiError("bad_request", "instructions are too long");
    const scope = p.scope === "project" ? "project" : "user";
    const userOnly = !!p.userOnly;

    if (skillsOf(h).some((k) => k.name === name)) {
      throw new ApiError("conflict", `a skill named "${name}" already exists`);
    }
    const root = scope === "project" ? path.join(h.cwd, ".pi", "skills") : path.join(app.agentDir, "skills");
    const file = path.join(root, name, "SKILL.md");
    if (existsSync(file)) throw new ApiError("conflict", `${shortHome(file)} already exists`);

    writeFileAtomic(file, buildSkillMarkdown(name, description, body, userOnly), 0o644);
    await reloadAll(app);
    return { state: h.state(), path: shortHome(file), name, scope, needsTrust: scope === "project" && !h.projectTrusted };
  });

  registerMethod("skills.save", async (p, app) => {
    const h = await host(p, app);
    const name = String(p.name ?? "").trim();
    const s = skillsOf(h).find((k) => k.name === name);
    if (!s) throw new ApiError("not_found", `unknown skill "${name}"`);
    const roots = localSkillRoots(app, h);
    if (!findContainingRoot(s.filePath, roots) || s.filePath.includes(`${path.sep}node_modules${path.sep}`)) {
      throw new ApiError("forbidden", "this skill is read-only");
    }
    const raw = String(p.raw ?? "");
    if (!raw.trim()) throw new ApiError("bad_request", "skill content cannot be empty");
    if (raw.length > MAX_SKILL_RAW) throw new ApiError("bad_request", "skill content is too long");
    const { frontmatter } = parseFrontmatter<{ name?: string; description?: string }>(raw);
    const desc = typeof frontmatter?.description === "string" ? frontmatter.description.trim() : "";
    if (!desc) throw new ApiError("bad_request", "frontmatter must include a non-empty description");
    if (desc.length > MAX_SKILL_DESC) throw new ApiError("bad_request", `description must be at most ${MAX_SKILL_DESC} characters`);
    if (frontmatter?.name !== undefined) validateSkillName(String(frontmatter.name));

    let target = s.filePath;
    try {
      target = fs.realpathSync(s.filePath);
    } catch {
      /* keep original path */
    }
    writeFileAtomic(target, raw.endsWith("\n") ? raw : raw + "\n", 0o644);
    await reloadAll(app);
    return { state: h.state(), name: frontmatter?.name ? String(frontmatter.name).trim() : name };
  });

  registerMethod("skills.delete", async (p, app) => {
    const h = await host(p, app);
    const name = String(p.name ?? "").trim();
    const s = skillsOf(h).find((k) => k.name === name);
    if (!s) throw new ApiError("not_found", `unknown skill "${name}"`);
    const roots = localSkillRoots(app, h);
    const root = findContainingRoot(s.filePath, roots);
    if (!root || s.filePath.includes(`${path.sep}node_modules${path.sep}`)) {
      throw new ApiError("forbidden", "this skill cannot be removed from here");
    }

    const filePath = path.resolve(s.filePath);
    const dir = path.dirname(filePath);
    if (path.basename(filePath).toLowerCase() === "skill.md" && isInsideRoot(dir, root)) {
      const st = fs.lstatSync(dir);
      if (st.isSymbolicLink()) fs.unlinkSync(dir);
      else fs.rmSync(dir, { recursive: true, force: true });
    } else if (dir === root) {
      fs.rmSync(filePath, { force: true });
    } else {
      throw new ApiError("forbidden", "cannot safely remove skill outside its root folder");
    }
    await reloadAll(app);
    return h.state();
  });

  registerMethod("skills.reload", async (p, app) => {
    const h = await host(p, app);
    h.refreshTrustResources();
    if (!h.isBusy) await h.session.reload?.();
    h.pushState();
    return h.state();
  });
}

/** The same block pi puts in the prompt for `/skill:name args`. */
export function skillBlock(s: any, args = "") {
  const body = stripFrontmatter(readFileSync(s.filePath, "utf8")).trim();
  const block = `<skill name="${s.name}" location="${s.filePath}">\nReferences are relative to ${s.baseDir}.\n\n${body}\n</skill>`;
  return args ? `${block}\n\n${args}` : block;
}

const READ_HINT = "Use the read tool to load a skill's file when the task matches its description.";

/** Points pi's skill list at the Skill tool instead of reading SKILL.md (which asks first outside the project). */
export function skillsExtension() {
  return {
    name: "skills",
    hidden: true,
    factory: (pi: any) => {
      pi.on("before_agent_start", async (ev: any) => (ev.systemPrompt?.includes(READ_HINT)
        ? { systemPrompt: ev.systemPrompt.replace(READ_HINT, "Use the Skill tool to load a skill when the task matches its description; its other files can then be read as needed.") }
        : undefined));
    },
  };
}

export function skillTool(h: Host) {
  return {
    name: "Skill",
    label: "Skill",
    description:
      "Load a skill's full instructions into the conversation. Skills are listed under <available_skills> in the system prompt; " +
      "call this when the task matches a skill's description, then follow the instructions it returns. When the user types " +
      "/<skill-name>, the skill is already loaded: do not call this for it again.",
    promptSnippet: "Skill: load a skill's instructions by name",
    parameters: Type.Object({
      skill: Type.String({ description: "The skill name, e.g. \"pdf\"" }),
      args: Type.Optional(Type.String({ description: "Optional arguments for the skill" })),
    }),
    async execute(_id: string, params: any) {
      const name = String(params.skill ?? "").replace(/^\/(skill:)?/, "").trim();
      const all = skillsOf(h);
      const s = all.find((k) => k.name === name);
      const err = (text: string) => ({ content: [{ type: "text", text }], details: {}, isError: true });
      if (!s) return err(`error: unknown skill "${name}". Available: ${all.filter((k) => !k.disableModelInvocation).map((k) => k.name).join(", ") || "none"}`);
      // Claude Code: disable-model-invocation skills run only when the user types /name.
      if (s.disableModelInvocation) return err(`error: the skill "${name}" can only be run by the user (/${name})`);
      try {
        return { content: [{ type: "text", text: skillBlock(s, String(params.args ?? "").trim()) }], details: { skill: s.name, path: s.filePath } };
      } catch (e: any) {
        return err(`error: could not read ${s.filePath}: ${e?.message ?? e}`);
      }
    },
  };
}
