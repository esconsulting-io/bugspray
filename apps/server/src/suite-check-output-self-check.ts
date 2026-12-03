import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { suiteCiResultSchema } from "../../shared/suite-ci.js";
import type { SuiteCiReceipt } from "../../shared/suite-ci-delivery.js";
import { suiteCheckOperationSchema } from "./github-suite-actions.js";
import { plannerDetail, publicText, receiptSuites, renderSuiteCheck, suiteCheckAnnotations, trimExcerpt } from "./suite-check-output.js";

// A failed "Bugspray / registered suites" check must explain itself to someone with no Bugspray account.
const repository = "esconsulting-io/agentflow", candidate = "4c1e9a7d2b3f5e6a8c0d1e2f3a4b5c6d7e8f9a0b";
const runUrl = `https://github.com/${repository}/actions/runs/14402213377/attempts/1`, jobUrl = `https://github.com/${repository}/actions/runs/14402213377/job/40391122334`;
const env = { origin: "runner-local", deploymentId: `runner-local:${repository}@${candidate}`, fixtures: [],
  services: [{ service: "app", repository, revision: candidate, servedCommit: candidate, source: "candidate" }] };
const traceback = [
  "tests/e2e/test_workflow_runs.py:88: in test_run_resumes_after_worker_restart",
  "    run = client.wait_for_run(run_id, status=\"completed\", timeout=60)",
  "tests/e2e/helpers/client.py:141: in wait_for_run",
  "    raise AssertionError(f\"run {run_id} ended {body['status']}\")",
  ...Array.from({ length: 40 }, (_, i) => `    frame ${i}: agentflow/worker/loop.py:${200 + i}`),
  "E   AssertionError: run 7f3c ended failed",
  "E   worker log: lease lost; Authorization: Bearer ghp_abcdefghijklmnopqrstuvwxyz0123456789 at https://internal.agentflow.corp/api/leases",
  "E   assert 'failed' == 'completed'"
].join("\n");
const result = suiteCiResultSchema.parse({ schemaVersion: 1, requestId: "a".repeat(64), attempt: 1, runId: "14402213377", runAttempt: 1, artifactUrl: runUrl, jobUrl,
  before: env, after: env, outcomes: [
    { suiteId: "core-api", status: "failed", tests: 212, skipped: 0, durationMs: 431250, detail: "2 of 212 tests failed",
      failures: [
        { nodeId: "tests/e2e/test_workflow_runs.py::test_run_resumes_after_worker_restart", file: "tests/e2e/test_workflow_runs.py", line: 88, durationMs: 61320,
          message: "AssertionError: run 7f3c ended failed\nassert 'failed' == 'completed'", excerpt: traceback },
        { nodeId: "tests/e2e/test_auth.py::test_token_refresh[expired]", file: "tests/e2e/test_auth.py", line: 41, durationMs: 1840,
          message: "httpx.HTTPStatusError: 500 for http://localhost:8000/v1/token (contact ops@agentflow.dev)" }
      ] },
    { suiteId: "web-smoke", status: "passed", tests: 18, skipped: 0, durationMs: 95400, detail: "18 passed" }
  ] });
// The stored receipt is a projection of the result, as suite-ci-delivery.ts builds it.
const receipt: SuiteCiReceipt = { status: "failed", reason: null, artifactUrl: result.artifactUrl, jobUrl: result.jobUrl, runId: result.runId, runAttempt: 1,
  suites: ["core-api", "web-smoke", "billing-e2e"].map(suiteId => { const o = result.outcomes.find(s => s.suiteId === suiteId);
    return { suiteId, reportedStatus: o?.status ?? "not_run", tests: o?.tests ?? 0, skipped: o?.skipped ?? 0, durationMs: o?.durationMs ?? 0, ...(o?.failures ? { failures: o.failures } : {}) }; }) };
const planner = plannerDetail({ fallback: false, selectedSuites: [
  { suiteId: "core-api", reasons: [{ source: "registered_change_match", detail: "agentflow/worker/** changed (worker/loop.py)", evidenceIds: ["e1"] }], evidenceIds: ["e1"] },
  { suiteId: "web-smoke", reasons: [{ source: "trusted_mandatory_smoke", detail: "always runs", evidenceIds: ["e2"] }], evidenceIds: ["e2"] }
] }, ["core-api", "web-smoke", "billing-e2e"]);
const detail = { cause: "attempt_failed", blockers: [], planner, runUrl, jobUrl,
  suites: receiptSuites(receipt, [{ suiteId: "core-api", status: "failed" }, { suiteId: "web-smoke", status: "passed" }, { suiteId: "billing-e2e", status: "not_run" }]) };
const operation = suiteCheckOperationSchema(repository).parse({ kind: "suite-check", pr: 812, candidate, policyDigest: "b".repeat(64), state: "failed", reason: "ci_failed_or_missing_evidence", detail });
const copy = { pending: "Waiting.", passed: "Every registered suite passed." };
const out = renderSuiteCheck({ state: "failed", candidate, reason: operation.reason, detail: operation.detail, copy });
const all = `${out.summary}\n${out.text}`;

assert.equal(out.title, "2 tests failed in 1 suite");
assert.match(out.summary, /Caused by this PR/);
assert.match(out.summary, new RegExp(`Commit tested:\\*\\* \`${candidate}\``));
assert.ok(out.summary.includes(runUrl) && out.summary.includes(jobUrl), "links the Actions run and job");
assert.match(out.summary, /\| `core-api` \| ❌ failed \| 212 \| 0 \| 7m 11s \|/);
assert.match(out.summary, /\| `web-smoke` \| ✅ passed \| 18 \| 0 \| 1\.6 min|\| `web-smoke` \| ✅ passed \| 18 \| 0 \| 1m 35s \|/);
assert.match(out.summary, /\| `billing-e2e` \| ⏭️ skipped \(not selected\)/);
assert.match(out.summary, /Bugspray selected 2 of 3 registered suites/);
assert.match(out.summary, /\*\*Selected\*\* `core-api`: matches the changed files: agentflow\/worker\/\*\* changed/);
assert.match(out.summary, /\*\*Not selected\*\* `billing-e2e`/);
assert.match(out.summary, /`tests\/e2e\/test_workflow_runs\.py::test_run_resumes_after_worker_restart` \(`core-api`\): AssertionError: run 7f3c ended failed/);
assert.match(out.text!, /#### `tests\/e2e\/test_auth\.py::test_token_refresh\[expired\]`/);
assert.match(out.text!, /at `tests\/e2e\/test_workflow_runs\.py:88` · 1m 1s/);
assert.match(out.text!, /E   assert 'failed' == 'completed'/, "keeps the traceback tail");
assert.doesNotMatch(out.text!, /frame 0:/, "trims the traceback head");
// Nothing private leaks: secrets, internal hosts and email addresses are redacted; localhost stays.
assert.doesNotMatch(all, /ghp_|internal\.agentflow\.corp|ops@agentflow\.dev|bugspray\.io/);
assert.match(all, /\[redacted-secret\]/); assert.match(all, /\[redacted-url\]/); assert.match(all, /http:\/\/localhost:8000\/v1\/token/);

const annotations = suiteCheckAnnotations(operation.detail);
assert.deepEqual(annotations.map(a => [a.path, a.start_line, a.annotation_level]), [["tests/e2e/test_workflow_runs.py", 88, "failure"], ["tests/e2e/test_auth.py", 41, "failure"]]);
assert.ok(annotations.every(a => !/ghp_|internal\.agentflow/.test(`${a.message}${a.raw_details ?? ""}`)));

// Infrastructure failures read as "Bugspray couldn't run the tests", with a next step, never as a test failure.
for (const cause of ["catalog_budget_exhausted", "ci_dispatch_blocked", "records_dispatch_not_accepted", "registered_result_missing", "ci_evidence_timeout", "records_artifact_download_failed"]) {
  const infra = renderSuiteCheck({ state: "failed", candidate, reason: "current_evidence_unavailable_or_invalid", detail: { cause, blockers: [cause], planner }, copy });
  assert.match(infra.title, /^Bugspray couldn't run the tests: /, cause);
  assert.match(infra.summary, /### Bugspray couldn't run the tests[\s\S]*not a test failure[\s\S]*\*\*Next step:\*\*/, cause);
  assert.doesNotMatch(infra.title, /tests? failed|Caused by this PR/, cause);
  assert.equal(suiteCheckAnnotations({ cause }).length, 0);
}

// A passed check still lists every suite and the plan.
const passed = renderSuiteCheck({ state: "passed", candidate, detail: { planner, runUrl, suites: [{ suiteId: "core-api", status: "passed", tests: 212, skipped: 0, durationMs: 1000 }] }, copy });
assert.match(passed.summary, /Every registered suite passed[\s\S]*Commit tested[\s\S]*\| `core-api` \| ✅ passed[\s\S]*What was tested and why/);

// A huge result is bounded to the broker's 64 KiB request body.
const huge: SuiteCiReceipt = { ...receipt, suites: [{ suiteId: "core-api", reportedStatus: "failed", tests: 900, skipped: 0, durationMs: 1,
  failures: Array.from({ length: 100 }, (_, i) => ({ nodeId: `tests/test_${i}.py::test_case_${i}`, message: "x".repeat(4000), excerpt: "y\n".repeat(4000), file: `tests/test_${i}.py`, line: i + 1 })) }] };
const bounded = receiptSuites(huge, [{ suiteId: "core-api", status: "failed" }]);
const body = JSON.stringify({ operation: suiteCheckOperationSchema(repository).parse({ kind: "suite-check", pr: 812, candidate, policyDigest: "b".repeat(64), state: "failed", detail: { suites: bounded, planner } }) });
assert.ok(body.length < 40 * 1024, `bounded detail is ${body.length} bytes`);
assert.equal((bounded[0].failures?.length ?? 0) + (bounded[0].moreFailures ?? 0), 100, "every failure is shown or counted");

assert.equal(publicText("token=supersecretvalue123 cookie: abcdefgh"), "token=[redacted-secret] cookie: [redacted-secret]");
assert.doesNotMatch(publicText("AGENTFLOW_API_TOKEN=s3cr3t-value Authorization: Bearer abc.def.ghijklmnop"), /s3cr3t|ghijklmnop/);
assert.equal(publicText("500 for http://localhost:8000/v1/token (retry later)"), "500 for http://localhost:8000/v1/token (retry later)", "prose after a token URL is kept");
assert.equal(trimExcerpt("a\nb", 100, 5), "a\nb");

if (process.env.SUITE_CHECK_RENDER_OUT) writeFileSync(process.env.SUITE_CHECK_RENDER_OUT, `# ${out.title}\n\n${out.summary}\n\n---\n\n${out.text}\n`);
console.log("suite check output self-check passed");
