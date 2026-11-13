import assert from "node:assert/strict";
import { correlateSuiteCiResult, suiteCiRequestId, parseSuiteCiArtifact, prepareSuiteCiHandoff } from "./suite-ci.js";
import { suiteCiRequestSchema, suiteCiResultSchema, type SuiteCiRequest, type SuiteCiResult, type SuiteCiEnvironment } from "../../shared/suite-ci.js";
import { planSuites } from "./suite-planning.js";

// Artifact fixtures exercise the offline verifier only. No real runner/catalog readiness is implied.
const sha = "a".repeat(40), digest = "b".repeat(64);
const scope = { workspaceId: "synthetic", repository: "example/synthetic", productId: "11111111-1111-4111-8111-111111111111" };
const environment: SuiteCiEnvironment = { origin: "https://synthetic.example.com", deploymentId: "synthetic-deployment", services: [{ service: "frontend", repository: scope.repository, revision: sha, servedCommit: sha, source: "candidate" }, { service: "api", repository: "example/api", revision: "c".repeat(40), servedCommit: "c".repeat(40), source: "compatible-baseline" }], fixtures: [{ id: "isolated", version: "v1" }] };
const body: Omit<SuiteCiRequest, "requestId"> = {
  schemaVersion: 1, planId: digest, identity: { scope, candidate: { headCommit: sha, baseCommit: "c".repeat(40) },
    inventory: { candidateCommit: sha, manifestPath: ".bugspray/suites.json", manifestDigest: digest },
    inventoryId: digest, inputDigest: digest, policyDigest: digest },
  pullRequestNumber: 1, trustedAdapterRevision: "d".repeat(40), attempt: 1, mode: "observation",
  suiteIds: ["smoke", "unchanged"], selectedSuiteIds: ["smoke"], environment, canSkip: false, canAutoMerge: false
};
const request = { ...body, requestId: await suiteCiRequestId(body) };
const result: SuiteCiResult = { schemaVersion: 1, requestId: request.requestId, attempt: 1, runId: "123", runAttempt: 1,
  artifactUrl: "https://github.com/example/synthetic/actions/runs/123", before: environment, after: environment,
  outcomes: body.suiteIds.map(suiteId => ({ suiteId, status: "passed", tests: 1, skipped: 0, durationMs: 20, detail: "Synthetic artifact check" })) };
const current = { identity: body.identity, pullRequestNumber: 1, planId: digest, requestId: request.requestId,
  environment, trustedAdapterRevision: body.trustedAdapterRevision, observationSuiteIds: body.suiteIds, requiredSuiteIds: ["smoke"] };
const check = (r: unknown = result, c = current, req: unknown = request, previousResult?: string) => correlateSuiteCiResult({ request: JSON.stringify(req), result: JSON.stringify(r), current: c, previousResult });
assert.equal((await check()).status, "passed");
assert.equal((await check({ ...result, outcomes: [] })).status, "partial");
assert.equal((await check({ ...result, outcomes: [result.outcomes[0]] })).status, "passed", "unselected suites need not execute");
assert.deepEqual((await check({ ...result, outcomes: [result.outcomes[1]] }) as { missingSuiteIds: string[] }).missingSuiteIds, ["smoke"], "selected suites must execute");
for (const status of ["failed", "blocked"] as const) assert.equal((await check({ ...result, outcomes: [{ ...result.outcomes[0], status }] })).status, status);
assert.equal((await check(result, { ...current, identity: { ...body.identity, candidate: { ...body.identity.candidate, headCommit: "e".repeat(40) } } })).status, "superseded");
assert.equal((await check({ ...result, requestId: "e".repeat(64) }, { ...current, requestId: "f".repeat(64) })).status, "rejected", "stale state cannot admit another request's result");
assert.equal((await check(result, { ...current, planId: "e".repeat(64) })).status, "superseded");
assert.equal((await check(result, { ...current, identity: { ...body.identity, inventoryId: "e".repeat(64) } })).status, "superseded");
assert.equal((await check(result, { ...current, identity: { ...body.identity, scope: { ...scope, workspaceId: "other" } } })).status, "rejected");
assert.equal((await check(result, { ...current, identity: { ...body.identity, scope: { ...scope, productId: "22222222-2222-4222-8222-222222222222" } } })).status, "rejected");
assert.equal((await check(result, { ...current, pullRequestNumber: 2 })).status, "rejected");
assert.equal((await check(result, { ...current, trustedAdapterRevision: sha })).status, "rejected");
assert.equal((await check(result, { ...current, requiredSuiteIds: ["unchanged"] })).status, "rejected");
assert.equal((await check(result, { ...current, observationSuiteIds: [...body.suiteIds, "missing"] })).status, "rejected");
assert.equal((await check(result, { ...current, environment: { ...environment, origin: "https://other.example.com" } })).status, "invalidated");
for (const changed of [
  { ...environment, deploymentId: "replacement" },
  { ...environment, services: environment.services.slice(0, 1) },
  { ...environment, services: [{ ...environment.services[0], revision: "e".repeat(40) }, environment.services[1]] },
  { ...environment, fixtures: [{ id: "isolated", version: "v2" }] },
  { ...environment, origin: "https://wrong.example.com" }
]) {
  assert.equal((await check({ ...result, before: changed })).status, "blocked");
  assert.equal((await check({ ...result, after: changed })).status, "invalidated");
}
assert.equal((await check(result, current, request, JSON.stringify(result))).status, "duplicate");
assert.equal((await check(result, current, request, JSON.stringify({ ...result, outcomes: [] }))).status, "rejected");
assert.equal((await check({ ...result, requestId: "e".repeat(64) })).status, "rejected");
assert.equal((await check({ ...result, attempt: 2 })).status, "rejected");
assert.equal((await check(result, current, { ...request, suiteIds: ["smoke"] })).status, "rejected");
for (const artifactUrl of ["https://evil.example.com/trace", "https://github.com/other/repo/actions/runs/123", "https://github.com/example/synthetic/actions/runs/124", "https://github.com/example/synthetic/actions/runs/123?token=secret"]) assert.equal((await check({ ...result, artifactUrl })).status, "rejected");
assert.equal((await check({ ...result, outcomes: [{ ...result.outcomes[0], suiteId: "invented" }] })).status, "rejected");
for (const value of [{ ...request, command: "arbitrary" }, { ...request, canSkip: true }, { ...request, suiteIds: [] }, { ...request, suiteIds: Array(101).fill("smoke") }, { ...request, attempt: 4 }]) assert.throws(() => parseSuiteCiArtifact(suiteCiRequestSchema, JSON.stringify(value)));
for (const outcomes of [[result.outcomes[0], result.outcomes[0]], [{ ...result.outcomes[0], tests: 0 }], [{ ...result.outcomes[0], skipped: 1 }]]) assert.throws(() => parseSuiteCiArtifact(suiteCiResultSchema, JSON.stringify({ ...result, outcomes })));
assert.throws(() => parseSuiteCiArtifact(suiteCiRequestSchema, " ".repeat(256 * 1024 + 1)));
assert.throws(() => parseSuiteCiArtifact(suiteCiRequestSchema, "{"));
const reordered = { ...body, suiteIds: [...body.suiteIds].reverse(), environment: { ...environment, services: [...environment.services].reverse() } };
assert.equal(await suiteCiRequestId(reordered), request.requestId);
assert.notEqual(await suiteCiRequestId({ ...body, attempt: 2 }), request.requestId, "retry has separate correlation");

const retryBody = { ...body, attempt: 2 };
const retry = { ...retryBody, requestId: await suiteCiRequestId(retryBody) };
const retryCurrent = { ...current, requestId: retry.requestId };
assert.equal((await check(result, retryCurrent)).status, "superseded", "old attempt cannot satisfy an active retry");
assert.equal((await check({ ...result, requestId: retry.requestId, attempt: 2 }, retryCurrent, retry)).status, "passed", "new workflow run can retain GitHub run attempt 1");
for (const identity of [
  { ...body.identity, inputDigest: "e".repeat(64) },
  { ...body.identity, policyDigest: "e".repeat(64) },
  { ...body.identity, inventory: { ...body.identity.inventory, manifestPath: ".bugspray/other.json" } },
  { ...body.identity, candidate: { ...body.identity.candidate, baseCommit: "e".repeat(40) } }
]) assert.equal((await check(result, { ...current, identity })).status, "superseded");


for (const services of [
  environment.services.map(s => ({ ...s, source: "compatible-baseline" as const })),
  environment.services.map(s => ({ ...s, servedCommit: "e".repeat(40) })),
  environment.services.map(s => ({ ...s, repository: "example/other" }))
]) {
  const changedBody = { ...body, environment: { ...environment, services } };
  const changedRequest = { ...changedBody, requestId: await suiteCiRequestId(changedBody) };
  assert.equal((await check({ ...result, requestId: changedRequest.requestId },
    { ...current, requestId: changedRequest.requestId, environment: changedBody.environment }, changedRequest)).status, "rejected");
}

// Exercise the real merged planner, never an invented dispatchable-plan fixture.
const plan = await planSuites({ input: { schemaVersion: 1, version: "synthetic", scope, candidate: body.identity.candidate,
  inventory: body.identity.inventory, inventoryId: digest, changes: [], acceptanceCriteria: [], uncertainties: [], evidence: [], exactDefinitions: [], budgets: { planningTokens: 1, explorationSeconds: 0 } },
  policy: { schemaVersion: 1, version: "synthetic", revision: sha, scope, smokeSuiteIds: ["smoke"], dependencySuiteIds: [], fallbackSuiteIds: ["smoke"] },
  readInventory: async () => { throw new Error("unavailable"); }, planner: { status: "unavailable" } });
assert.equal(prepareSuiteCiHandoff(plan).status, "blocked"); assert.equal(prepareSuiteCiHandoff(plan).request, null);
assert.ok(prepareSuiteCiHandoff(plan).blockers.includes("catalog_resolution_pending_syn_1427"));
console.log("suite CI offline artifact checks passed; live dispatch and real pilot remain blocked");
