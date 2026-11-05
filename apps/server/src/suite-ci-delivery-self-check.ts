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
  const f = await recordsPilotFixture(), request = f.request;
  const registry = createSuiteRegistry(store, { scope: f.scope, canImport: true });
  await registry.importManifest(f.input.inventory, JSON.stringify(f.inventory.manifest));
  let delay: { kind: string; ms: number; started: () => void } | null = null;
  async function pause(kind: string) {
    if (delay?.kind !== kind) return;
    const value = delay; delay = null; value.started();
    await new Promise<void>(resolve => setTimeout(resolve, value.ms));
  }
  const service = createSuiteCiDelivery({ scope: f.scope, store, now: () => f.time, readInventory: registry.read,
    readCurrent: async () => { await pause("current"); return { status: "available", current: {
      ...request, observationSuiteIds: request.suiteIds, requiredSuiteIds: ["syncly-smoke"]
    } }; },
    readPolicy: async () => f.control.policy,
    attest: async () => ({ observedAt: new Date(f.time).toISOString(), expiresAt: new Date(f.time + 60000).toISOString(), ready: true, environment: request.environment }),
    transport: { dispatch: async () => {}, readResult: async () => {
      await pause("result"); return JSON.stringify({ schemaVersion: 1, requestId: request.requestId, attempt: 1, runId: "123", runAttempt: 1,
        artifactUrl: `https://github.com/${f.scope.repository}/actions/runs/123`, before: request.environment, after: request.environment,
        outcomes: request.suiteIds.map(suiteId => ({ suiteId, status: "passed", tests: 1, skipped: 0, durationMs: 1, detail: "Synthetic timed provider only" })) });
    } }
  });
  assert.equal((await service.dispatch(JSON.stringify(request))).status, "delivered");
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    async function delayed<T>(kind: string, ms: number, operation: () => Promise<T>) {
      let started!: () => void; const ready = new Promise<void>(resolve => { started = resolve; });
      delay = { kind, ms, started }; const pending = operation();
      await ready; mock.timers.tick(ms); return pending;
    }
    assert.equal((await delayed("current", 16000, () => service.collect(request.requestId))).status, "recorded", "compound current validation can exceed one leaf-read budget");
    assert.equal((await delayed("current", 16000, () => service.report(request.pullRequestNumber))).attempts[0].status, "passed");
    assert.deepEqual(await delayed("current", 46000, () => service.collect(request.requestId)), { status: "blocked", blockers: ["ci_current_state_unavailable"] }, "compound validation remains bounded");
    assert.deepEqual(await delayed("result", 16000, () => service.collect(request.requestId)), { status: "blocked", blockers: ["ci_evidence_unavailable"] }, "individual provider reads retain their shorter deadline");
    assert.equal((await service.report(request.pullRequestNumber)).attempts[0].receipt?.status, "passed", "timeouts preserve the recorded receipt");
  } finally { mock.timers.reset(); }
  console.log("Suite CI timing: delayed current validation, retained provider limits and durable receipts passed");
}
finally { db.close(); }
