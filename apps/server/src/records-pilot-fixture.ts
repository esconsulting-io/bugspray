import { RECORDS_REPOSITORY, RECORDS_WORKFLOW, RECORDS_SUITES, type RecordsApprovalArtifact, type RecordsStandingJob } from "../../shared/records-pilot.js";
import type { SuiteInventory } from "../../shared/suite-registry.js";
import { registryDigest } from "./suite-registry.js";
import { planSuites, planningDigest } from "./suite-planning.js";
import { suiteCiRequestId } from "./suite-ci.js";
import type { SuiteCiRequest } from "../../shared/suite-ci.js";

// Synthetic network fixtures only; IDs match the fixed admission contract, not real execution.
// `job` is the standing job the synthetic manifest declares: records-preview, or its new name registered-suites.
export async function recordsPilotFixture(time = Date.now(), job: RecordsStandingJob = "records-preview") {
  const candidate = "a".repeat(40), baseCommit = "b".repeat(40), runnerCommit = "d".repeat(40), apiCandidate = "e".repeat(40);
  const scope = { workspaceId: "syncly", repository: RECORDS_REPOSITORY, productId: "87f62a55-8d3a-4a29-bad8-bbf07da8328e" };
  const manifest = { schemaVersion: 1 as const, repository: scope.repository, productId: scope.productId,
    suites: RECORDS_SUITES.map(id => ({ id, name: id, description: "Synthetic contract declaration; no real browser evidence", workflowIds: [],
      runner: { provider: "github-actions" as const, workflow: RECORDS_WORKFLOW, job, suite: id },
      fixtures: [{ id: "records-preview-api-crud", version: "v1", description: "Synthetic fixture declaration" }],
      environment: [{ service: "web", revision: "candidate" as const, description: "Synthetic frontend" }, { service: "api", revision: "compatible-baseline" as const, description: "Synthetic API" }] })) };
  const binding = { candidateCommit: candidate, manifestPath: ".bugspray/suites.json", manifestDigest: await registryDigest(JSON.stringify(manifest)) };
  const inventory: SuiteInventory = { ...scope, ...binding, id: await registryDigest(JSON.stringify([scope.workspaceId, scope.repository, scope.productId, binding.candidateCommit, binding.manifestPath, binding.manifestDigest])), importedAt: new Date(time).toISOString(), manifest, catalogResolution: "not_requested" };
  const catalog = { scope, status: "available" as const, omittedWorkflowCount: 0, items: [] };
  const input = { schemaVersion: 1 as const, version: "synthetic-records-transport", scope, candidate: { headCommit: candidate, baseCommit }, inventory: binding, inventoryId: inventory.id,
    changes: [], acceptanceCriteria: ["Synthetic fixture only"], catalog, uncertainties: [], evidence: [], exactDefinitions: [], budgets: { planningTokens: 1000, explorationSeconds: 0 } };
  const planningPolicy = { schemaVersion: 1 as const, version: "synthetic-only", revision: runnerCommit, scope, smokeSuiteIds: ["syncly-smoke"], dependencySuiteIds: [], fallbackSuiteIds: RECORDS_SUITES };
  const plan = await planSuites({ input, policy: planningPolicy, readInventory: async () => inventory, readCatalog: async () => catalog, planner: { status: "unavailable", reason: "sampling_host_unavailable" } });
  const declaration = { schemaVersion: 3 as const, fixtureProfile: "owned-search-preview-api-crud/v1" as const, pr: 3660, apiPr: 5600, candidate, apiCandidate,
    origin: "https://pr-3660.next.syncly-dev.net", apiOrigin: "https://api-pr-5600.syncly-dev.net", graphqlUrl: "https://api-pr-5600.syncly-dev.net/graphql",
    tenant: "syncly" as const, userId: "auth0|67fef3ba355994e428491a51" as const, approvalReference: "synthetic-network-fixture-only", previewRunId: 10 };
  const preview = { publication: { candidate, runId: 10, attempt: 1, artifactId: 11, htmlDigest: await crypto.subtle.digest("SHA-256", new TextEncoder().encode("synthetic HTML")).then(v => Buffer.from(v).toString("hex")), url: "https://github.com/SynclyUS/snc-spa/actions/runs/10" },
    api: { sessionId: "synthetic-session", expiresAt: Math.floor(time / 1000) + 3600, deployed: { sha: apiCandidate, image_digest: `sha256:${"c".repeat(64)}`, generation_id: "synthetic-generation", capabilities: ["core", "search"], seed: { checksum: "synthetic-seed" } } } };
  const environment = { origin: declaration.origin, deploymentId: `records:${await planningDigest(preview)}`, services: [
    { service: "web", repository: scope.repository, revision: preview.publication.htmlDigest, servedCommit: candidate, source: "candidate" as const },
    { service: "api", repository: "synclyus/api", revision: preview.api.deployed.image_digest, servedCommit: apiCandidate, source: "compatible-baseline" as const }
  ], fixtures: [{ id: "records-preview-api-crud", version: "v1" }] };
  const policy = { scope, revision: runnerCommit, pilotVerified: true, fullBaselineStatus: "verified" as const, changedServiceIds: ["web"],
    runners: manifest.suites.map(s => ({ suiteId: s.id, runner: s.runner })), compatibility: [{ service: "api", revision: preview.api.deployed.image_digest, evidenceDigest: await planningDigest(preview.api) }] };
  const control: RecordsApprovalArtifact = { schemaVersion: 1, kind: "independent_records_operator_approval", plan, policy, declaration, runnerCommit, approvalRunId: 20, operator: "synthetic-operator", preview,
    pilotPrerequisite: { runId: 41901292921, artifactId: 13358166965, digest: "06cf82fdb6487356afab1bdd0c6feb0495e8f855acd93be5d3a5e875e34d5fba" },
    approval: { planId: plan.id, identity: plan.identity, pullRequestNumber: declaration.pr, policyDigest: await planningDigest(policy), environment, attempt: 1,
      approvedAt: new Date(time - 1000).toISOString(), expiresAt: new Date(time + 240000).toISOString() } };
  const body = { schemaVersion: 1 as const, planId: plan.id, identity: plan.identity, pullRequestNumber: declaration.pr, trustedAdapterRevision: runnerCommit,
    deliveryPolicyDigest: control.approval.policyDigest, attempt: 1, mode: "observation" as const, suiteIds: RECORDS_SUITES, selectedSuiteIds: plan.selectedSuites.map(s => s.suiteId), environment, canSkip: false as const, canAutoMerge: false as const };
  const request: SuiteCiRequest = { ...body, requestId: await suiteCiRequestId(body) };
  return { time, scope, plan, control, request, inventory, input, planningPolicy };
}
