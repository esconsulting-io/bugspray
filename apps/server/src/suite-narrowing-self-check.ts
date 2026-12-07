import assert from "node:assert/strict";
import type { SuiteInventory } from "../../shared/suite-registry.js";
import { matchesSelectionPath, suiteSelectionPolicySchema, type SuitePlanningPolicy } from "../../shared/suite-planning.js";
import { planSuites, suitePlanningIdentity } from "./suite-planning.js";
import { isNoSuitesNeededPass, noSuitesPlannerDetail, plannerDetail, renderSuiteCheck } from "./suite-check-output.js";

// Model-led narrowing of registered suites: the model may drop path-matched suites only under model_final,
// only with an explicit exclusion, and never trusted smoke/dependency/fallback suites. Fails closed.
const sha = "a".repeat(40), digest = "b".repeat(64);
const workflowId = "22222222-2222-4222-8222-222222222222", definitionId = "44444444-4444-4444-8444-444444444444";
const scope = { workspaceId: "synthetic", repository: "example/synthetic-app", productId: "11111111-1111-4111-8111-111111111111" };
const binding = { candidateCommit: sha, manifestPath: ".bugspray/suites.json", manifestDigest: digest };
const suite = (id: string, changePaths: string[]) => ({ id, name: id, description: `Synthetic ${id} flow`, changePaths, workflowIds: [workflowId],
  runner: { provider: "github-actions" as const, workflow: ".github/workflows/synthetic.yml", job: "suites", suite: id }, fixtures: [], environment: [] });
const inventory: SuiteInventory = { ...scope, ...binding, id: digest, importedAt: "2026-12-06T12:00:00Z", catalogResolution: "not_requested",
  manifest: { schemaVersion: 1, repository: scope.repository, productId: scope.productId, suites: [
    suite("smoke", ["src/components/**", "src/main.ts"]),
    suite("records", ["src/components/**", "src/features/records/**"]),
    suite("tasks", ["src/components/**", "src/features/tasks/**"]),
    suite("dashboards", ["src/features/dashboards/**"])
  ] } };
const catalog = { scope, status: "available" as const, omittedWorkflowCount: 0, items: [{ workflowId, definitionId, status: "resolved" as const,
  definition: { id: definitionId, workflowId, sequence: 1, name: "Synthetic workflow", behavior: "Synthetic behavior", expectedResult: "Synthetic result", prerequisites: null, steps: ["Synthetic step"] } }] };
const changed = (...paths: string[]) => paths.map(path => ({ status: "modified" as const, path }));
const baseInput = (changes = changed("src/components/Badge.vue"), uncertainties: string[] = ["unknown_impact", "missing_service"]) => ({
  schemaVersion: 1, version: "synthetic-narrowing-v1", scope, candidate: { baseCommit: "c".repeat(40), headCommit: sha }, inventory: binding, inventoryId: digest,
  changes, acceptanceCriteria: ["Synthetic acceptance"], uncertainties, evidence: [{ id: "provider-diff-0", summary: "Badge copy changed" }],
  exactDefinitions: [{ workflowId, definitionId }], catalog, budgets: { planningTokens: 1000, explorationSeconds: 0 } });
const selection = (mode: "additive" | "shadow" | "model_final") => suiteSelectionPolicySchema.parse({ mode,
  protectedPaths: ["package.json", "src/router/**", ".bugspray/**"] });
const basePolicy = (mode?: "additive" | "shadow" | "model_final"): SuitePlanningPolicy => ({ schemaVersion: 1, version: "synthetic-policy", revision: sha, scope,
  smokeSuiteIds: ["smoke"], dependencySuiteIds: [], fallbackSuiteIds: ["smoke"], ...(mode ? { selection: selection(mode) } : {}) });

async function plan(options: { mode?: "additive" | "shadow" | "model_final"; changes?: ReturnType<typeof changed>; uncertainties?: string[];
  exclusions?: { suiteId: string; reason: string; evidenceIds: string[] }[]; selections?: { suiteId: string; reason: string; evidenceIds: string[] }[]; model?: boolean }) {
  const input = baseInput(options.changes, options.uncertainties), policy = basePolicy(options.mode);
  const planner = options.model === false ? { status: "unavailable" as const, reason: "sampling_host_unavailable" as const }
    : { status: "available" as const, output: { schemaVersion: 1, identity: await suitePlanningIdentity(input, policy), modelVersion: "synthetic-host", promptVersion: "registered-suites-v4",
      selections: options.selections ?? [], advisoryScenarios: [], missingCoverage: [], ...(options.exclusions ? { exclusions: options.exclusions } : {}) } };
  return planSuites({ input, policy, readInventory: async () => inventory, readCatalog: async () => catalog, planner });
}
const ids = (p: Awaited<ReturnType<typeof plan>>) => p.selectedSuites.map(s => s.suiteId);
const excludeAll = [{ suiteId: "records", reason: "Badge copy only; records flow never renders it", evidenceIds: ["provider-diff-0"] },
  { suiteId: "tasks", reason: "Badge copy only; tasks flow never renders it", evidenceIds: ["provider-diff-0"] },
  { suiteId: "smoke", reason: "Trying to drop smoke", evidenceIds: ["provider-diff-0"] }];

// Fallback runs only on real doubt: the coordinator's always-present unknown_impact/missing_service, missing acceptance
// criteria and test-file changes leave a trusted plan alone; global changes, renames, hub barriers and planner failures do not.
const fallbackOf = async (options: Parameters<typeof plan>[0]) => (await plan(options)).fallback;
assert.equal(await fallbackOf({}), false, "a trusted plan runs smoke, path matches and the model's picks");
assert.equal(await fallbackOf({ uncertainties: ["unknown_impact", "missing_service", "incomplete_retrieval"] }), false);
assert.equal(await fallbackOf({ uncertainties: ["unknown_impact", "policy_change"], changes: changed("src/components/Badge.test.ts") }), false);
for (const doubt of [{ uncertainties: ["unknown_impact", "policy_change"], changes: changed("package.json") }, { uncertainties: ["hub_barrier"] },
  { changes: [{ status: "renamed" as const, path: "src/components/New.vue", oldPath: "src/components/Old.vue" }] as unknown as ReturnType<typeof changed> },
  { model: false }]) assert.equal(await fallbackOf(doubt), true, JSON.stringify(doubt));

// Path patterns: exact, directory/** and **/*.ext.
assert.ok(matchesSelectionPath("src/a/b.ts", "src/**")); assert.ok(!matchesSelectionPath("srcx/b.ts", "src/**"));
assert.ok(matchesSelectionPath("docs/x/README.md", "**/*.md")); assert.ok(!matchesSelectionPath("docs/readme.mdx", "**/*.md"));
assert.ok(matchesSelectionPath("package.json", "package.json")); assert.ok(!matchesSelectionPath("a/package.json", "package.json"));
assert.throws(() => suiteSelectionPolicySchema.parse({ mode: "model_final", protectedPaths: ["../x"] }));
assert.throws(() => suiteSelectionPolicySchema.parse({ mode: "model_final", protectedPaths: ["src/*.ts"] }));

// Additive (no selection policy): unchanged behaviour, exclusions ignored, no narrowing record.
const additive = await plan({ exclusions: excludeAll.slice(0, 2) });
assert.deepEqual(ids(additive), ["records", "smoke", "tasks"]);
assert.equal(additive.narrowing, undefined);

// Shadow: records what model_final would drop, runs the additive set.
const shadow = await plan({ mode: "shadow", exclusions: excludeAll.slice(0, 2) });
assert.deepEqual(ids(shadow), ["records", "smoke", "tasks"]);
assert.equal(shadow.narrowing?.applied, false);
assert.deepEqual(shadow.narrowing?.droppedSuites.map(d => d.suiteId), ["records", "tasks"]);

// model_final: drops excluded path-matched suites; smoke stays even when the model excludes it.
const final = await plan({ mode: "model_final", exclusions: excludeAll });
assert.deepEqual(ids(final), ["smoke"]);
assert.equal(final.narrowing?.applied, true);
assert.deepEqual(final.narrowing?.droppedSuites.map(d => d.suiteId), ["records", "tasks"]);
assert.ok(final.decisions.includes("narrow:model_final"));

// A path-matched suite the model does not exclude stays.
assert.deepEqual(ids(await plan({ mode: "model_final", exclusions: excludeAll.slice(0, 1) })), ["smoke", "tasks"]);
// A suite the model itself selected is never dropped; selecting and excluding the same suite invalidates the proposal.
const both = await plan({ mode: "model_final", exclusions: excludeAll.slice(0, 1), selections: [{ suiteId: "records", reason: "x", evidenceIds: ["provider-diff-0"] }] });
assert.ok(both.plannerIssues.includes("selected_and_excluded:records"));
assert.deepEqual(ids(both), ["records", "smoke", "tasks"]);
assert.deepEqual(both.narrowing?.notApplied, ["planner_output_unavailable"]);
// Unknown suite or evidence in an exclusion invalidates the whole proposal.
for (const bad of [[{ ...excludeAll[0], suiteId: "invented" }], [{ ...excludeAll[0], evidenceIds: ["invented"] }]]) {
  const rejected = await plan({ mode: "model_final", exclusions: bad });
  assert.ok(rejected.decisions.includes("invalid_planner_output"));
  assert.deepEqual(ids(rejected), ["records", "smoke", "tasks"]);
}

// Fails closed: no model, protected path, rename/delete, a per-change uncertainty.
const noModel = await plan({ mode: "model_final", model: false });
assert.deepEqual(ids(noModel), ["records", "smoke", "tasks"]);
assert.deepEqual(noModel.narrowing?.notApplied, ["planner_output_unavailable"]);
const protectedChange = await plan({ mode: "model_final", changes: changed("src/components/Badge.vue", "src/router/index.ts"), exclusions: excludeAll.slice(0, 2) });
assert.deepEqual(ids(protectedChange), ["records", "smoke", "tasks"]);
assert.ok(protectedChange.narrowing?.notApplied.includes("protected_path_changed"));
const renamed = await plan({ mode: "model_final", changes: [{ status: "renamed", path: "src/components/New.vue", oldPath: "src/components/Old.vue" }] as never, exclusions: excludeAll.slice(0, 2) });
assert.ok(renamed.narrowing?.notApplied.includes("renamed_or_deleted_paths")); assert.equal(renamed.narrowing?.applied, false);
const hub = await plan({ mode: "model_final", uncertainties: ["unknown_impact", "missing_service", "hub_barrier"], exclusions: excludeAll.slice(0, 2) });
assert.ok(hub.narrowing?.notApplied.includes("uncertainty_hub_barrier")); assert.deepEqual(ids(hub), ["records", "smoke", "tasks"]);
// The policy_change filename heuristic (e.g. a unit test file) does not stop narrowing; protectedPaths decide.
const withTest = await plan({ mode: "model_final", changes: changed("src/components/Badge.vue", "src/components/__tests__/Badge.test.ts"),
  uncertainties: ["unknown_impact", "missing_service", "policy_change"], exclusions: excludeAll.slice(0, 2) });
assert.deepEqual(ids(withTest), ["smoke"]);

// Check output: dropped suites are listed with reasons, not as "not selected"; the no-suites pass is narrow.
const detail = plannerDetail(final, ["smoke", "records", "tasks", "dashboards"]);
assert.deepEqual(detail.skipped, ["dashboards"]);
assert.deepEqual(detail.narrowing?.dropped.map(d => d.suiteId), ["records", "tasks"]);
const pending = renderSuiteCheck({ state: "pending", candidate: sha, detail: { planner: detail }, copy: { pending: "Running", passed: "Passed" } });
assert.match(pending.summary, /\*\*Dropped\*\* `records`: its change paths matched, but the planner found the diff cannot affect it/);
const shadowText = renderSuiteCheck({ state: "pending", candidate: sha, detail: { planner: plannerDetail(shadow, ["smoke", "records", "tasks"]) }, copy: { pending: "Running", passed: "Passed" } });
assert.match(shadowText.summary, /Shadow mode: the planner would have dropped `records`, `tasks`/);
const docsDetail = { cause: "no_runtime_change", planner: noSuitesPlannerDetail(final, ["smoke", "records", "tasks", "dashboards"]) };
assert.equal(isNoSuitesNeededPass("passed", undefined, docsDetail), true);
assert.equal(isNoSuitesNeededPass("passed", { requestId: "x" }, docsDetail), false);
assert.equal(isNoSuitesNeededPass("passed", undefined, { ...docsDetail, cause: "attempt_passed" }), false);
assert.equal(isNoSuitesNeededPass("passed", undefined, { cause: "no_runtime_change", planner: detail }), false, "a plan that selected suites never passes without a run");
const noSuites = renderSuiteCheck({ state: "passed", candidate: sha, detail: docsDetail, copy: { pending: "Running", passed: "Passed" } });
assert.equal(noSuites.title, "No registered suites needed for this change");

console.log("suite narrowing self-check passed (additive, shadow, model_final, fail-closed, check output)");
