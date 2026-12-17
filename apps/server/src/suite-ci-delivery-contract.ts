import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { SuiteRegistryStore } from "./suite-registry-store.js";
import { createSuiteRegistry, registryDigest } from "./suite-registry.js";
import { createSuiteCiDelivery, type SuiteCiActive } from "./suite-ci-delivery.js";
import { prepareSuiteCiHandoff, suiteCiRequestId, type SuiteCiCurrent } from "./suite-ci.js";
import { planSuites } from "./suite-planning.js";
import { suiteCiReadiness } from "./suite-ci-readiness.js";
import type { SuiteCiRequest, SuiteCiResult } from "../../shared/suite-ci.js";
import type { SuiteCiDeliveryPolicy } from "../../shared/suite-ci-delivery.js";

export async function checkSuiteCiDelivery(store: SuiteRegistryStore) {
  const scope = { workspaceId: "synthetic-ci", repository: "example/synthetic-app", productId: "11111111-1111-4111-8111-111111111111" };
  const sha = "a".repeat(40), digest = "b".repeat(64), now = Date.parse("2026-11-03T14:00:00Z");
  const registry = createSuiteRegistry(store, { scope, canImport: true });
  const manifest = readFileSync(new URL("../../../docs/examples/suite-manifest.v1.json", import.meta.url), "utf8");
  const binding = { candidateCommit: sha, manifestPath: ".bugspray/suites.json", manifestDigest: await registryDigest(manifest) };
  const inventory = await registry.importManifest(binding, manifest);
  const input = { schemaVersion: 1, version: "synthetic", scope, candidate: { baseCommit: "c".repeat(40), headCommit: sha }, inventory: binding, inventoryId: inventory.id, changes: [], acceptanceCriteria: [], uncertainties: [], evidence: [], exactDefinitions: [], budgets: { planningTokens: 1, explorationSeconds: 0 } };
  const planPolicy = { schemaVersion: 1, version: "synthetic", revision: sha, scope, smokeSuiteIds: ["navigation"], dependencySuiteIds: [], fallbackSuiteIds: ["navigation"] };
  const plan = await planSuites({ input, policy: planPolicy, readInventory: registry.read, planner: { status: "unavailable" } });
  const handoff = prepareSuiteCiHandoff(plan);
  let counter = 0, dispatched = 0, reads = 0, failDelivery = false, onDispatch = () => {}, onRead = () => {};
  let policy: SuiteCiDeliveryPolicy = { scope, revision: sha, pilotVerified: true, fullBaselineStatus: "verified", changedServiceIds: ["web"],
    runners: inventory.manifest.suites.map(s => ({ suiteId: s.id, runner: s.runner })), compatibility: [{ service: "api", revision: "c".repeat(40), evidenceDigest: digest }] };
  const body: Omit<SuiteCiRequest, "requestId"> = {
    schemaVersion: 1, planId: digest, identity: { scope, candidate: input.candidate, inventory: binding, inventoryId: inventory.id, inputDigest: digest, policyDigest: digest },
    pullRequestNumber: 7, trustedAdapterRevision: sha, attempt: 1, mode: "observation", suiteIds: inventory.manifest.suites.map(s => s.id), selectedSuiteIds: ["navigation"],
    environment: { origin: "https://synthetic.example.com", deploymentId: "synthetic-deployment", fixtures: [{ id: "saved-views", version: "v1" }], services: [
      { service: "web", repository: scope.repository, revision: sha, servedCommit: sha, source: "candidate" },
      { service: "api", repository: "example/api", revision: "c".repeat(40), servedCommit: "c".repeat(40), source: "compatible-baseline" }
    ] }, canSkip: false, canAutoMerge: false
  };
  let request = { ...body, requestId: await suiteCiRequestId(body) };
  const current = (): SuiteCiCurrent => ({ requestId: request.requestId, planId: request.planId, identity: request.identity, pullRequestNumber: 7, environment: request.environment,
    trustedAdapterRevision: sha, observationSuiteIds: request.suiteIds, requiredSuiteIds: ["navigation"] });
  let active: SuiteCiActive = handoff;
  let attest = { observedAt: new Date(now).toISOString(), expiresAt: new Date(now + 60000).toISOString(), ready: true, environment: request.environment };
  let resultJson: string | null = null;
  const context = { scope, store, readInventory: registry.read, now: () => now, readPolicy: async () => policy,
    readCurrent: async () => { reads++; onRead(); return active; }, attest: async () => attest,
    transport: { dispatch: async () => { dispatched++; onDispatch(); if (failDelivery) throw new Error("synthetic ambiguous delivery; secret must not escape"); }, readResult: async () => { onDispatch = () => {}; return resultJson; } } };
  const service = createSuiteCiDelivery(context);
  const send = () => service.dispatch(JSON.stringify(request));
  assert.equal((await send()).status, "blocked"); assert.equal(dispatched, 0, "actual merged planner cannot authorize dispatch");
  // Below: already-authorized synthetic CI request fixtures exercise ONLY the independent delivery layer.
  // No fixture changes the real planner status or establishes pilot/model/catalog integration.
  const unavailable = createSuiteCiDelivery({ ...context, readCurrent: async () => { throw new Error("secret provider failure"); } });
  assert.equal((await unavailable.dispatch(JSON.stringify(request))).status, "blocked");
  active = { status: "available", current: current() };
  policy.fullBaselineStatus = "held";
  assert.equal((await send()).status, "blocked"); assert.equal(dispatched, 0, "held baseline cannot activate");
  policy.fullBaselineStatus = "verified"; await fresh(); policy.pilotVerified = false;
  assert.equal((await send()).status, "blocked"); policy.pilotVerified = true;
  for (const changed of [
    { ...attest, ready: false }, { ...attest, observedAt: new Date(now - 61000).toISOString() },
    { ...attest, environment: { ...attest.environment, deploymentId: "wrong" } }
  ]) assert.ok((await suiteCiReadiness(request, inventory, policy, changed, now)).length);
  for (const changed of [{ ...policy, runners: [] }, { ...policy, compatibility: [] }, { ...policy, changedServiceIds: ["api"] }]) {
    try { assert.ok((await suiteCiReadiness(request, inventory, changed, attest, now)).length); } catch (e) { assert.equal((e as Error).name, "ZodError"); }
  }
  const heldHistory = await service.report(7);
  assert.ok(heldHistory.attempts.some(a => a.deliveryStatus === "blocked" && a.blockers.includes("full_baseline_held")));
  await fresh();
  const same = await Promise.all([send(), send()]);
  assert.equal(same.filter(s => s.status === "delivered").length, 1); assert.equal(same.filter(s => s.status === "duplicate").length, 1); assert.equal(dispatched, 1);
  assert.equal((await createSuiteCiDelivery(context).dispatch(JSON.stringify(request))).status, "duplicate", "new service instance uses durable receipt");
  assert.equal((await service.collect(request.requestId)).status, "pending");
  const result = (): SuiteCiResult => ({ schemaVersion: 1, requestId: request.requestId, attempt: request.attempt, runId: "123", runAttempt: 1,
    artifactUrl: "https://github.com/example/synthetic-app/actions/runs/123", before: request.environment, after: request.environment,
    outcomes: request.suiteIds.map(suiteId => ({ suiteId, status: "passed", tests: 1, skipped: 0, durationMs: 1, detail: "Synthetic result artifact" })) });
  resultJson = JSON.stringify(result());
  const receipts = await Promise.all([service.collect(request.requestId), service.collect(request.requestId)]);
  assert.equal(receipts.filter(r => r.status === "recorded").length, 1); assert.equal(receipts.filter(r => r.status === "duplicate").length, 1);
  assert.equal((await service.report(7)).attempts.find(a => a.request.requestId === request.requestId)?.status, "passed");
  resultJson = JSON.stringify({ ...result(), outcomes: [] }); assert.equal((await service.collect(request.requestId)).status, "rejected");
  policy.fullBaselineStatus = "held"; assert.equal((await service.report(7)).attempts.find(a => a.request.requestId === request.requestId)?.status, "invalidated"); policy.fullBaselineStatus = "verified";
  const older = request;
  async function fresh(attempt = 1, planId = (++counter).toString(16).padStart(64, "0")) {
    const b = { ...body, planId, attempt }; request = { ...b, requestId: await suiteCiRequestId(b) }; active = { status: "available", current: current() }; resultJson = null; return request;
  }
  await fresh(); assert.equal((await service.report(7)).attempts.find(a => a.request.requestId === older.requestId)?.status, "superseded");
  failDelivery = true; assert.equal((await send()).status, "delivery_unknown"); const count = dispatched;
  assert.equal((await send()).status, "duplicate"); assert.equal(dispatched, count, "ambiguous delivery must never be automatically resent");
  failDelivery = false;
  await fresh(2, request.planId); assert.equal((await send()).status, "delivered");
  resultJson = JSON.stringify({ ...result(), outcomes: [result().outcomes[0]] }); await service.collect(request.requestId);
  const partial = (await service.report(7)).attempts.find(a => a.request.requestId === request.requestId)!;
  assert.equal(partial.status, "partial"); assert.ok(partial.receipt?.suites.some(s => s.reportedStatus === "not_run"));
  await fresh(); const until = reads + 2; onRead = () => { if (reads === until) active = { status: "available", current: { ...current(), requestId: "f".repeat(64) } }; };
  const before = dispatched; assert.equal((await send()).status, "superseded"); assert.equal(dispatched, before, "freshness checked after SQL claim"); onRead = () => {};
  await fresh(); onDispatch = () => { active = { status: "available", current: { ...current(), requestId: "f".repeat(64) } }; };
  assert.equal((await send()).status, "superseded"); onDispatch = () => {};
  await fresh(); await send(); resultJson = JSON.stringify({ ...result(), after: { ...request.environment, deploymentId: "replacement" } }); await service.collect(request.requestId);
  assert.equal((await service.report(7)).attempts.find(a => a.request.requestId === request.requestId)?.status, "invalidated");
  await fresh(); await send(); resultJson = JSON.stringify({ ...result(), outcomes: [{ ...result().outcomes[0], status: "failed" }] }); await service.collect(request.requestId);
  assert.equal((await service.report(7)).attempts.find(a => a.request.requestId === request.requestId)?.status, "failed");
  await fresh(); await send();
  const blockedResult = result(); blockedResult.outcomes[0].status = "blocked";
  resultJson = JSON.stringify(blockedResult); await service.collect(request.requestId);
  const mixed = (await service.report(7)).attempts.find(a => a.request.requestId === request.requestId)!;
  assert.equal(mixed.status, "blocked"); assert.ok(mixed.suites.some(s => s.status === "blocked"));
  assert.ok(mixed.suites.some(s => s.status === "passed"), "one blocked suite does not invalidate other correctly bound executions");
  await fresh(); await send(); resultJson = JSON.stringify(result());
  const changeDuringCollection = reads + 2;
  onRead = () => { if (reads === changeDuringCollection) active = { status: "available", current: { ...current(), requestId: "f".repeat(64) } }; };
  await service.collect(request.requestId); onRead = () => {};
  const staleCollected = (await service.report(7)).attempts.find(a => a.request.requestId === request.requestId)!;
  assert.equal(staleCollected.status, "superseded"); assert.ok(staleCollected.suites.every(s => s.status === "superseded"));
  await fresh(); await send(); resultJson = JSON.stringify(result()); await service.collect(request.requestId);
  const changeDuringReport = reads + 2;
  onRead = () => { if (reads === changeDuringReport) active = { status: "available", current: { ...current(), requestId: "f".repeat(64) } }; };
  const staleReport = (await service.report(7)).attempts.find(a => a.request.requestId === request.requestId)!;
  assert.equal(staleReport.status, "superseded"); assert.ok(staleReport.suites.every(s => s.status === "superseded")); onRead = () => {};
  active = { status: "available", current: current() };
  const other = createSuiteCiDelivery({ ...context, scope: { ...scope, workspaceId: "other" } });
  assert.equal((await other.collect(request.requestId)).status, "not_found"); await assert.rejects(other.dispatch(JSON.stringify(request)), /scope_mismatch/);
  const previewReport = await service.report(7);
  const originalReceipt = previewReport.attempts.find(a => a.request.requestId === request.requestId)!.receipt;
  await store.batch([{ sql: "UPDATE suite_ci_deliveries SET receipt_json='{}' WHERE request_id=?", values: [request.requestId] }]);
  await assert.rejects(service.report(7), /corrupt_receipt/);
  await store.batch([{ sql: "UPDATE suite_ci_deliveries SET receipt_json=? WHERE request_id=?", values: [JSON.stringify(originalReceipt), request.requestId] }]);
  await fresh();
  const preflight = { id: crypto.randomUUID(), recordedAt: new Date(now).toISOString(), githubLogin: "developer",
    githubUserId: 42, manifestPath: "ci/checks.toml", manifestDigest: digest, mergedTreeSha: sha };
  const local = createSuiteCiDelivery({ ...context, transport: { ...context.transport, preflight: async () => preflight } });
  const beforePreflight = dispatched;
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await local.dispatch(JSON.stringify(request)), { status: "satisfied_by_receipt", preflight });
  }
  assert.equal(dispatched, beforePreflight);
  assert.equal((await local.collect(request.requestId)).status, "not_found");
  const attempt = (await local.report(7)).attempts.find(a => a.request.requestId === request.requestId)!;
  assert.equal(attempt.deliveryStatus, "satisfied_by_receipt");
  assert.equal(attempt.receipt, null);
  assert.equal(attempt.evidenceDigest, null);
  assert.equal(attempt.status, "not_run");
  console.log("Suite CI delivery SQL contract passed: synthetic provider only, real planner remains blocked");
  return { handoff, report: previewReport };
}
