import { suiteCiRequestId } from "./suite-ci.js";
import { DatabaseSync } from "node:sqlite";
import { initializeSuiteRegistry, createSqliteSuiteRegistryStore } from "./suite-registry-sqlite.js";
import { initializeSuiteCiDelivery } from "./suite-ci-delivery-sqlite.js";
import { checkSuiteCiDelivery } from "./suite-ci-delivery-contract.js";
import assert from "node:assert/strict";
import { mock } from "node:test";
import { recordsPilotFixture } from "./records-pilot-fixture.js";
import { createSuiteRegistry } from "./suite-registry.js";
import { createSuiteCiDelivery } from "./suite-ci-delivery.js";
const db = new DatabaseSync(":memory:");
try {
  initializeSuiteRegistry(db); initializeSuiteCiDelivery(db); initializeSuiteCiDelivery(db);
  const store = createSqliteSuiteRegistryStore(db);
  await checkSuiteCiDelivery(store);
  // Virtual time exercises real delivery/receipt storage with synthetic provider boundaries.
  const f = await recordsPilotFixture(); let request = f.request; let dispatched = 0;
  const registry = createSuiteRegistry(store, { scope: f.scope, canImport: true });
  await registry.importManifest(f.input.inventory, JSON.stringify(f.inventory.manifest));
  let delay: { kind: string; ms: number; started: () => void; skip?: number } | null = null;
  async function pause(kind: string) {
    if (delay?.kind !== kind) return;
    if (delay.skip) { delay.skip--; return; }
    const value = delay; delay = null; value.started();
    await new Promise<void>(resolve => setTimeout(resolve, value.ms));
  }
  const inventoryReads: Promise<unknown>[] = [];
  const makeService = (composed = false) => createSuiteCiDelivery({ providerTiming: composed ? "composed-standing/v2" : undefined, scope: f.scope, store, now: () => f.time,
    readInventory: binding => { const pending=registry.read(binding);inventoryReads.push(pending);return pending; },
    readCurrent: async () => { await pause("current"); return { status: "available", current: {
      ...request, observationSuiteIds: request.suiteIds, requiredSuiteIds: ["syncly-smoke"]
    } }; },
    readPolicy: async () => { await pause("policy"); return f.control.policy; },
    attest: async () => { await pause("attest"); return { observedAt: new Date(f.time).toISOString(), expiresAt: new Date(f.time + 60000).toISOString(), ready: true, environment: request.environment }; },
    transport: { dispatch: async (_request, signal) => { await pause("dispatch"); signal.throwIfAborted(); dispatched++; }, readResult: async () => {
      await pause("result"); return JSON.stringify({ schemaVersion: 1, requestId: request.requestId, attempt: 1, runId: "123", runAttempt: 1,
        artifactUrl: `https://github.com/${f.scope.repository}/actions/runs/123`, before: request.environment, after: request.environment,
        outcomes: request.suiteIds.map(suiteId => ({ suiteId, status: "passed", tests: 1, skipped: 0, durationMs: 1, detail: "Synthetic timed provider only" })) });
    } }
  });
  const service = makeService();
  assert.equal((await service.dispatch(JSON.stringify(request))).status, "delivered");
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    async function delayed<T>(kind: string, ms: number, operation: () => Promise<T>, skip = 0) {
      let started!: () => void; const ready = new Promise<void>(resolve => { started = resolve; });
      delay = { kind, ms, started, skip }; const pending = operation();
      await ready; await Promise.all(inventoryReads); await new Promise<void>(resolve=>setImmediate(resolve)); mock.timers.tick(ms); return pending;
    }
    assert.equal((await delayed("current", 16000, () => service.collect(request.requestId))).status, "recorded", "compound current validation can exceed one leaf-read budget");
    assert.equal((await delayed("current", 16000, () => service.report(request.pullRequestNumber))).attempts[0].status, "passed");
    assert.deepEqual(await delayed("current", 46000, () => service.collect(request.requestId)), { status: "blocked", blockers: ["ci_current_state_unavailable"] }, "compound validation remains bounded");
    assert.deepEqual(await delayed("result", 16000, () => service.collect(request.requestId)), { status: "blocked", blockers: ["ci_evidence_unavailable"] }, "individual provider reads retain their shorter deadline");
    assert.equal((await service.report(request.pullRequestNumber)).attempts[0].receipt?.status, "passed", "timeouts preserve the recorded receipt");
    {
      // A result artifact GitHub is still finalizing (or a GitHub 5xx) leaves the attempt pending; a refusal still blocks.
      const original = service; let failure = "records_artifact_not_ready";
      const flaky = createSuiteCiDelivery({ scope: f.scope, store, now: () => f.time, readInventory: binding => registry.read(binding),
        readCurrent: async () => ({ status: "available", current: { ...request, observationSuiteIds: request.suiteIds, requiredSuiteIds: ["syncly-smoke"] } }),
        readPolicy: async () => f.control.policy,
        attest: async () => ({ observedAt: new Date(f.time).toISOString(), expiresAt: new Date(f.time + 60000).toISOString(), ready: true, environment: request.environment }),
        transport: { dispatch: async () => {}, readResult: async () => { throw new Error(failure); } } });
      assert.deepEqual(await flaky.collect(request.requestId), { status: "pending" }, "an unfinished artifact is retried");
      failure = "records_github_http_502"; assert.deepEqual(await flaky.collect(request.requestId), { status: "pending" }, "a GitHub 5xx is retried");
      failure = "records_github_http_404"; assert.deepEqual(await flaky.collect(request.requestId), { status: "blocked", blockers: ["ci_evidence_unavailable"] }, "a refusal still blocks");
      void original;
    }

    const automatic = makeService(true);
    let planCounter = 100;
    async function fresh() {
      const {requestId:_old,...body}=f.request;
      const next={...body,planId:(++planCounter).toString(16).padStart(64,"0")};
      request={...next,requestId:await suiteCiRequestId(next)};
    }
    for (const kind of ["policy","attest"]) {
      await fresh();
      assert.deepEqual(await delayed(kind,16000,()=>automatic.dispatch(JSON.stringify(request)),1),{status:"delivered",requestId:request.requestId},"second composed readiness may exceed 15 seconds");
    }
    await fresh();assert.equal((await delayed("dispatch",31000,()=>automatic.dispatch(JSON.stringify(request)))).status,"delivered","standing verification and broker exchange may exceed former 15/30-second wrappers");
    assert.equal((await delayed("result",16000,()=>automatic.collect(request.requestId))).status,"recorded","composed authenticated result verification may exceed one leaf budget");
    await fresh();const beforePreflight=dispatched;
    assert.deepEqual(await delayed("policy",46000,()=>automatic.dispatch(JSON.stringify(request)),1),{status:"blocked",blockers:["ci_preflight_unavailable"]});
    assert.equal(dispatched,beforePreflight,"expired preflight never invokes transport");
    assert.equal((await automatic.dispatch(JSON.stringify(request))).status,"duplicate","blocked reservation is never reclaimed");
    assert.equal(dispatched,beforePreflight);
    await fresh();const beforeUnknown=dispatched;
    assert.equal((await delayed("dispatch",106000,()=>automatic.dispatch(JSON.stringify(request)))).status,"delivery_unknown");
    assert.equal(dispatched,beforeUnknown,"caller cancellation is checked before an actual dispatch");
    assert.equal((await automatic.dispatch(JSON.stringify(request))).status,"duplicate","unknown delivery must never resend");
    assert.equal(dispatched,beforeUnknown);
  } finally { mock.timers.reset(); }
  console.log("Suite CI timing: delayed current validation, retained provider limits and durable receipts passed");
}
finally { db.close(); }
