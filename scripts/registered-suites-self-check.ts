import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { check, leafCommands, REGISTERED_SUITES, result } from "./registered-suites.js";
import { createRegisteredSuitesProvider, directRegisteredSuiteActions, registeredSuiteTarget } from "../apps/server/src/registered-suites.js";
import { registeredSuiteRunUrl } from "../apps/shared/registered-suites.js";
import { FIXTURE_INSTALLATION, fakeGitHub, registeredSuitesFixture } from "../apps/server/src/registered-suites-fixture.js";
import { suiteCiRequestId } from "../apps/server/src/suite-ci.js";
import { planningDigest } from "../apps/server/src/suite-planning.js";

// Bugspray's own registered suites: the manifest, the harness map and package.json never drift apart.
const root = path.resolve(import.meta.dirname, "..");
assert.deepEqual(check(root).suites.map(s => s.id), Object.keys(REGISTERED_SUITES));
assert.ok(leafCommands(REGISTERED_SUITES["automatic-pr"]!, { "test:ci-contract": "tsx a.ts && tsx b.ts" }).length === 2, "A package script expands to its checks");
assert.deepEqual(leafCommands(["pnpm test:x"], { "test:x": "tsx a.ts && pnpm test:y", "test:y": "tsx b.ts" }), ["tsx a.ts", "tsx b.ts"], "Nested scripts expand");
assert.throws(() => leafCommands(["pnpm test:x"], { "test:x": "pnpm test:x" }), /recursive/);
assert.throws(() => leafCommands(["pnpm test:missing"], {}), /Unknown/);

// The envelope Bugspray collects: one outcome per selected suite, a missing report is blocked, never passed.
const f = await registeredSuitesFixture(), github = fakeGitHub(f), restore = github.install();
const reports = mkdtempSync(path.join(tmpdir(), "bugspray-suites-"));
try {
  const provider = createRegisteredSuitesProvider({ policy: f.policy, actions: directRegisteredSuiteActions(f.config, FIXTURE_INSTALLATION, registeredSuiteTarget(f.policy)) });
  const preview = (await provider.preview(42, f.candidate, f.runnerCommit))!;
  const body = { schemaVersion: 1 as const, planId: f.plan.id, identity: f.plan.identity, pullRequestNumber: 42, trustedAdapterRevision: f.runnerCommit, deliveryPolicyDigest: await planningDigest(preview.policy),
    attempt: 1, mode: "observation" as const, suiteIds: [...f.policy.observationSuiteIds], selectedSuiteIds: f.plan.selectedSuites.map(s => s.suiteId), environment: preview.environment, canSkip: false as const, canAutoMerge: false as const };
  const request = { ...body, requestId: await suiteCiRequestId(body) };
  const [first, second] = request.selectedSuiteIds;
  assert.ok(first && second, "The fixture selects two suites");
  mkdirSync(path.join(reports, first), { recursive: true });
  writeFileSync(path.join(reports, first, "summary.json"), JSON.stringify({ tests: 3, failed: [], durationMs: 1200 }));
  const run = { repository: "esconsulting-io/bugspray", runId: "123", runAttempt: 1 };
  let value = result(JSON.stringify(request), reports, run);
  assert.equal(value.requestId, request.requestId);
  assert.deepEqual(value.outcomes.map(o => [o.suiteId, o.status, o.tests]), [[first, "passed", 3], [second, "blocked", 0]]);
  assert.ok(value.before.services.every(s => s.servedCommit === f.candidate), "Runner-local suites serve the candidate");
  assert.equal(value.artifactUrl, "https://github.com/esconsulting-io/bugspray/actions/runs/123/attempts/1", "The result names the exact run attempt the verifier binds");
  assert.equal(value.artifactUrl, registeredSuiteRunUrl(run.repository, 123, 1));
  mkdirSync(path.join(reports, second), { recursive: true });
  writeFileSync(path.join(reports, second, "summary.json"), JSON.stringify({ tests: 2, failed: ["tsx broken.ts"], durationMs: 10 }));
  value = result(JSON.stringify(request), reports, run);
  assert.equal(value.outcomes[1]!.status, "failed"); assert.match(value.outcomes[1]!.detail, /1 of 2 checks failed: tsx broken\.ts/);
  writeFileSync(path.join(reports, first, "summary.json"), JSON.stringify({ tests: 0, failed: [], durationMs: 0 }));
  assert.equal(result(JSON.stringify(request), reports, run).outcomes[0]!.status, "failed", "A suite that ran nothing never passes");
  assert.throws(() => result("{}", reports, run), "An invalid request writes no result");
} finally { restore(); rmSync(reports, { recursive: true, force: true }); }
console.log("Bugspray registered suites: manifest, harness map, script expansion and result envelope passed");
