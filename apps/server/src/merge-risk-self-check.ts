import assert from "node:assert/strict";
import {
  computeMergeRisk,
  DEFAULT_MERGE_RISK_AREA_RULES,
  HIGH_RISK_FLOOR,
  mergeRiskBand,
  mergeRiskEligibility,
  renderMergeRiskCheck,
  type MergeRiskFile,
  type MergeRiskInput,
  type MergeRiskResult,
} from "./merge-risk.js";

const file = (path: string, lines = 20, extra: Partial<MergeRiskFile> = {}): MergeRiskFile => ({
  path,
  status: "modified",
  additions: lines,
  deletions: 0,
  ...extra,
});
const passed = { state: "passed" as const };
const noUncovered = { uncoveredChanges: [] };

function assertTraced(result: MergeRiskResult, label: string) {
  const sum = result.reasons.reduce((total, { points }) => total + points, 0);
  assert.equal(sum, result.score, `${label}: reasons sum to the score`);
  for (let i = 1; i < result.reasons.length; i += 1) {
    assert.ok(result.reasons[i - 1].points >= result.reasons[i].points, `${label}: reasons sorted by points desc`);
  }
  assert.ok(result.score >= 0 && result.score <= 100, `${label}: score in range`);
}

// Docs-only PR: no impact, no score.
const docs = computeMergeRisk({ files: [file("README.md"), file("docs/guide.md"), file("apps/server/src/x.test.ts")], suites: passed, routeImpact: noUncovered });
assert.equal(docs.score, 0, "docs-only PR scores 0");
assert.equal(docs.impact, 0);
assertTraced(docs, "docs");
// An auth-named doc does not inherit the auth area's weight.
assert.equal(computeMergeRisk({ files: [file("docs/auth.md")], suites: passed }).score, 0);
// A self-check named after an area is not the area; the taxonomy still calls it source, so it keeps that weight.
assert.equal(computeMergeRisk({ files: [file("apps/server/src/access-self-check.ts")], suites: { state: "failed" } }).impact, 20);

// A migration keeps its floor with suites passed and full coverage.
const migrationInput: MergeRiskInput = {
  files: [file("migrations/0040_merge_risk.sql")],
  suites: passed,
  routeImpact: noUncovered,
  coverage: [{ path: "migrations/0040_merge_risk.sql", changedLines: 20, coveredChangedLines: 20 }],
};
const migration = computeMergeRisk(migrationInput);
assert.equal(migration.testConfidence, 1, "full coverage gives full confidence");
assert.equal(migration.floor, 50);
assert.equal(migration.score, 50, "migration floor holds however well tested");
assert.ok(migration.reasons.some(({ signal, evidence }) => signal === "floor:migration" && evidence === "migrations/0040_merge_risk.sql"));
assertTraced(migration, "migration");
assert.equal(computeMergeRisk({ ...migrationInput, files: [file("broker-migrations/0004_x.sql")] }).floor, 50, "broker migrations are migrations");
assert.equal(computeMergeRisk({ ...migrationInput, files: [file("apps/server/src/automatic-pr-migration-self-check.ts")] }).floor, 0, "a file merely named after migrations is not one");

// Failed or missing suites raise the score versus passed: test confidence contributes nothing.
const source: MergeRiskInput = { files: [file("apps/web/src/pages/findings.tsx", 120)], suites: passed, routeImpact: noUncovered };
const sourcePassed = computeMergeRisk(source);
const sourceFailed = computeMergeRisk({ ...source, suites: { state: "failed" } });
const sourceMissing = computeMergeRisk({ ...source, suites: { state: "missing" } });
assert.equal(sourcePassed.testConfidence, 0.5, "route reach alone earns ROUTE_REACH_CREDIT, not full credit");
assert.equal(sourcePassed.score, 13, "impact 26 x (1 - 0.5)");
assert.equal(sourceFailed.testConfidence, 0);
assert.ok(sourceFailed.score > sourcePassed.score, "failed suites raise the score");
assert.equal(sourceMissing.score, sourceFailed.score, "missing suites count like failed ones");
assert.ok(sourceFailed.reasons.some(({ signal }) => signal === "tests:suites_failed"));
assertTraced(sourceFailed, "failed suites");

// uncoveredChanges lowers T.
const mixed: MergeRiskInput = {
  files: [file("apps/web/src/a.tsx"), file("apps/web/src/b.tsx")],
  suites: passed,
  routeImpact: noUncovered,
};
const allReached = computeMergeRisk(mixed);
const halfReached = computeMergeRisk({ ...mixed, routeImpact: { uncoveredChanges: [{ file: "apps/web/src/b.tsx", classification: "unreachable-source" }] } });
assert.equal(allReached.testConfidence, 0.5);
assert.equal(halfReached.testConfidence, 0.25, "an uncovered change pulls test confidence down");
assert.ok(halfReached.score > allReached.score);
assertTraced(halfReached, "uncovered");
// No route impact analysis proves nothing: fail closed.
assert.equal(computeMergeRisk({ ...mixed, routeImpact: null }).testConfidence, 0);
// Per file, the higher of route reach (0.5) and changed-line coverage (full strength) counts.
const reachedAndCovered = (covered: number) => computeMergeRisk({ ...mixed, files: [file("apps/web/src/a.tsx")],
  coverage: [{ path: "apps/web/src/a.tsx", changedLines: 10, coveredChangedLines: covered }] }).testConfidence;
assert.equal(reachedAndCovered(9), 0.9, "coverage above route reach wins");
assert.equal(reachedAndCovered(2), 0.5, "route reach above coverage wins");
// Backend code is unexercised by suites unless coverage says otherwise.
const backend: MergeRiskInput = { files: [file("server/routes.ts")], suites: passed, routeImpact: noUncovered };
assert.equal(computeMergeRisk(backend).testConfidence, 0);
assert.equal(computeMergeRisk({ ...backend, coverage: [{ path: "server/routes.ts", changedLines: 10, coveredChangedLines: 8 }] }).testConfidence, 0.8);
assert.equal(
  computeMergeRisk({ ...backend, suites: { state: "failed" }, coverage: [{ path: "server/routes.ts", changedLines: 10, coveredChangedLines: 10 }] }).testConfidence,
  0,
  "coverage counts only when suites passed"
);

// Sensitive areas carry their weight; a deploy workflow is not waved through as plain CI.
assert.equal(computeMergeRisk({ files: [file(".github/workflows/release.yml")], suites: passed, routeImpact: noUncovered }).impact, 55);
// Any other workflow carries ci-workflow impact, and no route sweep can exercise it, so it never scores 0.
const ciWorkflow = computeMergeRisk({ files: [file(".github/workflows/ci.yml")], suites: passed, routeImpact: noUncovered });
assert.equal(ciWorkflow.impact, 25);
assert.equal(ciWorkflow.score, 25);
assert.equal(ciWorkflow.reasons[0].signal, "area:ci-workflow");
assert.equal(computeMergeRisk({ files: [file(".github/workflows/lint.yaml")], suites: passed }).impact, 25);
// Both rules match a release workflow; the higher impact wins and ci-workflow adds no secondary points.
const releaseWorkflow = computeMergeRisk({ files: [file(".github/workflows/release.yml")], suites: passed, routeImpact: noUncovered });
assert.deepEqual(releaseWorkflow.reasons.map(({ signal }) => signal), ["area:ci-release"]);
// Only top-level workflow files: an action's script or a nested file is not a workflow.
assert.equal(computeMergeRisk({ files: [file(".github/actions/setup/action.yml")], suites: passed }).impact, 0);
assert.equal(computeMergeRisk({ files: [file(".github/workflows/scripts/check.yml")], suites: passed }).impact, 0);
assert.equal(computeMergeRisk({ files: [file("pnpm-lock.yaml")], suites: passed }).impact, 40);
assert.equal(computeMergeRisk({ files: [file("apps/server/src/tenant-authorization.ts")], suites: { state: "failed" } }).score, 60);
// A rename out of a migrations directory is still a migration.
assert.equal(computeMergeRisk({ files: [file("archive/0001.txt", 1, { status: "renamed", previousPath: "migrations/0001_initial.sql" })], suites: passed }).floor, 50);

// Area-rule overrides replace the defaults rather than merging with them.
const overridden = computeMergeRisk({
  ...migrationInput,
  areaRules: [{ id: "generated", pattern: "^apps/web/src/generated/", impact: 5, reason: "Generated client." }],
});
assert.equal(overridden.floor, 0, "the default migration rule is gone");
assert.equal(overridden.score, 0);
const custom = computeMergeRisk({
  files: [file("apps/web/src/generated/client.ts")],
  suites: { state: "failed" },
  areaRules: [{ id: "generated", pattern: "^apps/web/src/generated/", impact: 90, floor: 35, reason: "Generated client." }],
});
assert.equal(custom.impact, 90);
assert.equal(custom.floor, 35);
assert.ok(custom.reasons.some(({ signal }) => signal === "area:generated"));
assert.throws(() => computeMergeRisk({ files: [], suites: passed, areaRules: [{ id: "bad", pattern: "(", impact: 1, reason: "x" }] }), /invalid pattern/);
assert.throws(() => computeMergeRisk({ files: [], suites: passed, areaRules: [{ id: "bad", pattern: "x", impact: 101, reason: "x" }] }), /0 through 100/);

// Raises can only increase impact and floor.
const raisedImpact = computeMergeRisk({ ...source, suites: { state: "failed" }, raises: [{ signal: "llm", evidence: "touches token refresh", impact: 80 }] });
assert.equal(raisedImpact.impact, 80);
assert.ok(raisedImpact.score > sourceFailed.score);
assertTraced(raisedImpact, "raised impact");
const lowRaise = computeMergeRisk({ ...source, suites: { state: "failed" }, raises: [{ signal: "llm", evidence: "looks fine", impact: 1, floor: 0 }] });
assert.deepEqual(lowRaise, sourceFailed, "a raise below the computed values changes nothing");
const raisedFloor = computeMergeRisk({ ...source, raises: [{ signal: "llm", evidence: "drops a column", floor: 45 }] });
assert.equal(raisedFloor.score, 45, "a raised floor holds against full test confidence");
assert.ok(raisedFloor.reasons.some(({ signal }) => signal === "floor:raise:llm"));
assertTraced(raisedFloor, "raised floor");
assert.throws(() => computeMergeRisk({ ...source, raises: [{ signal: "llm", evidence: "x", impact: -10 }] }), /0 through 100/);

// Determinism: the same input gives the same output regardless of file order.
const many: MergeRiskInput = {
  files: [file("migrations/0041.sql"), file("apps/server/src/access.ts", 300), file("apps/web/src/a.tsx", 400), file("Dockerfile"), file("apps/server/src/billing.ts")],
  suites: { state: "failed" },
};
const forward = computeMergeRisk(many);
assert.deepEqual(computeMergeRisk({ ...many, files: [...many.files].reverse() }), forward);
assert.equal(forward.impact, 100, "a broad, sensitive, large change caps at 100");
assertTraced(forward, "capped");

// Eligibility gates run in order; an override bypasses only the threshold.
const gate = (over: Partial<Parameters<typeof mergeRiskEligibility>[0]>) =>
  mergeRiskEligibility({ score: 20, threshold: 30, suites: passed, ticket: { status: "valid" }, override: false, ...over });
assert.deepEqual(gate({}), { eligible: true, failedGate: null });
assert.equal(gate({ ticket: { status: "missing" }, suites: { state: "failed" }, score: 90 }).failedGate, "planned_ticket");
assert.equal(gate({ suites: { state: "missing" }, score: 90 }).failedGate, "suites");
assert.equal(gate({ score: 31 }).failedGate, "threshold");
assert.equal(gate({ score: 30 }).eligible, true, "score equal to threshold is eligible");
assert.deepEqual(gate({ score: 90, override: true }), { eligible: true, failedGate: null });
assert.equal(gate({ score: 90, override: true, suites: { state: "failed" } }).failedGate, "suites", "override never bypasses suites");
assert.equal(gate({ score: 5, override: true, ticket: { status: "not_planned" } }).failedGate, "planned_ticket", "override never bypasses the ticket");

// Rendering leads with the score and the verdict.
const eligibleRender = renderMergeRiskCheck(migration, gate({ score: migration.score, threshold: 60 }), { threshold: 60 });
assert.equal(eligibleRender.title, "Merge risk 50/100 (high) · eligible for auto-merge");
const blockedRender = renderMergeRiskCheck(migration, gate({ score: migration.score }), { threshold: 30 });
assert.equal(blockedRender.title, "Merge risk 50/100 (high) · needs human review: score above threshold 30");
assert.match(blockedRender.text, /\| \+70 \| `area:migration` \| migrations\/0040_merge_risk\.sql/);
assert.match(renderMergeRiskCheck(docs, gate({ score: 0 })).text, /No risk signals/);
assert.equal(renderMergeRiskCheck(sourceFailed, gate({ suites: { state: "failed" } })).title.endsWith("needs human review: registered suites did not pass"), true);
assert.equal(renderMergeRiskCheck(sourceFailed, gate({ ticket: { status: "missing_key" } }), { ticketStatus: "missing_key" }).title.endsWith("needs human review: no valid planned ticket"), true);
const notConnectedRender = renderMergeRiskCheck(sourceFailed, gate({ ticket: { status: "linear_not_connected" } }), { ticketStatus: "linear_not_connected" });
assert.equal(notConnectedRender.title.endsWith("needs human review: Linear not connected"), true);
assert.match(notConnectedRender.summary, /Needs human review: Linear not connected\./);
const unavailableRender = renderMergeRiskCheck(sourceFailed, gate({ ticket: { status: "linear_unavailable" } }), { ticketStatus: "linear_unavailable" });
assert.equal(unavailableRender.title.endsWith("needs human review: Linear unavailable"), true);
assert.match(unavailableRender.summary, /Needs human review: Linear unavailable\./);

// Render stays bounded with 500 files, and markdown-hostile paths are neutralised.
const huge = computeMergeRisk({
  files: Array.from({ length: 500 }, (_, i) => file(`pkg${i}/src/${"deep/".repeat(40)}file-${i}|<b>\`x\`.ts`, 50)),
  suites: { state: "failed" },
  areaRules: Array.from({ length: 500 }, (_, i) => ({ id: `area-${i}`, pattern: `^pkg${i}/`, impact: 10 + (i % 80), reason: "r".repeat(300) })),
});
assertTraced(huge, "huge");
const hugeRender = renderMergeRiskCheck(huge, gate({ score: huge.score, suites: { state: "failed" } }), { threshold: 30 });
assert.ok(hugeRender.title.length <= 255);
assert.ok(hugeRender.summary.length <= 65_535);
assert.ok(hugeRender.text.length <= 65_535 && hugeRender.text.length < 20_000, `rendered text stays short, got ${hugeRender.text.length}`);
assert.match(hugeRender.text, /more reasons not shown/);
assert.ok(!hugeRender.text.includes("<b>"), "HTML is escaped");
assert.ok(!/[^\\]\|<|`x`/.test(hugeRender.text), "table and code syntax in paths are neutralised");

assert.ok(DEFAULT_MERGE_RISK_AREA_RULES.every(({ pattern }) => new RegExp(pattern)), "default patterns compile");
console.log("merge risk: score engine, eligibility and check rendering verified");

// Calibration (2026-12-06): every high-risk area keeps the high-risk floor, and names that only look sensitive do not.
for (const path of ["apps/server/src/tenant-authorization.ts", "billing/invoice.ts", ".github/workflows/deploy.yml", "infra/main.tf", "pnpm-lock.yaml", "migrations/0001.sql"]) {
  assert.equal(computeMergeRisk({ files: [file(path)], suites: passed, coverage: [{ path, changedLines: 1, coveredChangedLines: 1 }] }).score, HIGH_RISK_FLOOR, `${path} is high risk however well tested`);
}
for (const path of [
  "tests/unit/endpoints/test_runtime_auth.py", "framework/test_provider_model_access_test.py", "conftest.py", ".env.sample", ".env.production.example",
  "agents/resource_author_agent.py", "app/resource_authoring.py", "framework/services/runtime_session_service.py", "scripts/release-checkout.ts",
  "vendor/esconsulting-io-acorn-ui-tokens-0.84.0.tgz", "benchmarks/load/checkout_budget.chat.json", "src/tokenizer.ts"
]) {
  assert.equal(computeMergeRisk({ files: [file(path)], suites: { state: "failed" } }).floor, 0, `${path} is not a high-risk area`);
}
for (const path of ["app/middleware/auth0_middleware.py", "src/session-cookie.ts", "apps/server/src/service-tokens.ts", "src/features/x/McpOauthClientFields.vue", ".env"]) {
  assert.equal(computeMergeRisk({ files: [file(path)], suites: { state: "failed" } }).floor, HIGH_RISK_FLOOR, `${path} is auth`);
}
assert.deepEqual([[10, 30], [30, 30], [31, 30], [49, 30], [50, 30], [20, undefined], [49, undefined]].map(([score, threshold]) => mergeRiskBand(score!, threshold)),
  ["low", "low", "medium", "medium", "high", "low", "low"]);
console.log("merge risk calibration checks passed");
