/**
 * Feature wiring: registers API methods and contributes pi extensions to every project Host.
 */

import type { App } from "../app.ts";
import { CHILD_TOOLS, childState, childTools, registerChildren } from "./children.ts";
import { ASK_USER_TOOL_NAME, askUserTool, extensionState, registerExtensions } from "./extensions.ts";
import { HTML_RENDER_TOOL_NAME, htmlRenderTool, registerHtmlRender } from "./html_render.ts";
import { mcpExtensions, registerMcp } from "./mcp.ts";
import { registerProviders } from "./providers.ts";
import { claudeSkillDirs, registerSkills, skillsExtension, skillState, skillTool } from "./skills.ts";
import { agentTool, registerSubagents } from "./subagents.ts";
import { registerWorkspace } from "./workspace.ts";

let registered = false;

export function installFeatures(app: App) {
  if (!registered) {
    registered = true;
    registerWorkspace();
    registerProviders();
    registerMcp();
    registerSkills();
    registerExtensions();
    registerSubagents();
    registerChildren();
    registerHtmlRender();
  }
  app.features = {
    extensionFactories: () => [...mcpExtensions(), skillsExtension()],
    customTools: (h) => [agentTool(h), skillTool(h), htmlRenderTool(h), askUserTool(h), ...childTools(app, h)],
    resources: (h) => ({ skills: claudeSkillDirs(h.cwd), defaultTools: ["Agent", "Skill", HTML_RENDER_TOOL_NAME, ASK_USER_TOOL_NAME, ...CHILD_TOOLS] }),
    state: (h) => ({ ...childState(h), ...skillState(h), ...extensionState(h) }),
  };
}
