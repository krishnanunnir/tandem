/**
 * Skills, as Claude Code has them: folders with a SKILL.md in ~/.claude/skills and the
 * project's .claude/skills, on top of pi's own skill locations. Pi discovers, lists and
 * expands them (`/skill:name`); this adds the folders, a `Skill` tool that loads one
 * without a read prompt for files outside the project, and the list for the UI.
 */

import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { stripFrontmatter } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { Host } from "../host.ts";

/** Claude Code's skill folders that exist (pi reports a missing folder as an error). Project ones are gated by trust in Host. */
export function claudeSkillDirs(cwd: string): string[] {
  return [path.join(os.homedir(), ".claude", "skills"), path.join(cwd, ".claude", "skills")].filter((d) => existsSync(d));
}

const skillsOf = (h: Host): any[] => (h.session as any).resourceLoader?.getSkills?.().skills ?? [];

/** The skill list for the UI (composer `/` menu, Settings). */
export function skillState(h: Host) {
  const home = os.homedir();
  return {
    skills: skillsOf(h).map((s) => ({
      name: s.name,
      description: s.description,
      path: s.filePath.startsWith(home + path.sep) ? "~" + s.filePath.slice(home.length) : s.filePath,
      scope: s.sourceInfo?.scope === "project" || s.filePath.startsWith(h.cwd + path.sep) ? "project" : "user",
      ...(s.disableModelInvocation ? { userOnly: true } : {}),
    })),
  };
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
