import { registryScopeSchema } from "../../shared/suite-registry.js";
import { suitePlanSchema, type SuitePlan } from "../../shared/suite-planning.js";
import { SUITE_PLAN_MAX_BYTES } from "../../shared/suite-plan-bridge.js";
import { planningDigest, freezePlanningSnapshot } from "./suite-planning.js";
import type { SuiteRegistryStore } from "./suite-registry-store.js";

export async function verifySuitePlan(raw: unknown) {
  if (new TextEncoder().encode(JSON.stringify(raw)).length > SUITE_PLAN_MAX_BYTES) throw new Error("suite_plan_budget_exhausted");
  const plan = suitePlanSchema.parse(raw);
  const { id, ...body } = plan;
  if (id !== await planningDigest(body)) throw new Error("suite_plan_integrity_mismatch");
  return freezePlanningSnapshot(plan);
}
export function createSuitePlanStore(store: SuiteRegistryStore, rawScope: unknown) {
  const scope = registryScopeSchema.parse(rawScope);
  const values = [scope.workspaceId, scope.repository, scope.productId];
  const where = "workspace_id=? AND repository=? AND product_id=?";
  function pr(value: number) { if (!Number.isSafeInteger(value) || value < 1 || value > 2147483647) throw new Error("invalid_pr"); return value; }
  function check(plan: SuitePlan) {
    if (plan.identity.scope.workspaceId !== scope.workspaceId || plan.identity.scope.repository !== scope.repository || plan.identity.scope.productId !== scope.productId) throw new Error("suite_plan_scope_mismatch");
  }
  async function read(planId: string, number: number) {
    suitePlanSchema.shape.id.parse(planId); pr(number);
    const row = (await store.all(`SELECT plan_json,created_at,candidate_commit FROM suite_plans WHERE ${where} AND pull_request_number=? AND plan_id=?`, [...values, number, planId]))[0];
    if (!row) return null;
    const plan = await verifySuitePlan(JSON.parse(String(row.plan_json))); check(plan);
    if (plan.id !== planId || plan.identity.candidate.headCommit !== row.candidate_commit) throw new Error("suite_plan_integrity_mismatch");
    return { plan, createdAt: String(row.created_at) };
  }
  return {
    read,
    // Only server-revalidated output enters this method. There is no overwrite/update operation.
    async saveTrusted(number: number, raw: unknown) {
      pr(number); const plan = await verifySuitePlan(raw); check(plan);
      const token = crypto.randomUUID();
      await store.batch([{ sql: `INSERT INTO suite_plans
        (workspace_id,repository,product_id,pull_request_number,plan_id,candidate_commit,plan_json,created_at,record_token)
        VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`, values: [...values, number, plan.id, plan.identity.candidate.headCommit, JSON.stringify(plan), new Date().toISOString(), token] }]);
      const saved = await read(plan.id, number);
      if (!saved || await planningDigest(saved.plan) !== await planningDigest(plan)) throw new Error("suite_plan_conflict");
      const claim = (await store.all(`SELECT record_token FROM suite_plans WHERE ${where} AND pull_request_number=? AND plan_id=?`, [...values, number, plan.id]))[0];
      return { status: claim?.record_token !== token ? "duplicate" as const : "stored" as const, planId: plan.id, createdAt: saved.createdAt };
    },
    // Saved plans for one candidate that came from the model, so replanning after an input change stays bounded.
    async modelPlanCount(number: number, candidate: string) {
      pr(number);
      const row = (await store.all(`SELECT COUNT(*) AS n FROM suite_plans WHERE ${where} AND pull_request_number=? AND candidate_commit=? AND json_extract(plan_json,'$.modelVersion') IS NOT NULL`, [...values, number, candidate]))[0];
      return Number(row?.n ?? 0);
    },
    async list(number: number) {
      pr(number);
      const rows = await store.all(`SELECT plan_id,candidate_commit,created_at FROM suite_plans WHERE ${where} AND pull_request_number=? ORDER BY created_at DESC,plan_id LIMIT 31`, [...values, number]);
      return { items: rows.slice(0, 30).map(row => ({ planId: String(row.plan_id), candidateCommit: String(row.candidate_commit), createdAt: String(row.created_at) })), hasMore: rows.length > 30 };
    }
  };
}
