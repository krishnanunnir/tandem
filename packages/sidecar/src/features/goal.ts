/**
 * Goal mode: an objective plus acceptance criteria. The agent works in rounds;
 * it reports which criteria are met through the `goal_report` tool, and Harness
 * keeps it going (up to maxRounds) until every criterion is met or it stops.
 */

import { Type } from "typebox";
import { ApiError, registerMethod } from "../api.ts";
import type { Params } from "../api.ts";
import type { App } from "../app.ts";
import type { Host } from "../host.ts";

export interface GoalState {
  objective: string;
  criteria: { text: string; met: boolean; evidence?: string }[];
  status: "running" | "met" | "stopped" | "failed";
  round: number;
  maxRounds: number;
  note?: string;
  reportedThisRound: boolean;
}

const goals = new WeakMap<Host, GoalState>();
const hooked = new WeakSet<Host>();

export function goalOf(h: Host): GoalState | undefined {
  return goals.get(h);
}

function publish(h: Host) {
  const g = goals.get(h);
  h.emit({ t: "goal", goal: g ? view(g) : null });
  h.pushState();
}

function view(g: GoalState) {
  const { reportedThisRound: _r, ...rest } = g;
  return rest;
}

function goalPrompt(g: GoalState) {
  return [
    `GOAL: ${g.objective}`,
    "",
    "Acceptance criteria:",
    ...g.criteria.map((c, i) => `${i + 1}. ${c.text}`),
    "",
    "Work autonomously until every criterion is satisfied. Verify your work (run tests or commands) rather than assuming.",
    "After meaningful progress, and before you finish, call the `goal_report` tool with the status of EVERY criterion.",
  ].join("\n");
}

/** After each settled turn, decide whether to continue. */
function onSettled(h: Host) {
  const g = goals.get(h);
  if (!g || g.status !== "running") return;
  if (g.criteria.every((c) => c.met)) {
    g.status = "met";
    g.note = g.note ?? "All acceptance criteria are met.";
    return publish(h);
  }
  if (g.round >= g.maxRounds) {
    g.status = "failed";
    g.note = `Stopped after ${g.round} rounds with unmet criteria.`;
    return publish(h);
  }
  g.round++;
  const unmet = g.criteria.map((c, i) => (c.met ? null : `${i + 1}. ${c.text}`)).filter(Boolean);
  const nudge = g.reportedThisRound
    ? `Keep working toward the goal (round ${g.round}/${g.maxRounds}). Still unmet:\n${unmet.join("\n")}`
    : `Round ${g.round}/${g.maxRounds}. Assess the goal honestly: call \`goal_report\` with the status of every criterion, then keep working on anything unmet:\n${unmet.join("\n")}`;
  g.reportedThisRound = false;
  publish(h);
  setTimeout(() => h.prompt(nudge).catch(() => {}), 50);
}

export function goalTool(h: Host) {
  return {
    name: "goal_report",
    label: "Goal report",
    description: "Report progress on the active goal: which acceptance criteria are now met, with brief evidence. Call it whenever criteria change and before finishing.",
    promptSnippet: "goal_report: report acceptance-criteria status while a goal is active",
    parameters: Type.Object({
      criteria: Type.Array(Type.Object({
        index: Type.Number({ description: "1-based criterion number" }),
        met: Type.Boolean(),
        evidence: Type.Optional(Type.String({ description: "How you verified it" })),
      })),
      note: Type.Optional(Type.String({ description: "One-line summary of progress" })),
    }),
    async execute(_id: string, params: any) {
      const g = goals.get(h);
      if (!g || g.status !== "running") return { content: [{ type: "text", text: "No goal is active." }], details: {} };
      for (const c of params.criteria ?? []) {
        const target = g.criteria[Math.round(c.index) - 1];
        if (target) (target.met = !!c.met), (target.evidence = c.evidence?.slice(0, 500));
      }
      if (params.note) g.note = String(params.note).slice(0, 500);
      g.reportedThisRound = true;
      publish(h);
      const unmet = g.criteria.filter((c) => !c.met).length;
      return {
        content: [{ type: "text", text: unmet ? `${unmet} criteria still unmet. Continue working.` : "All criteria met. Summarise the result for the user and stop." }],
        details: { unmet },
      };
    },
  };
}

export function goalExtension(h: Host) {
  return {
    name: "harness-goal",
    hidden: true,
    factory: (pi: any) => {
      pi.on("before_agent_start", async (ev: any) => {
        const g = goals.get(h);
        if (!g || g.status !== "running") return undefined;
        const state = g.criteria.map((c, i) => `${i + 1}. [${c.met ? "x" : " "}] ${c.text}`).join("\n");
        return { systemPrompt: `${ev.systemPrompt}\n\n## Active goal\n${g.objective}\n\nCriteria status:\n${state}\nUse goal_report to update this list.` };
      });
    },
  };
}

function ensureHook(h: Host) {
  if (hooked.has(h)) return;
  hooked.add(h);
  h.subscribe((ev) => {
    if (ev.t === "idle") {
      if (ev.aborted) {
        const g = goals.get(h);
        if (g?.status === "running") (g.status = "stopped"), (g.note = "Interrupted."), publish(h);
      } else onSettled(h);
    }
  });
}

const host = (p: Params, app: App) => app.host(typeof p.projectId === "string" ? p.projectId : undefined);

export function registerGoal() {
  registerMethod("goal.set", async (p, app) => {
    const h = await host(p, app);
    const objective = typeof p.objective === "string" ? p.objective.trim() : "";
    const criteria = Array.isArray(p.criteria) ? p.criteria.map((c: unknown) => String(c ?? "").trim()).filter(Boolean).slice(0, 20) : [];
    if (!objective) throw new ApiError("bad_request", "objective required");
    if (!criteria.length) throw new ApiError("bad_request", "at least one acceptance criterion required");
    if (h.state().busy) throw new ApiError("busy", "wait for the current turn to finish");
    const maxRounds = Math.min(Math.max(Number(p.maxRounds) || 8, 1), 50);
    const g: GoalState = { objective, criteria: criteria.map((text: string) => ({ text, met: false })), status: "running", round: 1, maxRounds, reportedThisRound: false };
    goals.set(h, g);
    ensureHook(h);
    publish(h);
    await h.prompt(goalPrompt(g));
    return h.state();
  });
  registerMethod("goal.stop", async (p, app) => {
    const h = await host(p, app);
    const g = goals.get(h);
    if (g && g.status === "running") {
      g.status = "stopped";
      g.note = "Stopped by user.";
      publish(h);
      await h.abort();
    }
    return h.state();
  });
  registerMethod("goal.clear", async (p, app) => {
    const h = await host(p, app);
    goals.delete(h);
    publish(h);
    return h.state();
  });
}
