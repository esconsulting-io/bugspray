import { suiteCiReadiness } from "./suite-ci-readiness.js";
import assert from "node:assert/strict";
import type { SuiteRegistryStore } from "./suite-registry-store.js";
import type { CatalogStore } from "./catalog-store.js";
import { seedPlanningContract } from "./suite-planning-coordinator-contract.js";
import { createSuitePlanBridge, CI_ADAPTER_BLOCKERS, type SuitePlanCiAdapters } from "./suite-plan-bridge.js";
import { createSuiteRegistry } from "./suite-registry.js";
import { runPreparedSuitePlanner } from "./suite-planning-mcp.js";
import { planningDigest } from "./suite-planning.js";
import type { SaveSuitePlan, SuitePlanApproval } from "../../shared/suite-plan-bridge.js";
import type { SuiteCiRequest, SuiteCiEnvironment } from "../../shared/suite-ci.js";
import type { SuiteCiDeliveryPolicy } from "../../shared/suite-ci-delivery.js";
import { createSuitePlanStore } from "./suite-plan-store.js";

/** Same full planning/storage/approval/delivery/receipt path on SQLite and actual local D1. */
export async function checkSuitePlanBridge(store: SuiteRegistryStore, catalogStore: CatalogStore) {
  const f = await seedPlanningContract(store, catalogStore, "bridge");
  const registry = createSuiteRegistry(store, { scope: f.scope, canImport: false });
  let head = f.request.candidate;
  const context = { scope: f.scope, store, prepare: f.coordinator.prepare, readInventory: registry.read, readHead: async () => head };
  const disabled = createSuitePlanBridge(context);
  let submission: SaveSuitePlan | undefined;
  const generated = await runPreparedSuitePlanner(() => f.coordinator.prepare(f.request), undefined, { request: f.request, save: async value => { submission = value; return { status: "captured" }; } });
  assert.ok("plan" in generated && generated.plan); assert.ok(submission);
  const plan = generated.plan, savedInput = submission;
  assert.equal(await planningDigest({ optional: undefined }), await planningDigest({}), "JSON serialization preserves digest identity");
  const saves = await Promise.all([disabled.save(savedInput), disabled.save(savedInput)]);
  assert.deepEqual(saves.map(s => s.status).sort(), ["duplicate", "stored"]);
  const restored = await disabled.plans.read(plan.id, f.request.pr); assert.ok(restored);
  assert.ok(Object.isFrozen(restored.plan.input));
  assert.throws(() => { restored.plan.observationSuiteIds.pop(); }, TypeError);
  assert.deepEqual(restored.plan, JSON.parse(JSON.stringify(plan)));
  assert.equal((await disabled.plans.list(f.request.pr)).items.length, 1);
  assert.equal(await disabled.plans.read(plan.id, f.request.pr + 1), null);
  const otherScope = createSuitePlanStore(store, { ...f.scope, workspaceId: "other" });
  assert.equal(await otherScope.read(plan.id, f.request.pr), null);
  await assert.rejects(otherScope.saveTrusted(f.request.pr, plan), /scope/);
  await assert.rejects(disabled.save({ ...savedInput, policy: f.policy }));
  await assert.rejects(disabled.save({ ...savedInput, expectedPlanId: "f".repeat(64) }), /differs/);
  assert.equal((await disabled.save({ ...savedInput, identity: { ...savedInput.identity, policyDigest: "f".repeat(64) } })).status, "superseded");
  assert.deepEqual(await disabled.dispatch(plan.id, f.request.pr), { status: "blocked", blockers: CI_ADAPTER_BLOCKERS });

  assert.equal((await disabled.reportPlans(f.request.pr))[0]?.freshness, "current");
  const offline = createSuitePlanBridge({ ...context, readHead: async () => null });
  assert.equal((await offline.reportPlans(f.request.pr))[0]?.freshness, "unverified");
  assert.equal((await offline.reportPlans(f.request.pr))[0]?.plan.id, plan.id);
  let time = Date.now(), sends = 0, reads = 0;
  let approval: SuitePlanApproval | null = null, request: SuiteCiRequest | undefined;
  let environment: SuiteCiEnvironment = { origin: "https://synthetic-preview.example", deploymentId: "synthetic-deployment",
    services: [{ service: "web", repository: f.scope.repository, revision: head, servedCommit: head, source: "candidate" }], fixtures: [] };
  const inventory = (await f.imports.read(head, f.request.pr)).inventory!;
  let policy: SuiteCiDeliveryPolicy = { scope: f.scope, revision: "e".repeat(40), pilotVerified: false, fullBaselineStatus: "held",
    changedServiceIds: ["web"], runners: inventory.manifest.suites.map(s => ({ suiteId: s.id, runner: s.runner })), compatibility: [] };
  let badResult = false, malformedResult = false;
  const ci: SuitePlanCiAdapters = {
    readApproval: async () => approval,
    readPolicy: async () => policy,
    attest: async () => ({ observedAt: new Date(time).toISOString(), expiresAt: new Date(time + 60000).toISOString(), ready: true, environment }),
    transport: {
      dispatch: async value => { sends++; request = value; },
      readResult: async value => {
        reads++;
        if (malformedResult) return "synthetic-sensitive-provider-response";
        return JSON.stringify({ schemaVersion: 1, requestId: value.requestId, attempt: value.attempt, runId: "12345", runAttempt: 1,
          artifactUrl: `https://github.com/${badResult ? "other/repo" : f.scope.repository}/actions/runs/12345`,
          before: value.environment, after: value.environment,
          outcomes: value.suiteIds.map(suiteId => ({ suiteId, status: "passed", tests: 1, skipped: 0, durationMs: 1, detail: "Synthetic callback fixture only" })) });
      }
    }
  };
  const bridge = createSuitePlanBridge({ ...context, ci, now: () => time });
  const approve = async (attempt: number) => { approval = { planId: plan.id, identity: plan.identity, pullRequestNumber: f.request.pr,
    policyDigest: await planningDigest(policy), environment, attempt,
    approvedAt: new Date(time).toISOString(), expiresAt: new Date(time + 120000).toISOString() }; };
  assert.deepEqual(await bridge.dispatch(plan.id, f.request.pr), { status: "blocked", blockers: ["ci_execution_approval_missing"] });
  await approve(1);
  const held = await bridge.dispatch(plan.id, f.request.pr);
  assert.equal(held.status, "blocked"); assert.equal(sends, 0);
  policy = { ...policy, pilotVerified: true, fullBaselineStatus: "verified" }; await approve(1);
  assert.equal((await bridge.dispatch(plan.id, f.request.pr)).status, "rejected", "blocked attempt cannot be silently reactivated");
  await approve(2);
  const deliveries = await Promise.all([bridge.dispatch(plan.id, f.request.pr), bridge.dispatch(plan.id, f.request.pr)]);
  assert.deepEqual(deliveries.map(s => s.status).sort(), ["delivered", "duplicate"]); assert.equal(sends, 1); assert.ok(request);
  const changedPolicy = await suiteCiReadiness(request, inventory, { ...policy, changedServiceIds: ["api"] },
    { observedAt: new Date(time).toISOString(), expiresAt: new Date(time + 60000).toISOString(), ready: true, environment }, time);
  assert.ok(changedPolicy.includes("ci_delivery_policy_changed"), "same revision cannot conceal policy mutation");
  assert.deepEqual(request.suiteIds, plan.observationSuiteIds); assert.equal(request.deliveryPolicyDigest, await planningDigest(policy));
  assert.equal((await bridge.collect(plan.id, f.request.pr + 1, request.requestId)).status, "not_found"); assert.equal(reads, 0);
  const receipt = await bridge.collect(plan.id, f.request.pr, request.requestId); assert.equal(receipt.status, "recorded");
  assert.equal((await bridge.collect(plan.id, f.request.pr, request.requestId)).status, "duplicate");
  badResult = true;
  assert.equal((await bridge.collect(plan.id, f.request.pr, request.requestId)).status, "rejected");
  badResult = false; malformedResult = true;
  assert.deepEqual(await bridge.collect(plan.id, f.request.pr, request.requestId), { status: "rejected", reason: "ci_evidence_invalid" });
  malformedResult = false;
  const report = await bridge.ciReport(f.request.pr); assert.ok("hasMore" in report);
  assert.equal(report.attempts.find(a => a.request.requestId === request!.requestId)?.status, "passed", "synthetic evidence projects only inside explicit synthetic authorization");
  const historicalReport = await disabled.ciReport(f.request.pr);
  const historicalAttempt = historicalReport.attempts.find(a => a.request.requestId === request!.requestId);
  assert.equal(historicalAttempt?.status, "blocked", "unconfigured adapters cannot project current success");
  assert.equal(historicalAttempt?.receipt?.suites[0]?.reportedStatus, "passed", "unconfigured adapters preserve historical receipts");
  assert.ok(historicalAttempt?.evidenceDigest);
  environment = { ...environment, deploymentId: "changed-deployment" };
  const changed = await bridge.ciReport(f.request.pr);
  assert.equal(changed.attempts.find(a => a.request.requestId === request!.requestId)?.status, "invalidated");
  head = "b".repeat(40);
  assert.equal((await bridge.freshness(plan.id, f.request.pr)).status, "superseded");
  assert.equal((await bridge.reportPlans(f.request.pr))[0]?.freshness, "superseded");
  assert.equal((await bridge.ciReport(f.request.pr)).attempts.find(a => a.request.requestId === request!.requestId)?.status, "superseded");
  head = f.request.candidate;
  f.setEvidence({ ...f.source, acceptanceSources: [{ source: "synthetic:pr-body", text: "Changed acceptance criteria" }] });
  assert.equal((await bridge.freshness(plan.id, f.request.pr)).status, "superseded");
  assert.equal((await bridge.save(savedInput)).status, "superseded");
  f.setEvidence(f.source);
  f.setPolicy(JSON.stringify({ ...f.policy, revision: "c".repeat(40) }));
  assert.equal((await bridge.freshness(plan.id, f.request.pr)).status, "superseded");
  f.setPolicy(JSON.stringify(f.policy));
  time += 300000;
  assert.equal((await bridge.dispatch(plan.id, f.request.pr)).status, "blocked"); assert.equal(sends, 1);
  await f.catalog.updateWorkflow(f.workflow.id, { requestId: "bridge-new-expectation", expectedVersion: 1, expectedResult: "Changed saved expectation" });
  assert.equal((await disabled.freshness(plan.id, f.request.pr)).status, "superseded");
  assert.equal((await disabled.save(savedInput)).status, "superseded");
  const historical = await disabled.plans.read(plan.id, f.request.pr); assert.ok(historical);
  assert.equal(historical.plan.exactDefinitions[0].definitionId, f.workflow.definitionId, "stored plans never substitute the new definition");
  const snapshot = await disabled.plans.read(plan.id, f.request.pr); assert.ok(snapshot);
  await store.batch([{ sql: "UPDATE suite_plans SET plan_json=? WHERE workspace_id=? AND repository=? AND product_id=? AND plan_id=?", values: [JSON.stringify({ ...snapshot.plan, modelVersion: "tampered" }), f.scope.workspaceId, f.scope.repository, f.scope.productId, plan.id] }]);
  await assert.rejects(disabled.plans.read(plan.id, f.request.pr), /integrity/);
  await store.batch([{ sql: "UPDATE suite_plans SET plan_json=? WHERE workspace_id=? AND repository=? AND product_id=? AND plan_id=?", values: [JSON.stringify(snapshot.plan), f.scope.workspaceId, f.scope.repository, f.scope.productId, plan.id] }]);
  return { ...f, bridge: disabled, plan, submission: savedInput };
}
