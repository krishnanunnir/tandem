/**
 * Feature wiring: registers API methods and contributes pi extensions to every project Host.
 */

import type { App } from "../app.ts";
import { CHILD_TOOLS, childState, childTools, registerChildren } from "./children.ts";
import { mcpExtensions, registerMcp } from "./mcp.ts";
import { registerProviders } from "./providers.ts";
import { claudeSkillDirs, skillsExtension, skillState, skillTool } from "./skills.ts";
import { agentTool, registerSubagents } from "./subagents.ts";
import { registerWorkspace } from "./workspace.ts";

let registered = false;

export function installFeatures(app: App) {
  if (!registered) {
    registered = true;
    registerWorkspace();
    registerProviders();
    registerMcp();
    registerSubagents();
    registerChildren();
  }
  app.features = {
    extensionFactories: () => [...mcpExtensions(), skillsExtension()],
    customTools: (h) => [agentTool(h), skillTool(h), ...childTools(app, h)],
    resources: (h) => ({ skills: claudeSkillDirs(h.cwd), defaultTools: ["Agent", "Skill", ...CHILD_TOOLS] }),
    state: (h) => ({ ...childState(h), ...skillState(h) }),
  };
}
