import assert from "node:assert/strict";
import { computeMergeRisk } from "./merge-risk.js";
import {
  COVERAGE_ARTIFACT, COVERAGE_FILE, changedLinesFromPatch, combineCoverage, matchSourcePaths, parseLcov, sourceFilter
} from "./merge-risk-coverage.js";
import { directMergeRiskActions, mergeRiskCoverageSchema, mergeRiskOperationSchema, testSourcesMessage } from "./merge-risk-github.js";
import { MERGE_RISK_CANDIDATE as candidate, MERGE_RISK_INSTALLATION, MERGE_RISK_REPOSITORY, fakeMergeRiskGitHub, mergeRiskAppConfig } from "./merge-risk-fixture.js";

const signal = new AbortController().signal;

// --- lcov: strict, bounded, and filtered before it is materialized. ---
const lcov = [
  "TN:",
  "SF:/home/runner/work/app/app/apps/server/src/a.ts",
  "FN:1,a", "FNDA:3,a", "DA:1,3", "DA:2,0", "DA:4,7,abc123", "BRDA:2,0,0,-", "LF:3", "LH:2",
  "end_of_record",
  "SF:apps/server/src/b.ts", "DA:10,1", "end_of_record",
  // A second record for a.ts (e.g. another test process) adds its hits.
  "SF:/home/runner/work/app/app/apps/server/src/a.ts", "DA:2,5", "end_of_record",
  ""
].join("\r\n");
const parsed = parseLcov(lcov);
assert.deepEqual([...parsed.keys()], ["/home/runner/work/app/app/apps/server/src/a.ts", "apps/server/src/b.ts"]);
assert.deepEqual([...parsed.get("/home/runner/work/app/app/apps/server/src/a.ts")!], [[1, 3], [2, 5], [4, 7]], "repeated records add hits; checksums are accepted");
assert.deepEqual([...parseLcov("SF:.\\apps\\x.ts\nDA:1,1\nend_of_record\n").keys()], ["apps/x.ts"], "Windows separators and a leading ./ normalize");
const filtered = parseLcov(lcov, sourceFilter(["apps/server/src/b.ts"]));
assert.deepEqual([...filtered.keys()], ["apps/server/src/b.ts"], "only records that could name a changed file are kept");
for (const [label, text, code] of [
  ["DA outside a record", "DA:1,1\n", /coverage_lcov_record_without_source:line_1/],
  ["a nested SF", "SF:a.ts\nSF:b.ts\n", /coverage_lcov_nested_source:line_2/],
  ["an unterminated record", "SF:a.ts\nDA:1,1\n", /coverage_lcov_unterminated_record/],
  ["end_of_record without SF", "end_of_record\n", /coverage_lcov_end_without_source:line_1/],
  ["a non-numeric hit count", "SF:a.ts\nDA:1,many\nend_of_record\n", /coverage_lcov_invalid_da:line_2/],
  ["a negative hit count", "SF:a.ts\nDA:1,-1\nend_of_record\n", /coverage_lcov_invalid_da/],
  ["line zero", "SF:a.ts\nDA:0,1\nend_of_record\n", /coverage_lcov_invalid_da/],
  ["a line past the bound", "SF:a.ts\nDA:99999999,1\nend_of_record\n", /coverage_lcov_invalid_da/],
  ["an empty path", "SF:\nend_of_record\n", /coverage_lcov_invalid_source/],
  ["a control character in a path", "SF:a\u0007.ts\nend_of_record\n", /coverage_lcov_invalid_source/],
  ["free text", "SF:a.ts\n<html>\nend_of_record\n", /coverage_lcov_malformed:line_2/],
  ["JSON", "{\"total\":{}}", /coverage_lcov_malformed:line_1/]
] as const) {
  assert.throws(() => parseLcov(text), code, `${label} is refused`);
}
const limits = { bytes: 200, records: 2, lines: 3 };
assert.throws(() => parseLcov("x".repeat(201), undefined, limits), /coverage_lcov_budget_exhausted:bytes/);
assert.throws(() => parseLcov("SF:a\nend_of_record\nSF:b\nend_of_record\nSF:c\nend_of_record\n", undefined, limits), /coverage_lcov_budget_exhausted:records/);
assert.throws(() => parseLcov("SF:a\nDA:1,1\nDA:2,1\nDA:3,1\nDA:4,1\nend_of_record\n", () => false, limits), /coverage_lcov_budget_exhausted:lines/, "skipped records still count against the bound");

// --- Patch hunks to changed (added or modified) new-file lines. ---
const patch = [
  "@@ -1,4 +1,5 @@",
  " import a",
  "-const x = 1;",
  "+const x = 2;",
  "+const y = 3;",
  " ",
  " export {}",
  "@@ -20,2 +21,3 @@ function tail()",
  " a",
  "+b",
  " c",
  "\\ No newline at end of file"
].join("\n");
assert.deepEqual(changedLinesFromPatch(patch), [2, 3, 22], "a modified line is its + line; context advances the new side only");
assert.deepEqual(changedLinesFromPatch("@@ -0,0 +1,3 @@\n+a\n+b\n+c"), [1, 2, 3], "a new file");
assert.deepEqual(changedLinesFromPatch("@@ -1,2 +0,0 @@\n-a\n-b"), [], "a deletion adds nothing");
assert.deepEqual(changedLinesFromPatch("@@ -5 +5 @@\n-a\n+b\n"), [5], "a hunk header without counts means one line");
for (const [label, value] of [
  ["no patch (binary or too large)", undefined],
  ["an empty patch", ""],
  ["text before the first hunk", "diff --git a b\n@@ -1 +1 @@\n-a\n+b"],
  ["more added lines than the header says", "@@ -1,1 +1,1 @@\n-a\n+b\n+c"],
  ["fewer lines than the header says", "@@ -1,3 +1,3 @@\n a\n"],
  ["an unknown line marker", "@@ -1 +1 @@\n*a"],
  ["a placeholder patch", "@@ ".padEnd(200, "x")]
] as const) {
  assert.equal(changedLinesFromPatch(value), null, `${label} earns no coverage credit`);
}

// --- Combining: only instrumented changed lines count, and paths must match unambiguously. ---
assert.deepEqual([...matchSourcePaths(["src/a.ts", "a.ts", "lib/c.ts", "d.ts"], ["/ci/repo/src/a.ts", "/ci/other/src/a.ts", "src/a.ts", "/x/lib/c.ts", "/y/lib/c.ts", "/ci/repo/d.ts", "/ci/repo/xd.ts"])],
  [["src/a.ts", "src/a.ts"], ["d.ts", "/ci/repo/d.ts"]], "an exact path wins; one suffix candidate matches at a / boundary; two match nothing");
const changed = new Map([
  ["apps/server/src/a.ts", [1, 2, 3, 4]],  // 3 instrumented (1, 2, 4), all hit
  ["apps/server/src/b.ts", [11]],          // instrumented nothing it changed
  ["apps/server/src/c.ts", [1]]            // no lcov record at all
]);
const combined = combineCoverage(changed, parseLcov(lcov, sourceFilter(changed.keys())));
assert.deepEqual(combined, [
  { path: "apps/server/src/a.ts", changedLines: 3, coveredChangedLines: 3 },
  { path: "apps/server/src/b.ts", changedLines: 0, coveredChangedLines: 0 }
], "line 3 is not instrumented and counts neither way; c.ts has no record and is left out");
const uncovered = combineCoverage(new Map([["apps/server/src/a.ts", [1, 2]]]), new Map([["apps/server/src/a.ts", new Map([[1, 1], [2, 0]])]]));
assert.deepEqual(uncovered, [{ path: "apps/server/src/a.ts", changedLines: 2, coveredChangedLines: 1 }]);
// The engine credits only what was instrumented and run, and nothing for 0 of 0.
const engine = computeMergeRisk({ files: [{ path: "apps/server/src/a.ts", status: "modified", additions: 4, deletions: 0 }, { path: "apps/server/src/b.ts", status: "modified", additions: 1, deletions: 0 }],
  suites: { state: "passed" }, coverage: combined });
assert.equal(engine.testConfidence, 0.5, "a.ts fully covered, b.ts 0 of 0 earns nothing");

// --- The check text. ---
assert.equal(testSourcesMessage({ routeImpact: { status: "used", reached: 12, sourceFiles: 14 }, coverage: { status: "used", files: 5, changedLines: 48, coveredChangedLines: 40, patchless: 0 } }),
  "route impact: 12 of 14 source files reached; coverage: 83% of changed lines (40 of 48 instrumented, 5 files)");
assert.equal(testSourcesMessage({ routeImpact: { status: "over_budget" }, coverage: { status: "used", files: 1, changedLines: 0, coveredChangedLines: 0, patchless: 2 } }),
  "route impact: the stored analysis is too large to read; coverage: no changed line is instrumented; 2 files without a GitHub patch earn none");
assert.match(testSourcesMessage({ routeImpact: { status: "missing" }, coverage: { status: "missing" } }), /no `bugspray-coverage` artifact for this head/);

// --- The `coverage` GitHub operation: strict, read-only, counts only. ---
assert.equal(mergeRiskOperationSchema.safeParse({ kind: "coverage", pr: 42, candidate }).success, true);
for (const [label, value] of [
  ["a short candidate", { kind: "coverage", pr: 42, candidate: "abc" }],
  ["a run id chosen by the caller", { kind: "coverage", pr: 42, candidate, runId: 1 }],
  ["an artifact name chosen by the caller", { kind: "coverage", pr: 42, candidate, artifact: "other" }],
  ["changed lines sent by the caller", { kind: "coverage", pr: 42, candidate, lines: { "a.ts": [1] } }]
] as const) {
  assert.equal(mergeRiskOperationSchema.safeParse(value).success, false, `${label} is refused`);
}
const config = mergeRiskAppConfig();
const github = fakeMergeRiskGitHub(), restore = github.install();
try {
  const actions = directMergeRiskActions(config, MERGE_RISK_INSTALLATION, MERGE_RISK_REPOSITORY);
  const read = async () => mergeRiskCoverageSchema.parse(await actions({ kind: "coverage", pr: 42, candidate }, signal));
  github.state.files = [
    { filename: "apps/web/src/export.tsx", status: "modified", additions: 2, deletions: 1, patch: "@@ -1,3 +1,4 @@\n a\n-b\n+B\n+C\n d" },
    { filename: "apps/web/src/logo.png", status: "modified", additions: 1, deletions: 0 },
    { filename: "docs/export.md", status: "added", additions: 1, deletions: 0, patch: "@@ -0,0 +1 @@\n+docs" },
    { filename: "apps/web/src/gone.tsx", status: "removed", additions: 0, deletions: 9, patch: "@@ -1 +0,0 @@\n-x" }
  ];
  github.state.pr.changed_files = 4;

  // No run for the head yet: missing. A run still going: pending.
  assert.deepEqual(await read(), { status: "missing" });
  github.state.runs.push({ id: 10, head_sha: candidate, status: "in_progress", conclusion: null }, { id: 5, head_sha: "f".repeat(40), status: "completed", conclusion: "success" });
  github.state.artifacts.push({ id: 50, runId: 5, name: COVERAGE_ARTIFACT, file: COVERAGE_FILE, text: "SF:apps/web/src/export.tsx\nDA:2,1\nend_of_record\n" });
  assert.deepEqual(await read(), { status: "pending" }, "another head's artifact is never used");

  // The newest successful run with the artifact; failed runs and expired artifacts are skipped.
  github.state.runs[0] = { id: 10, head_sha: candidate, status: "completed", conclusion: "success" };
  github.state.runs.push({ id: 11, head_sha: candidate, status: "completed", conclusion: "failure" }, { id: 12, head_sha: candidate, status: "completed", conclusion: "success" });
  github.state.artifacts.push(
    { id: 60, runId: 10, name: COVERAGE_ARTIFACT, file: COVERAGE_FILE, text: "SF:/w/app/apps/web/src/export.tsx\nDA:1,1\nDA:2,4\nDA:3,0\nend_of_record\nSF:/w/app/apps/web/src/other.tsx\nDA:1,1\nend_of_record\n" },
    { id: 61, runId: 11, name: COVERAGE_ARTIFACT, file: COVERAGE_FILE, text: "SF:apps/web/src/export.tsx\nDA:2,9\nDA:3,9\nend_of_record\n" },
    { id: 62, runId: 12, name: COVERAGE_ARTIFACT, file: COVERAGE_FILE, expired: true, text: "SF:apps/web/src/export.tsx\nDA:2,9\nDA:3,9\nend_of_record\n" });
  github.state.tokens.length = 0;
  const found = await read();
  assert.deepEqual(found, { status: "found", runId: 10, patchless: 1, files: [{ path: "apps/web/src/export.tsx", changedLines: 2, coveredChangedLines: 1 }] },
    "lines 2-3 changed and instrumented, line 2 hit; the patchless png is counted, the removed file and the doc without a record are not");
  assert.ok(!JSON.stringify(found).includes("@@") && !JSON.stringify(found).includes("SF:"), "no patch or lcov leaves the operation");
  assert.ok(github.state.tokens.every(t => JSON.stringify(t.permissions) === JSON.stringify({ actions: "read", pull_requests: "read" })), "read-only: actions and pull requests");

  // Trust: a pull_request run executes the PR's own CI, so only this repository's pull_request runs count,
  // and a PR that changes the CI producing the artifact gets no coverage at all.
  const fabricated = "SF:apps/web/src/export.tsx\nDA:2,1\nDA:3,1\nend_of_record\n";
  const run10 = github.state.runs.find(r => r.id === 10)!;
  github.state.runs.push({ id: 20, head_sha: candidate, status: "completed", conclusion: "success", head_repository: { id: 999 } },
    { id: 21, head_sha: candidate, status: "completed", conclusion: "success", event: "pull_request_target" },
    { id: 22, head_sha: candidate, status: "completed", conclusion: "success", event: "workflow_dispatch" },
    { id: 23, head_sha: candidate, status: "completed", conclusion: "success", head_repository: null });
  for (const runId of [20, 21, 22, 23]) github.state.artifacts.push({ id: 100 + runId, runId, name: COVERAGE_ARTIFACT, file: COVERAGE_FILE, text: fabricated });
  assert.deepEqual(await read(), found, "fork, deleted-fork, pull_request_target and dispatch runs are ignored even when newer");
  run10.head_repository = { id: 999 };
  assert.deepEqual(await read(), { status: "missing" }, "with only a fork's run, there is no coverage");
  delete run10.head_repository;
  const appsOnly = github.state.files;
  for (const [label, touched] of [
    ["the run's own workflow", { filename: ".github/workflows/ci.yml", status: "modified", additions: 1, deletions: 0, patch: "@@ -1 +1 @@\n-a\n+b" }],
    ["another file under .github/", { filename: ".github/actions/setup/action.yml", status: "added", additions: 1, deletions: 0, patch: "@@ -0,0 +1 @@\n+a" }],
    ["a workflow renamed away", { filename: "ci-old.yml", previous_filename: ".github/workflows/ci.yml", status: "renamed", additions: 0, deletions: 0 }],
    ["the coverage wrapper", { filename: "scripts/test-coverage.mjs", status: "modified", additions: 1, deletions: 0, patch: "@@ -1 +1 @@\n-a\n+b" }],
    ["the changed-file coverage report", { filename: "scripts/changed_coverage.py", status: "modified", additions: 1, deletions: 0, patch: "@@ -1 +1 @@\n-a\n+b" }],
    ["the changed-file coverage recorder", { filename: "scripts/changed_coverage_plugin.py", status: "modified", additions: 1, deletions: 0, patch: "@@ -1 +1 @@\n-a\n+b" }],
    ["package.json, whose scripts CI runs", { filename: "package.json", status: "modified", additions: 1, deletions: 0, patch: "@@ -1 +1 @@\n-a\n+b" }],
    ["a workspace package.json", { filename: "apps/web/package.json", status: "modified", additions: 1, deletions: 0, patch: "@@ -1 +1 @@\n-a\n+b" }]
  ] as const) {
    github.state.files = [...appsOnly, touched]; github.state.pr.changed_files = github.state.files.length;
    assert.deepEqual(await read(), { status: "untrusted" }, `a PR changing ${label} gets no coverage`);
  }
  run10.path = ".ci/coverage.yml@refs/heads/main";
  github.state.files = [...appsOnly, { filename: ".ci/coverage.yml", status: "modified", additions: 1, deletions: 0, patch: "@@ -1 +1 @@\n-a\n+b" }];
  github.state.pr.changed_files = github.state.files.length;
  assert.deepEqual(await read(), { status: "untrusted" }, "a workflow outside .github/ is matched by the run's own path");
  delete run10.path;
  github.state.files = appsOnly; github.state.pr.changed_files = appsOnly.length + 1;
  assert.deepEqual(await read(), { status: "untrusted" }, "a file list GitHub did not fully return cannot be checked, so coverage is ignored");
  github.state.pr.changed_files = appsOnly.length;
  assert.deepEqual(await read(), found, "a PR touching only application files keeps its coverage");

  // Malformed or wrongly packaged artifacts fail the read; they never become a pass.
  github.state.artifacts.find(a => a.id === 60)!.text = "SF:apps/web/src/export.tsx\nDA:2,lots\nend_of_record\n";
  await assert.rejects(actions({ kind: "coverage", pr: 42, candidate }, signal), /coverage_lcov_invalid_da:line_2/);
  Object.assign(github.state.artifacts.find(a => a.id === 60)!, { file: "coverage/lcov.info", text: "SF:a\nend_of_record\n" });
  await assert.rejects(actions({ kind: "coverage", pr: 42, candidate }, signal), /actions_archive_entry_rejected/, "lcov.info must sit at the archive root");
  // A head that moved on is refused before any run is read.
  github.state.pr.head.sha = "f".repeat(40);
  await assert.rejects(actions({ kind: "coverage", pr: 42, candidate }, signal), /merge_risk_pr_not_current/);
  github.state.pr.head.sha = candidate;
} finally { restore(); }

console.log("Merge risk coverage self-check passed: strict bounded lcov, patch hunks to changed lines, unambiguous path matching, instrumented-only combine, read-only counts-only coverage operation");
