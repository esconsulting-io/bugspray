import { z } from "zod";
import { registryScopeSchema, type RegistryBinding, type SuiteInventory } from "../../shared/suite-registry.js";
import { saveSuitePlanSchema, suitePlanApprovalSchema, type SuitePlanApproval, SUITE_PLAN_MAX_BYTES } from "../../shared/suite-plan-bridge.js";
import type { PlanningCandidate, PreparedPlanning } from "../../shared/suite-planning-coordinator.js";
import type { SuitePlan } from "../../shared/suite-planning.js";
import type { PrSuiteReport } from "../../shared/pr-suite-report.js";
import { suiteCiDeliveryPolicySchema } from "../../shared/suite-ci-delivery.js";
import { suiteCiRequestSchema, type SuiteCiRequest } from "../../shared/suite-ci.js";
import { createSuitePlanStore } from "./suite-plan-store.js";
import { planSuites, planningDigest, suitePlanningIdentity } from "./suite-planning.js";
import { createSuiteCiDelivery, type SuiteCiTransport } from "./suite-ci-delivery.js";
import { suiteCiRequestId, type SuiteCiCurrent } from "./suite-ci.js";
import type { SuiteRegistryStore } from "./suite-registry-store.js";
import { HttpError } from "./validation.js";

export type SuitePlanCiAdapters = {
  // Trusted provider/operator records; never model, candidate manifest or API body authority.
  readApproval(pr: number, signal: AbortSignal): Promise<unknown | null>;
  readPolicy(signal: AbortSignal, pr: number): Promise<unknown>;
  attest(request: SuiteCiRequest, signal: AbortSignal): Promise<unknown>;
  transport: SuiteCiTransport;
};
const allowedFallbackBlockers = new Set(["observation_execution_not_authorized", "planner_unavailable", "planner_budget_exhausted", "invalid_planner_output", "sampling_host_unavailable", "request_budget_exhausted", "response_budget_exhausted", "model_timeout", "model_incomplete_response", "model_or_input_failure"]);
export const CI_ADAPTER_BLOCKERS = ["ci_approval_provider_unconfigured", "ci_policy_provider_unconfigured", "ci_environment_attester_unconfigured", "ci_transport_unconfigured"];

export function createSuitePlanBridge(context: {
  scope: unknown; store: SuiteRegistryStore;
  prepare(request: PlanningCandidate): Promise<PreparedPlanning>;
  readHead(pr: number, signal: AbortSignal): Promise<string | null>;
  readInventory(binding: RegistryBinding): Promise<SuiteInventory>;
  ci?: SuitePlanCiAdapters; now?: () => number;
}) {
  const scope = registryScopeSchema.parse(context.scope), plans = createSuitePlanStore(context.store, scope);
  const now = context.now ?? Date.now;
  const blocked = (reason: string | string[]) => ({ status: "blocked" as const, blockers: typeof reason === "string" ? [reason] : reason });
  async function bounded<T>(operation: (signal: AbortSignal) => Promise<T>) {
    const controller = new AbortController(); let timer: ReturnType<typeof setTimeout> | undefined;
    try { return await Promise.race([operation(controller.signal), new Promise<never>((_, reject) => {
      timer = setTimeout(() => { controller.abort(); reject(new Error("suite_bridge_provider_deadline")); }, 15000);
    })]); } finally { if (timer) clearTimeout(timer); }
  }
  async function currentPlan(plan: SuitePlan, pr: number) {
    const head = await bounded(signal => context.readHead(pr, signal));
    if (!head) return blocked("github_current_head_unavailable");
    if (head !== plan.identity.candidate.headCommit) return { status: "superseded" as const, reason: "candidate_changed" };
    const current = await bounded(() => context.prepare({ candidate: head, pr, repository: scope.repository }));
    if (current.status !== "ready") return blocked(current.blockers);
    if (await planningDigest(await suitePlanningIdentity(current.input, current.policy)) !== await planningDigest(plan.identity)) return { status: "superseded" as const, reason: "candidate_inventory_input_policy_or_catalog_changed" };
    return { status: "current" as const };
  }
  async function active(pr: number) {
    if (!context.ci) return blocked(CI_ADAPTER_BLOCKERS);
    const rawApproval = await bounded(signal => context.ci!.readApproval(pr, signal));
    if (rawApproval === null) return blocked("ci_execution_approval_missing");
    if (new TextEncoder().encode(JSON.stringify(rawApproval)).length > 64 * 1024) return blocked("ci_execution_approval_budget_exhausted");
    const approval: SuitePlanApproval = suitePlanApprovalSchema.parse(rawApproval);
    if (approval.pullRequestNumber !== pr || await planningDigest(approval.identity.scope) !== await planningDigest(scope)) return blocked("ci_approval_scope_mismatch");
    const approvedAt = Date.parse(approval.approvedAt), expiresAt = Date.parse(approval.expiresAt), time = now();
    if (!Number.isFinite(time) || approvedAt > time + 5000 || expiresAt <= time || expiresAt <= approvedAt || expiresAt - approvedAt > 300000) return blocked("ci_execution_approval_expired_or_invalid");
    const stored = await plans.read(approval.planId, pr);
    if (!stored) return blocked("approved_plan_not_found");
    const plan = stored.plan;
    if (await planningDigest(approval.identity) !== await planningDigest(plan.identity)) return blocked("ci_approval_plan_identity_mismatch");
    const freshness = await currentPlan(plan, pr);
    if (freshness.status !== "current") return freshness;
    const planBlockers = plan.blockers.filter(b => !allowedFallbackBlockers.has(b));
    if (planBlockers.length) return blocked(planBlockers);
    const rawPolicy = await bounded(signal => context.ci!.readPolicy(signal, pr));
    if (new TextEncoder().encode(JSON.stringify(rawPolicy)).length > 64 * 1024) return blocked("ci_policy_budget_exhausted");
    const policy = suiteCiDeliveryPolicySchema.parse(rawPolicy);
    if (await planningDigest(policy) !== approval.policyDigest) return blocked("ci_execution_policy_changed");
    const requiredSuiteIds = [...new Set([...plan.policy.smokeSuiteIds, ...plan.policy.dependencySuiteIds, ...(plan.fallback ? plan.policy.fallbackSuiteIds : [])])].sort();
    if (requiredSuiteIds.some(id => !plan.selectedSuites.some(s => s.suiteId === id))) return blocked("mandatory_selection_unavailable");
    const body = { schemaVersion: 1 as const, planId: plan.id, identity: plan.identity, pullRequestNumber: pr,
      trustedAdapterRevision: policy.revision, deliveryPolicyDigest: approval.policyDigest, attempt: approval.attempt, mode: "observation" as const,
      suiteIds: plan.observationSuiteIds, selectedSuiteIds: plan.selectedSuites.map(s => s.suiteId), environment: approval.environment,
      canSkip: false as const, canAutoMerge: false as const };
    const request = suiteCiRequestSchema.parse({ ...body, requestId: await suiteCiRequestId(body) });
    const current: SuiteCiCurrent = { identity: plan.identity, pullRequestNumber: pr, planId: plan.id, requestId: request.requestId,
      environment: request.environment, trustedAdapterRevision: policy.revision, observationSuiteIds: plan.observationSuiteIds, requiredSuiteIds };
    return { status: "available" as const, current, request };
  }
  function delivery() {
    if (!context.ci) return null;
    return createSuiteCiDelivery({ scope, store: context.store, readCurrent: async pr => {
      const value = await active(pr);
      return value.status === "available" ? { status: "available", current: value.current } : value;
    }, readInventory: context.readInventory, readPolicy: (signal, request) => context.ci!.readPolicy(signal, request.pullRequestNumber), attest: context.ci.attest, transport: context.ci.transport, now });
  }
  return {
    plans,
    async save(raw: unknown) {
      if (new TextEncoder().encode(JSON.stringify(raw)).length > SUITE_PLAN_MAX_BYTES) throw new HttpError(413, "Plan submission exceeds 512 KiB.");
      const submitted = saveSuitePlanSchema.parse(raw);
      const prepared = await bounded(() => context.prepare(submitted.request));
      if (prepared.status !== "ready") return { ...prepared, planId: null };
      if (await planningDigest(prepared.input.scope) !== await planningDigest(scope)) throw new HttpError(403, "Plan scope differs from the authorized repository/product.");
      if (await planningDigest(await suitePlanningIdentity(prepared.input, prepared.policy)) !== await planningDigest(submitted.identity)) return { status: "superseded" as const, reason: "planning_inputs_changed", planId: null };
      const plan = await planSuites({ input: prepared.input, policy: prepared.policy, readInventory: context.readInventory,
        readCatalog: async () => { if (!prepared.input.catalog) throw new Error("catalog_unavailable"); return prepared.input.catalog; }, planner: submitted.planner });
      if (plan.id !== submitted.expectedPlanId) throw new HttpError(409, "Submitted plan differs from server validation; recollect current inputs.");
      return plans.saveTrusted(submitted.request.pr, plan);
    },
    async freshness(planId: string, pr: number) {
      const record = await plans.read(planId, pr);
      if (!record) return { status: "not_found" as const };
      try { return await currentPlan(record.plan, pr); } catch { return blocked("planning_current_state_unavailable"); }
    },
    async dispatch(planId: string, pr: number) {
      if (!await plans.read(planId, pr)) return { status: "not_found" as const };
      if (!context.ci) return blocked(CI_ADAPTER_BLOCKERS);
      let authorized;
      try { authorized = await active(pr); } catch (error) {
        console.warn("Suite CI authorization unavailable or invalid", error instanceof z.ZodError ? error.issues.slice(0, 30).map(i => ({ path: i.path.join("."), message: i.message })) : { kind: "provider_unavailable" });
        return blocked("ci_authorization_unavailable_or_invalid");
      }
      if (authorized.status !== "available") return authorized;
      if (authorized.current.planId !== planId) return { status: "superseded" as const, reason: "another_plan_approved" };
      return delivery()!.dispatch(JSON.stringify(authorized.request));
    },
    async reportPlans(pr: number): Promise<PrSuiteReport["plans"]> {
      const index = await plans.list(pr);
      // Read one trusted current snapshot for the bounded list; never sample a model on reads.
      const records = await Promise.all(index.items.map(item => plans.read(item.planId, pr)));
      let head: string | null = null, identity: string | null = null;
      let reasons = ["planning_current_state_unavailable"];
      try {
        head = await bounded(signal => context.readHead(pr, signal));
        if (!head) reasons = ["github_current_head_unavailable"];
        else {
          const prepared = await bounded(() => context.prepare({ candidate: head!, pr, repository: scope.repository }));
          if (prepared.status === "ready") identity = await planningDigest(await suitePlanningIdentity(prepared.input, prepared.policy));
          else reasons = prepared.blockers;
        }
      } catch { /* Exact historical plans remain readable when current providers are unavailable. */ }
      const result: PrSuiteReport["plans"] = [];
      for (const record of records) {
        if (!record) throw new Error("persisted_plan_disappeared");
        const plan = record.plan;
        if (head && plan.identity.candidate.headCommit !== head) result.push({ plan, freshness: "superseded", reasons: ["candidate_changed"] });
        else if (!identity) result.push({ plan, freshness: "unverified", reasons });
        else if (await planningDigest(plan.identity) !== identity) result.push({ plan, freshness: "superseded", reasons: ["candidate_inventory_input_policy_or_catalog_changed"] });
        else result.push({ plan, freshness: "current", reasons: [] });
      }
      return result;
    },
    async ciReport(pr: number) {
      // Missing adapters block current authorization while preserving historical ledger receipts.
      const reader = delivery() ?? createSuiteCiDelivery({ scope, store: context.store,
        readCurrent: async () => blocked(CI_ADAPTER_BLOCKERS), readInventory: context.readInventory,
        readPolicy: async () => { throw new Error("ci_policy_provider_unconfigured"); },
        attest: async () => { throw new Error("ci_environment_attester_unconfigured"); },
        transport: { dispatch: async () => { throw new Error("ci_transport_unconfigured"); }, readResult: async () => { throw new Error("ci_transport_unconfigured"); } }, now });
      return reader.report(pr);
    },
    async collect(planId: string, pr: number, requestId: string) {
      if (!await plans.read(planId, pr)) return { status: "not_found" as const };
      const row = (await context.store.all("SELECT plan_id,pull_request_number FROM suite_ci_deliveries WHERE workspace_id=? AND repository=? AND product_id=? AND request_id=?", [scope.workspaceId, scope.repository, scope.productId, requestId]))[0];
      if (!row || row.plan_id !== planId || Number(row.pull_request_number) !== pr) return { status: "not_found" as const };
      if (!context.ci) return blocked(CI_ADAPTER_BLOCKERS);
      try { return await delivery()!.collect(requestId); } catch (error) {
        if (error instanceof z.ZodError || error instanceof SyntaxError) {
          console.warn("Suite CI evidence rejected", error instanceof z.ZodError ? error.issues.slice(0, 30).map(i => ({ path: i.path.join("."), message: i.message })) : { kind: "invalid_json" });
          return { status: "rejected" as const, reason: "ci_evidence_invalid" };
        }
        console.warn("Suite CI collection unavailable", { kind: "provider_or_storage_unavailable" });
        return blocked("ci_collection_unavailable");
      }
    }
  };
}
