/**
 * Feature wiring: registers API methods and contributes pi extensions, tools,
 * resources and state to every project Host.
 */

import type { App } from "../app.ts";
import type { Host } from "../host.ts";
import { goalExtension, goalOf, goalTool, registerGoal } from "./goal.ts";
import { registerLan } from "./lan.ts";
import { mcpExtensions, registerMcp } from "./mcp.ts";
import { registerMcpControl } from "./mcp-control.ts";
import { pluginResources, registerPlugins, syncServices } from "./plugins.ts";
import { registerProviders } from "./providers.ts";
import { registerServices, servicesFor } from "./services.ts";
import { registerSubagents, subagentTool } from "./subagents.ts";
import { registerWorkspace } from "./workspace.ts";

let registered = false;

export function installFeatures(app: App) {
  if (!registered) {
    registered = true;
    registerWorkspace();
    registerGoal();
    registerSubagents();
    registerProviders();
    registerMcp();
    registerPlugins();
    registerLan();
    registerMcpControl();
    registerServices();
  }
  // Resident plugin services start with the app and stop with it.
  setImmediate(() => syncServices(app));
  app.onDispose(() => servicesFor(app).stopAll());
  app.features = {
    extensionFactories: (h: Host) => [goalExtension(h), ...mcpExtensions()],
    customTools: (h: Host) => [subagentTool(h), goalTool(h)],
    resources: () => ({ ...pluginResources(app), defaultTools: ["subagent", "goal_report"] }),
    state: (h: Host) => {
      const g = goalOf(h);
      return g ? { goal: { objective: g.objective, criteria: g.criteria, status: g.status, round: g.round, maxRounds: g.maxRounds, note: g.note } } : {};
    },
  };
}
