import { Agent } from "@mariozechner/pi-agent-core";
import { getModel } from "@mariozechner/pi-ai";
import {
  createStreamFn,
  defaultConvertToLlm,
  getAppStorage,
  type AppStorage,
} from "@mariozechner/pi-web-ui";
import { bashTool, editTool, grepTool, lsTool, readTool, writeTool } from "./tools";

export const SYSTEM_PROMPT = `You are Harness, a precise software engineering agent working inside a local workspace.

You have tools to read, write, and edit files, list directories, search with grep, and run shell commands in the workspace root. Use them to accomplish the user's task end-to-end:

- Explore with ls, grep, and read before making changes.
- Make the smallest correct change. Stay in scope.
- Prefer edit over write for targeted changes.
- Verify your work by running tests, builds, or narrow commands with bash.
- Never fabricate file contents; always read first.
- Report concise results with precise file references (path:line).`;

export function defaultModel() {
  return getModel("anthropic", "claude-sonnet-4-5-20250929");
}

export interface HarnessAgentDeps {
  storage: AppStorage;
}

export async function getProxyUrl(): Promise<string | undefined> {
  const storage = getAppStorage();
  if (!storage) return undefined;
  const enabled = await storage.settings.get<boolean>("proxy.enabled");
  if (!enabled) return undefined;
  return (await storage.settings.get<string>("proxy.url")) ?? undefined;
}

export function createHarnessAgent(deps: HarnessAgentDeps): Agent {
  const { storage } = deps;
  return new Agent({
    sessionId: crypto.randomUUID(),
    initialState: {
      systemPrompt: SYSTEM_PROMPT,
      model: defaultModel(),
      thinkingLevel: "off",
      messages: [],
      tools: [readTool, writeTool, editTool, bashTool, lsTool, grepTool],
    },
    convertToLlm: defaultConvertToLlm,
    streamFn: createStreamFn(getProxyUrl),
    getApiKey: async (provider: string) => (await storage.providerKeys.get(provider)) ?? undefined,
  });
}
