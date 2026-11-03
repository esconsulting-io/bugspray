import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { planSuites, suitePlanningIdentity } from "./suite-planning.js";
import { createSuiteRegistry, registryDigest } from "./suite-registry.js";
import { createSqliteSuiteRegistryStore, initializeSuiteRegistry } from "./suite-registry-sqlite.js";
import type { SuitePlanningInput, SuitePlanningPolicy } from "../../shared/suite-planning.js";

const db = new DatabaseSync(":memory:");
try {
  initializeSuiteRegistry(db);
  const scope = { workspaceId: "synthetic", repository: "example/synthetic-app", productId: "11111111-1111-4111-8111-111111111111" };
  const registry = createSuiteRegistry(createSqliteSuiteRegistryStore(db), { scope, canImport: true });
  const manifest = readFileSync(new URL("../../../docs/examples/suite-manifest.v1.json", import.meta.url), "utf8");
  const binding = { candidateCommit: "a".repeat(40), manifestPath: ".bugspray/suites.json", manifestDigest: await registryDigest(manifest) };
  const inventory = await registry.importManifest(binding, manifest);
  const input: SuitePlanningInput = {
    schemaVersion: 1, version: "synthetic-v1", scope, candidate: { baseCommit: "b".repeat(40), headCommit: binding.candidateCommit }, inventory: binding, inventoryId: inventory.id,
    changes: [{ status: "modified", path: "src/views.ts" }], acceptanceCriteria: ["Synthetic save/reload behavior"], uncertainties: [],
    evidence: [{ id: "diff", summary: "Synthetic view implementation changed; test files unchanged." }],
    exactDefinitions: [{ workflowId: "22222222-2222-4222-8222-222222222222", definitionId: "44444444-4444-4444-8444-444444444444" }],
    budgets: { planningTokens: 1000, explorationSeconds: 60 }
  };
  const policy: SuitePlanningPolicy = { schemaVersion: 1, version: "trusted-v1", revision: "c".repeat(40), scope,
    smokeSuiteIds: ["navigation"], dependencySuiteIds: ["saved-view-roundtrip"], fallbackSuiteIds: ["navigation", "saved-view-roundtrip"] };
  const identity = await suitePlanningIdentity(input, policy);
  const output = { schemaVersion: 1, identity, modelVersion: "synthetic-only", promptVersion: "v1", selections: [
    { suiteId: "saved-view-roundtrip", reason: "Relevant unchanged registered suite", evidenceIds: ["diff"] }
  ], advisoryScenarios: [{ description: "Synthetic additional acceptance scenario; no automation", evidenceIds: ["diff"] }], missingCoverage: ["Synthetic missing automation"] };
  const run = (value: unknown = output, i: unknown = input, p: unknown = policy) => planSuites({ input: i, policy: p, readInventory: registry.read, planner: { status: "available", output: value } });
  const plan = await run();
  assert.deepEqual(plan.selectedSuites.map(s => s.suiteId), ["navigation", "saved-view-roundtrip"]);
  assert.ok(plan.selectedSuites[0].reasons.some(r => r.source === "trusted_mandatory_smoke"), "model omission cannot remove smoke");
  assert.ok(plan.selectedSuites[1].reasons.some(r => r.source === "trusted_explicit_dependency"));
  assert.ok(plan.selectedSuites[1].reasons.some(r => r.source === "planner" && r.detail === "Relevant unchanged registered suite"));
  assert.deepEqual(plan.observationSuiteIds, ["navigation", "saved-view-roundtrip"]);
  assert.equal(plan.status, "blocked"); assert.equal(plan.canSkip, false); assert.equal(plan.canAutoMerge, false); assert.equal(plan.executionEvidence, "not_run");
  assert.ok(plan.blockers.includes("catalog_resolution_pending_syn_1427"));
  assert.deepEqual(plan.exactDefinitions, input.exactDefinitions, "exact historical reference is never replaced");
  assert.equal(plan.advisoryScenarios.length, 1);
  assert.ok(plan.gaps.some(g => g.startsWith("missing_exact_definition:")));
  assert.ok(Object.isFrozen(plan.selectedSuites[0].reasons));
  assert.throws(() => { plan.selectedSuites.pop(); }, TypeError);
  const omitted = await run({ ...output, selections: [] });
  assert.deepEqual(omitted.selectedSuites.map(s => s.suiteId), plan.observationSuiteIds, "cannot remove any mandatory or fallback suite");
  assert.equal(omitted.selectedSuites[1].reasons.some(r => r.source === "planner" && r.detail === "Relevant unchanged registered suite"), false);
  assert.deepEqual(await suitePlanningIdentity({ ...input, candidate: { headCommit: input.candidate.headCommit, baseCommit: input.candidate.baseCommit } }, policy), identity, "object key order is irrelevant");
  assert.deepEqual(await run(), plan, "same input yields same immutable identity and output");
  for (const value of [null, { ...output, ["x".repeat(5000)]: true }, { ...output, command: "pnpm invented" }, { ...output, canSkip: true },
    { ...output, selections: [{ ...output.selections[0], suiteId: "unknown" }] },
    { ...output, selections: [{ ...output.selections[0], evidenceIds: ["invented"] }] },
    { ...output, identity: { ...identity, inventoryId: "0".repeat(64) } },
    { ...output, identity: { ...identity, candidate: { ...identity.candidate, headCommit: "d".repeat(40) } } },
    { ...output, selections: Array(101).fill(output.selections[0]) }]) {
    const rejected = await run(value);
    assert.ok(rejected.decisions.includes("invalid_planner_output"));
    assert.deepEqual(rejected.observationSuiteIds, plan.observationSuiteIds);
    assert.equal(rejected.advisoryScenarios.length, 0);
    assert.deepEqual(rejected.selectedSuites.map(s => s.suiteId), plan.observationSuiteIds);
  }
  for (const status of ["unavailable", "budget_exhausted"] as const) {
    const unavailable = await planSuites({ input, policy, readInventory: registry.read, planner: { status } });
    assert.ok(unavailable.decisions.includes(status)); assert.equal(unavailable.fallback, true);
  }
  for (const uncertainty of ["shared_dependency", "hub_barrier", "unknown_impact", "missing_mapping", "missing_service", "incomplete_retrieval", "policy_change"]) {
    const broadened = await run(output, { ...input, uncertainties: [uncertainty] });
    assert.ok(broadened.decisions.includes(`broaden:${uncertainty}`)); assert.equal(broadened.fallback, true);
  }
  for (const change of [{ status: "renamed", path: "src/new.ts", oldPath: "src/old.ts" }, { status: "deleted", path: "src/deleted.ts" }]) {
    assert.ok((await run(output, { ...input, changes: [change] })).decisions.includes("broaden:unknown_impact"));
  }
  for (const changedInput of [
    { ...input, candidate: { ...input.candidate, headCommit: "d".repeat(40) } },
    { ...input, inventory: { ...binding, manifestDigest: "0".repeat(64) } },
    { ...input, inventoryId: "0".repeat(64) },
    { ...input, scope: { ...scope, workspaceId: "other" } }
  ]) {
    const stale = await run(output, changedInput);
    assert.equal(stale.observationSuiteIds.length, 0, "stale inventory must never supply suites");
    assert.ok(stale.blockers.length > 1);
  }
  const missing = await run(output, input, { ...policy, fallbackSuiteIds: ["missing"] });
  assert.ok(missing.blockers.includes("required_suite_unavailable:missing"));
  const changedPolicy = await run(output, input, { ...policy, version: "trusted-v2" });
  assert.equal(changedPolicy.modelVersion, "synthetic-only"); assert.notEqual(changedPolicy.id, plan.id); assert.ok(changedPolicy.decisions.includes("invalid_planner_output"));
  const offline = await planSuites({ input, policy, readInventory: async () => { throw new Error("offline"); }, planner: { status: "unavailable" } });
  assert.ok(offline.blockers.includes("inventory_unavailable"));
  const noLinks = JSON.parse(manifest); noLinks.suites[0].workflowIds = [];
  const noLinksText = JSON.stringify(noLinks);
  const noLinksBinding = { ...binding, manifestDigest: await registryDigest(noLinksText) };
  const noLinksInventory = await registry.importManifest(noLinksBinding, noLinksText);
  assert.ok((await run(output, { ...input, inventory: noLinksBinding, inventoryId: noLinksInventory.id })).gaps.includes("missing_workflow_mapping:saved-view-roundtrip"));
  await assert.rejects(run(output, { ...input, changes: [{ status: "renamed", path: "src/new.ts" }] }));
  await assert.rejects(run(output, input, { ...policy, smokeSuiteIds: [] }));
  console.log("suite planning self-check passed (synthetic inventory; no execution/catalog claims)");
} finally { db.close(); }
