import type { SaveSuitePlan } from "../../shared/suite-plan-bridge.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { planningCandidateSchema, preparedPlanningSchema } from "../../shared/suite-planning-coordinator.js";
import { planSuitesWithModel, type SuiteSampler } from "./suite-planning-model.js";
import { planningDigest, suitePlanningIdentity } from "./suite-planning.js";
import type { PlanningCandidate } from "../../shared/suite-planning-coordinator.js";

// This seam is a trusted authorized API reader, never caller-supplied policy/evidence JSON.
export async function runPreparedSuitePlanner(prepare: () => Promise<unknown>, sampler?: SuiteSampler, persistence?: { request: PlanningCandidate; save: (submission: SaveSuitePlan) => Promise<unknown> }) {
  const read = async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let value: unknown;
    try {
      value = await Promise.race([prepare(), new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("prepared_input_timeout")), 20_000);
      })]);
    } finally { if (timer) clearTimeout(timer); }
    if (new TextEncoder().encode(JSON.stringify(value)).length > 512 * 1024) throw new Error("prepared_input_budget_exhausted");
    return preparedPlanningSchema.parse(value);
  };
  const first = await read();
  if (first.status === "blocked") return first;
  const { input, policy, inventory } = first;
  return planSuitesWithModel({ input, policy, sampler,
    onPlan: persistence ? (plan, planner) => persistence.save({ request: persistence.request, identity: plan.identity, expectedPlanId: plan.id, planner }) : undefined,
    readInventory: async binding => {
      if (await planningDigest(binding) !== await planningDigest(input.inventory)) throw new Error("stale_inventory_binding");
      return inventory;
    },
    readCatalog: async () => {
      if (!input.catalog) throw new Error("catalog_unavailable");
      return input.catalog;
    },
    readCurrentIdentity: async () => {
      const current = await read();
      if (current.status !== "ready") throw new Error("current_inputs_unavailable");
      return suitePlanningIdentity(current.input, current.policy);
    }
  });
}
export function registerSuitePlanningTool(server: McpServer, api: (path: string, init?: RequestInit) => Promise<unknown>) {
  for (const persist of [false, true]) server.registerTool(persist ? "plan_and_save_pr_suites" : "plan_pr_suites", {
    title: persist ? "Plan and store PR suites in observation mode" : "Propose PR suites in observation mode",
    description: `${persist ? "Persist a server-revalidated immutable plan; this grants no execution authorization. " : ""}Read the selected repository's exact candidate inventory, bounded GitHub evidence, saved catalog expectations and deployment-owned policy. Use this connected host's authorized sampling if available. Produces a blocked observation-only proposal or explicit configuration blockers; never executes suites, skips tests, changes expectations or authorizes merging. No policy or commands accepted from callers.`,
    inputSchema: planningCandidateSchema,
    annotations: { readOnlyHint: !persist, destructiveHint: false, idempotentHint: false, openWorldHint: true }
  }, async (request: PlanningCandidate) => {
    try {
      const path = `/suite-planning/${request.candidate}?pr=${request.pr}&repository=${encodeURIComponent(request.repository)}`;
      const result = await runPreparedSuitePlanner(() => api(path), server.server.getClientCapabilities()?.sampling ? server.server : undefined, persist ? { request, save: submission => api("/suite-plans", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(submission) }) } : undefined);
      return { structuredContent: result, content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    } catch { return { isError: true, structuredContent: { status: "blocked", blockers: ["planning_inputs_unavailable_or_budget_exhausted"], plan: null }, content: [{ type: "text" as const, text: "Planning inputs are unavailable or exceed their bounds. No execution or skip is authorized." }] }; }
  });
}
