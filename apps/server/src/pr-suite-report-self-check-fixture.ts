import type { PrSuiteReport } from "../../shared/pr-suite-report.js";
import type { PrRunDetail } from "../../shared/types.js";
import type { SuiteInventory } from "../../shared/suite-registry.js";
import { planSuites, suitePlanningIdentity } from "./suite-planning.js";
import { suiteCiRequestId } from "./suite-ci.js";

/** Illustrative receipts only; no CI, browser suite, provider or model was executed. */
export async function syntheticPrSuiteReport(): Promise<{ report: PrSuiteReport; run: PrRunDetail }> {
  const sha = "a".repeat(40), digest = "b".repeat(64), workflowId = "11111111-1111-4111-8111-111111111111", definitionId = "22222222-2222-4222-8222-222222222222";
  const scope = { workspaceId: "synthetic", repository: "example/synthetic-app", productId: "33333333-3333-4333-8333-333333333333" };
  const binding = { candidateCommit: sha, manifestPath: ".bugspray/suites.json", manifestDigest: digest };
  const inventory: SuiteInventory = { ...scope, ...binding, id: digest, importedAt: "2026-11-03T12:00:00Z", catalogResolution: "not_requested", manifest: { schemaVersion: 1, repository: scope.repository, productId: scope.productId,
    suites: ["smoke", "accounts", "unchanged", "not-executed"].map(id => ({ id, name: id, description: "Synthetic registered declaration", workflowIds: [workflowId], runner: { provider: "github-actions", workflow: ".github/workflows/synthetic.yml", job: id, suite: id }, fixtures: [], environment: [] })) } };
  const catalog = { scope, status: "available" as const, omittedWorkflowCount: 0, items: [{ workflowId, definitionId, status: "resolved" as const,
    definition: { id: definitionId, workflowId, sequence: 1, name: "Historical account workflow", behavior: "Synthetic original behavior", expectedResult: "Original saved expectation", prerequisites: null, steps: ["Synthetic saved step"] } }] };
  const input = { schemaVersion: 1, version: "synthetic-report-v1", scope, candidate: { baseCommit: "c".repeat(40), headCommit: sha }, inventory: binding, inventoryId: digest,
    changes: [{ status: "modified", path: "src/accounts.ts" }], acceptanceCriteria: ["Synthetic acceptance source"], uncertainties: [], evidence: [{ id: "acceptance", summary: "Synthetic acceptance evidence" }], exactDefinitions: [{ workflowId, definitionId }], catalog,
    budgets: { planningTokens: 1000, explorationSeconds: 60 } };
  const policy = { schemaVersion: 1, version: "synthetic-policy-v1", revision: sha, scope, smokeSuiteIds: ["smoke"], dependencySuiteIds: ["accounts"], fallbackSuiteIds: inventory.manifest.suites.map(s => s.id) };
  const plan = await planSuites({ input, policy, readInventory: async () => inventory, readCatalog: async () => catalog, planner: { status: "available", output: { schemaVersion: 1, identity: await suitePlanningIdentity(input, policy), modelVersion: "synthetic-host", promptVersion: "synthetic-prompt", selections: [{ suiteId: "accounts", reason: "Acceptance changes account behavior", evidenceIds: ["acceptance"] }, { suiteId: "not-executed", reason: "Proposed acceptance coverage; execution has not been reported", evidenceIds: ["acceptance"] }], advisoryScenarios: [{ description: "Proposed bulk edit scenario without automation", evidenceIds: ["acceptance"] }], missingCoverage: ["No registered bulk edit automation"] } } });
  const report: PrSuiteReport = { repository: scope.repository, pullRequestNumber: 17, candidate: sha, mode: "observation", blockers: ["Synthetic review fixtures only. No CI or model was executed."], plans: [{ plan, freshness: "current", reasons: ["Synthetic current-state illustration only; no real provider was exercised"] }], ci: { attempts: [], hasMore: false, canSkip: false, canAutoMerge: false }, canSkip: false, canAutoMerge: false };
  for (const [index, status] of ["superseded", "failed", "blocked"].entries()) {
    const body = { schemaVersion: 1 as const, planId: plan.id, identity: plan.identity, pullRequestNumber: 17, trustedAdapterRevision: sha, attempt: index + 1, mode: "observation" as const,
      suiteIds: plan.observationSuiteIds, selectedSuiteIds: plan.selectedSuites.map(s => s.suiteId), environment: { origin: "https://synthetic.example.com", deploymentId: `synthetic-deployment-${index}`, services: [{ service: "frontend", repository: scope.repository, revision: sha, servedCommit: sha, source: "candidate" as const }, { service: "api", repository: "example/api", revision: "c".repeat(40), servedCommit: "c".repeat(40), source: "compatible-baseline" as const }], fixtures: [{ id: "accounts", version: "synthetic-v1" }] }, canSkip: false as const, canAutoMerge: false as const };
    const request = { ...body, requestId: await suiteCiRequestId(body) };
    report.ci.attempts.unshift({ request, status, deliveryStatus: "delivered", blockers: status === "blocked" ? ["Synthetic missing required fixture"] : [], evidenceDigest: digest,
      suites: request.suiteIds.map((suiteId, i) => ({ suiteId, status: status === "superseded" ? status : suiteId === "not-executed" ? "not_run" : suiteId === "accounts" ? status : "passed" })),
      receipt: { status: status === "superseded" ? "passed" : status as "failed" | "blocked", reason: null, artifactUrl: `https://github.com/${scope.repository}/actions/runs/${123 + index}`, runId: String(123 + index), runAttempt: 1,
        suites: request.suiteIds.map((suiteId, i) => ({ suiteId, reportedStatus: suiteId === "not-executed" ? "not_run" : suiteId === "accounts" && status !== "superseded" ? status as "failed" | "blocked" : "passed", tests: suiteId === "not-executed" ? 0 : 2, skipped: 0, durationMs: suiteId === "not-executed" ? 0 : 150 })) } });
  }
  const run: PrRunDetail = { id: "pr_run_synthetic_suites", repositoryId: 17, repository: scope.repository, pullRequestNumber: 17, pullRequestUrl: `https://github.com/${scope.repository}/pull/17`, headSha: sha, triggerSource: "label", triggeredBy: "Synthetic fixture", status: "completed", conclusion: "neutral", previewUrl: null, checkRunId: null, checkRunUrl: null, impact: null, summary: "Synthetic reporting review. No CI, model, replay or advisory browser sweep was executed.", error: null, createdAt: "2026-11-03T12:00:00Z", updatedAt: "2026-11-03T12:00:00Z", completedAt: "2026-11-03T12:00:00Z", reproRunIds: [], findings: [], replays: [] };
  return { report, run };
}
