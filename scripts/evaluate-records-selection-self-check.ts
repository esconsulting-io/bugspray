import assert from "node:assert/strict";
import { recordsPilotFixture } from "../apps/server/src/records-pilot-fixture.js";
import { suiteCiRequestId, suiteCiValueDigest } from "../apps/server/src/suite-ci.js";
import { planSuites, planningDigest, suitePlanningIdentity } from "../apps/server/src/suite-planning.js";
import { evaluateRecordsSelection } from "./evaluate-records-selection.js";

// Synthetic metric/identity checks only. Never evidence of model recall or browser execution.
const f = await recordsPilotFixture();
const input = { ...f.input, uncertainties: ["unknown_impact"], evidence: [{ id: "synthetic", summary: "Synthetic unit input" }] };
const proposal = { schemaVersion: 1, identity: await suitePlanningIdentity(input, f.planningPolicy), modelVersion: "synthetic-only", promptVersion: "synthetic-only",
  selections: [{ suiteId: "syncly-smoke", reason: "Synthetic", evidenceIds: ["synthetic"] }], advisoryScenarios: [], missingCoverage: [] };
const plan = await planSuites({ input, policy: f.planningPolicy, readInventory: async () => f.inventory, readCatalog: async () => input.catalog, planner: { status: "available", output: proposal } });
const { requestId: _oldId, ...oldRequest } = f.request;
const requestBody = { ...oldRequest, planId: plan.id, identity: plan.identity };
const request = { ...requestBody, requestId: await suiteCiRequestId(requestBody) };
const planning = { plan, proposal, diagnostics: [] };
const result = { schemaVersion: 1, requestId: request.requestId, attempt: 1, runId: "30", runAttempt: 1,
  artifactUrl: "https://github.com/SynclyUS/snc-spa/actions/runs/30/attempts/1", before: f.request.environment, after: f.request.environment,
  outcomes: f.request.suiteIds.map(suiteId => ({ suiteId, status: suiteId === "records-private-view" ? "failed" : "passed", tests: 1, skipped: 0, durationMs: 10, detail: "Synthetic only" })) };
const cases = { frozenBeforeModelEvaluation: true, cases: [{ id: "synthetic-bug", candidate: f.input.candidate.headCommit, kind: "historical_revision", classification: "verified_bug", severity: "medium", detectingSuiteIds: ["records-private-view"] }] };
const adjudication = { caseId: "synthetic-bug", kind: "historical_revision", candidate: f.input.candidate.headCommit, frozenCasesDigest: await suiteCiValueDigest(cases), coverageGaps: [],
  failures: [{ suiteId: "records-private-view", cause: "verified_bug", severity: "medium", evidence: "Synthetic assertion" }] };
const args = { planning, receipt: { request, result }, cases, adjudication };
const assessed = await evaluateRecordsSelection(args);
assert.equal(assessed.rawModelRecall, 0);
assert.equal(assessed.modelWithMandatoryRecall, 0);
assert.equal(assessed.effectiveRecall, 1, "Fallback success must not become model success");
assert.equal(assessed.measurements.costUsd, null);
assert.equal(assessed.measuredSavingsMs, null);
assert.deepEqual(assessed.rawModelMisses, ["records-private-view"]);
assert.equal(assessed.fullSuiteSummedDurationMs, 30);
for (const change of [
  (a: typeof args) => { a.planning.plan.gaps.push("tampered"); },
  (a: typeof args) => { a.adjudication.failures[0].severity = "high"; },
  (a: typeof args) => { a.receipt.result.outcomes.pop(); },
  (a: typeof args) => { a.receipt.result.after = { ...a.receipt.result.after, deploymentId: "changed" }; },
  (a: typeof args) => { a.receipt.request.identity.candidate.headCommit = "f".repeat(40); },
  (a: typeof args) => { a.receipt.result.outcomes[0].skipped = 1; },
  (a: typeof args) => { a.planning.proposal.identity.inputDigest = "f".repeat(64); },
  (a: typeof args) => { a.adjudication.frozenCasesDigest = "0".repeat(64); },
]) {
  const changed = structuredClone(args); change(changed);
  await assert.rejects(evaluateRecordsSelection(changed));
}
const alteredIdentity = structuredClone(args);
alteredIdentity.planning.plan.identity.inputDigest = "f".repeat(64);
const { id: _alteredId, ...alteredBody } = alteredIdentity.planning.plan;
alteredIdentity.planning.plan.id = await planningDigest(alteredBody);
await assert.rejects(evaluateRecordsSelection(alteredIdentity), /Derived planning identity mismatch/);
const unclassified = structuredClone(args);
unclassified.cases.cases[0].detectingSuiteIds = [];
unclassified.cases.cases[0].classification = "unclassified";
unclassified.adjudication.frozenCasesDigest = await suiteCiValueDigest(unclassified.cases);
unclassified.adjudication.failures = [];
const unknown = await evaluateRecordsSelection(unclassified);
assert.equal(unknown.comparable, false);
assert.equal(unknown.rawModelRecall, null);
const green = structuredClone(unclassified);
green.receipt.result.outcomes.forEach(o => { o.status = "passed"; });
const noBug = await evaluateRecordsSelection(green);
assert.equal(noBug.comparable, true);
assert.equal(noBug.rawModelRecall, null, "All-green cases have no recall denominator");
const historical = {
  evidenceKind: "controlled_browser_rehearsal_not_bugspray_receipt", candidate: f.input.candidate.headCommit,
  manifestDigest: plan.identity.inventory.manifestDigest, apiCandidate: f.control.declaration.apiCandidate,
  mode: "observation", canSkip: false, canAutoMerge: false, fullObservationSuiteIds: plan.observationSuiteIds, blockers: [],
  baseline: { candidate: f.input.candidate.headCommit, status: "verified" },
  publicationBefore: f.control.preview.publication, publicationAfter: f.control.preview.publication,
  environmentBefore: f.control.preview.api, environmentAfter: f.control.preview.api,
  suites: result.outcomes.map(o => ({ id: o.suiteId, status: o.status, testsExecuted: 1, testsSkipped: 0 })),
};
const local = await evaluateRecordsSelection({ planning, historicalObservation: historical, cases, adjudication });
assert.equal(local.rawModelRecall, 0);
assert.equal(local.effectiveRecall, 1);
assert.equal(local.runId, null, "Historical local observations cannot become CI receipts");
assert.equal(local.fullSuiteSummedDurationMs, null, "Missing durations stay unknown");
await assert.rejects(evaluateRecordsSelection({ planning, historicalObservation: { ...historical, manifestDigest: "0".repeat(64) }, cases, adjudication }));
await assert.rejects(evaluateRecordsSelection({ ...args, historicalObservation: historical }));
console.log("Synthetic evaluation checks passed: raw/effective recall, no all-green denominator, frozen truth, exact identity/environment, complete inventory, zero skips and historical-local evidence separation.");
