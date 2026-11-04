import type { PrSuiteReport } from "../../shared/pr-suite-report.js";
import type { PrRun } from "../../shared/types.js";
import type { SuiteCiReport } from "../../shared/suite-ci-delivery.js";
import { suitePlanSchema } from "../../shared/suite-planning.js";
import type { RegistryScope } from "../../shared/suite-registry.js";
import type { SuiteRegistryStore } from "./suite-registry-store.js";
import { createSuiteRegistry } from "./suite-registry.js";
import { createSuiteCiDelivery } from "./suite-ci-delivery.js";
import { planningDigest, suitePlanningIdentity } from "./suite-planning.js";
import { suiteCiValueDigest } from "./suite-ci.js";
import type { createCandidateInventoryImports } from "./suite-inventory-import.js";
import { HttpError } from "./validation.js";
import type express from "express";

const bridgeMissing = "persisted_plan_current_ci_bridge_unavailable";
/** Trusted in-process seam for the separately owned planner/CI bridge. Never supplied by HTTP. */
export type PrSuiteReportSource = {
  readPlans(scope: RegistryScope, pr: number): Promise<PrSuiteReport["plans"]>;
  readCi(scope: RegistryScope, pr: number): Promise<SuiteCiReport>;
};
export function createPrSuiteReports(context: {
  store: SuiteRegistryStore; imports: ReturnType<typeof createCandidateInventoryImports>;
  source?: PrSuiteReportSource;
}) {
  return async (run: Pick<PrRun, "repository" | "pullRequestNumber" | "headSha">): Promise<PrSuiteReport> => {
    const report: PrSuiteReport = { repository: run.repository, pullRequestNumber: run.pullRequestNumber, candidate: run.headSha,
      mode: "observation", blockers: [], plans: [], ci: { attempts: [], hasMore: false, canSkip: false, canAutoMerge: false }, canSkip: false, canAutoMerge: false };
    const view = await context.imports.read(run.headSha, run.pullRequestNumber, run.repository);
    // Scope is authorized by the configured repository/product reader, never by a query parameter.
    if (!view.scope || view.scope.repository !== run.repository.toLowerCase() || view.status === "scope_mismatch") {
      report.blockers.push(`inventory_${view.status}`); return report;
    }
    const scope = view.scope;
    if (!context.source) report.blockers.push(bridgeMissing);
    const fallback = createSuiteCiDelivery({ scope, store: context.store,
      readInventory: createSuiteRegistry(context.store, { scope, canImport: false }).read,
      readCurrent: async () => ({ status: "blocked", blockers: [bridgeMissing] }),
      readPolicy: async () => { throw new Error(bridgeMissing); }, attest: async () => { throw new Error(bridgeMissing); },
      transport: { dispatch: async () => { throw new Error(bridgeMissing); }, readResult: async () => { throw new Error(bridgeMissing); } }
    });
    try {
      const plans = context.source ? await context.source.readPlans(scope, run.pullRequestNumber) : [];
      if (plans.length > 30) throw new Error("plan_report_budget_exhausted");
      for (const entry of plans) {
        const plan = suitePlanSchema.parse(entry.plan);
        const { id, ...body } = plan;
        if (await planningDigest(body) !== id || await planningDigest(await suitePlanningIdentity(plan.input, plan.policy)) !== await planningDigest(plan.identity)) throw new Error("plan_integrity_mismatch");
        if (await suiteCiValueDigest(plan.identity.scope) !== await suiteCiValueDigest(scope)) throw new Error("plan_scope_mismatch");
        // An old page must keep its candidate. A plan for another head cannot be labelled current here.
        report.plans.push({ ...entry, plan, freshness: plan.identity.candidate.headCommit !== run.headSha ? "superseded" : entry.freshness });
      }
    } catch { console.warn("PR suite report: persisted plans unavailable or invalid"); report.plans = []; report.blockers.push("persisted_plans_unavailable_or_invalid"); }
    if (!report.plans.length) report.blockers.push("exact_persisted_plan_unavailable");
    // Reporting never dispatches, polls remote artifacts, or manufactures an available current plan.
    try { report.ci = structuredClone(await (context.source ? context.source.readCi(scope, run.pullRequestNumber) : fallback.report(run.pullRequestNumber))); }
    catch { console.warn("PR suite report: CI projection unavailable or corrupt"); report.blockers.push("ci_report_unavailable_or_corrupt"); }
    if (report.ci.attempts.length > 30) {
      report.ci = { attempts: [], hasMore: true, canSkip: false, canAutoMerge: false }; report.blockers.push("ci_report_budget_exhausted");
    }
    // Guard the page candidate even if the current coordinator is reporting a different head.
    for (const attempt of report.ci.attempts) {
      if (attempt.request.identity.scope.repository !== scope.repository ||
          await suiteCiValueDigest(attempt.request.identity.scope) !== await suiteCiValueDigest(scope) || attempt.request.pullRequestNumber !== run.pullRequestNumber) {
        report.ci = { attempts: [], hasMore: false, canSkip: false, canAutoMerge: false };
        report.blockers.push("ci_report_scope_mismatch"); break;
      }
      if (attempt.request.identity.candidate.headCommit !== run.headSha) {
        attempt.status = "superseded"; attempt.suites = attempt.suites.map(s => ({ ...s, status: "superseded" }));
      }
      const exactPlan = report.plans.find(p => p.plan.id === attempt.request.planId);
      if (!exactPlan || await suiteCiValueDigest(exactPlan.plan.identity) !== await suiteCiValueDigest(attempt.request.identity)) {
        if (attempt.status !== "superseded") { attempt.status = "blocked"; attempt.suites = attempt.suites.map(s => ({ ...s, status: "blocked" })); }
        attempt.blockers = [...attempt.blockers, "exact_persisted_plan_unavailable_or_mismatched"];
      } else if (await suiteCiValueDigest(attempt.request.suiteIds) !== await suiteCiValueDigest(exactPlan.plan.observationSuiteIds) ||
          await suiteCiValueDigest(attempt.request.selectedSuiteIds) !== await suiteCiValueDigest(exactPlan.plan.selectedSuites.map(s => s.suiteId))) {
        attempt.status = "blocked"; attempt.suites = attempt.suites.map(s => ({ ...s, status: "blocked" }));
        attempt.blockers = [...attempt.blockers, "plan_request_suite_mismatch"];
      } else if (exactPlan.freshness !== "current") {
        const status = exactPlan.freshness === "superseded" ? "superseded" : "blocked";
        attempt.status = status; attempt.suites = attempt.suites.map(s => ({ ...s, status }));
        attempt.blockers = [...attempt.blockers, `plan_${exactPlan.freshness}`];
      }
      let missingPassReceipt = false;
      for (const suite of attempt.suites) {
        const evidence = attempt.receipt?.suites.find(s => s.suiteId === suite.suiteId);
        if (suite.status === "passed" && (!attempt.evidenceDigest || !evidence || evidence.reportedStatus !== "passed" || evidence.tests < 1 || evidence.skipped !== 0)) {
          suite.status = "blocked"; missingPassReceipt = true;
        }
      }
      if (missingPassReceipt) {
        if (attempt.status === "passed") attempt.status = "blocked";
        attempt.blockers = [...attempt.blockers, "ci_pass_receipt_unavailable_or_incomplete"];
      }
    }
    return report;
  };
}
/** Mount behind ordinary API authorization, next to the existing PR detail route. */
export function registerPrSuiteReportRoute(app: express.Express, context: Parameters<typeof createPrSuiteReports>[0]) {
  const read = createPrSuiteReports(context);
  app.get("/api/pr-runs/:id/suite-validation", async (req, res, next) => {
    try {
      res.setHeader("Cache-Control", "no-store");
      if (!(await context.store.all("SELECT name FROM sqlite_master WHERE type='table' AND name='pr_runs'", []))[0]) throw new HttpError(404, "PR gate run not found.");
      const row = (await context.store.all("SELECT repository,pull_request_number,head_sha FROM pr_runs WHERE id=?", [String(req.params.id)]))[0];
      if (!row) throw new HttpError(404, "PR gate run not found.");
      res.json(await read({ repository: String(row.repository), pullRequestNumber: Number(row.pull_request_number), headSha: String(row.head_sha) }));
    } catch (error) { next(error); }
  });
}
