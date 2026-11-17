import assert from "node:assert/strict";
import { AI_REVIEW_REQUEST_MAX_BYTES } from "../apps/server/src/ai-review-github.js";
import { MERGE_RISK_CANDIDATE as headSha, MERGE_RISK_REPOSITORY, fakeMergeRiskGitHub } from "../apps/server/src/merge-risk-fixture.js";
import { MERGE_RISK_REGISTERED_ENTRY, mergeRiskBroker, type MergeRiskBrokerTenant } from "./merge-risk-broker-fixture.js";

// The broker's AI review route: the merge-risk allow-list decides the repository, the tenant supplies only
// the check output, and the broker fixes the name and the neutral conclusion and publishes the current head only.
const { database, env, call } = await mergeRiskBroker([{ tenantId: "syncly", mode: "records-pilot" }, MERGE_RISK_REGISTERED_ENTRY]);
const aiReview = (operation: unknown, tenant: MergeRiskBrokerTenant = "esconsulting", extra: Record<string, unknown> = {}, bindings: Record<string, unknown> = env) =>
  call("ai-review", operation, tenant, extra, bindings);
const annotation = (n: number, extra: Record<string, unknown> = {}) =>
  ({ path: `apps/web/src/file-${n}.ts`, start_line: 1, end_line: 2, annotation_level: "notice", title: `Finding ${n}`, message: `Look at ${n}.`, ...extra });
const output = (count: number, extra: Record<string, unknown> = {}) =>
  ({ title: "AI review: findings", summary: "Second opinion.", text: "Details.", annotations: Array.from({ length: count }, (_, n) => annotation(n)), ...extra });
const inProgress = { pullNumber: 42, headSha, status: "in_progress" };
const completed = (extra: Record<string, unknown> = {}, count = 2) => ({ pullNumber: 42, headSha, status: "completed", output: output(count, extra) });

const github = fakeMergeRiskGitHub(), restore = github.install();
try {
  // Who may use the route, and for which repository: the merge-risk allow-list, with this route's codes.
  assert.deepEqual(await aiReview(inProgress, "other", { installationId: 888 }), { status: 400, body: { error: "ai_review_not_enabled" } }, "a tenant outside the allow-list is refused");
  assert.deepEqual(await aiReview(inProgress, "esconsulting", { installationId: 555 }), { status: 403, body: { error: "ai_review_repository_not_approved" } }, "the tenant's other installation is refused");
  assert.equal((await aiReview(inProgress, "esconsulting", { installationId: 888 })).status, 403, "another tenant's installation is refused");
  assert.equal((await aiReview(inProgress, "esconsulting", { repositoryId: 1 })).status, 403, "only the allow-listed repository id");
  assert.equal((await aiReview(inProgress, "esconsulting", { repository: "esconsulting-io/other" })).status, 403, "only the allow-listed repository name");
  assert.equal((await aiReview(inProgress, "syncly", { installationId: 777 })).status, 403, "the records-pilot tenant reaches only the Records repository");
  assert.equal(github.state.calls.length, 0, "nothing reached GitHub for a refused request");

  // The strict schema: no name, conclusion or link, and GitHub's bounds -- refused before GitHub is reached.
  for (const [label, operation] of [
    ["a check name", { ...inProgress, name: "Bugspray / merge risk" }],
    ["a conclusion", { ...completed(), conclusion: "failure" }],
    ["a conclusion inside the output", completed({ conclusion: "success" })],
    ["an external id", { ...completed(), external_id: `merge-risk:v1:42:${headSha}` }],
    ["a details link", { ...completed(), details_url: "https://evil.example" }],
    ["a parent-directory path", completed({ annotations: [annotation(0, { path: "../../etc/passwd" })] })],
    ["an absolute path", completed({ annotations: [annotation(0, { path: "/etc/passwd" })] })],
    ["an end line before the start", completed({ annotations: [annotation(0, { start_line: 5, end_line: 4 })] })],
    ["line 0", completed({ annotations: [annotation(0, { start_line: 0 })] })],
    ["an unknown level", completed({ annotations: [annotation(0, { annotation_level: "error" })] })],
    ["an oversize title", completed({ title: "x".repeat(256) })],
    ["an oversize summary", completed({ summary: "x".repeat(65_536) })],
    ["more than 200 annotations", completed({}, 201)],
    ["a merge-risk operation", { kind: "merge-risk-check", pr: 42, candidate: headSha, state: "pending" }]
  ] as const) {
    assert.deepEqual(await aiReview(operation), { status: 400, body: { error: "ai_review_operation_invalid" } }, `${label} is refused by the strict schema`);
  }
  // The route reads up to its own larger limit, and no more; other routes keep the 64 KiB one.
  assert.equal((await aiReview(completed({ summary: "x".repeat(65_535) }, 0))).status, 200, "a review over 64 KiB is read");
  const huge = completed({ annotations: Array.from({ length: 10 }, (_, n) => annotation(n, { message: "m".repeat(60 * 1024) })) });
  assert.deepEqual(await aiReview(huge), { status: 413, body: { error: "Request body is too large." } }, `more than ${AI_REVIEW_REQUEST_MAX_BYTES} bytes is refused`);
  assert.equal((await call("merge-risk", { kind: "pr", pr: 42 }, "esconsulting", { padding: "x".repeat(70 * 1024) })).status, 413, "merge risk keeps the small limit");
  github.state.checks.length = 0; github.state.checkWrites.length = 0;

  // A head that is not the pull request's current one is refused, with nothing written.
  github.state.pr.head.sha = "f".repeat(40);
  assert.deepEqual(await aiReview(inProgress), { status: 500, body: { error: "ai_review_pr_not_current" } });
  assert.deepEqual(await aiReview(completed()), { status: 500, body: { error: "ai_review_pr_not_current" } });
  assert.equal(github.state.checkWrites.length, 0, "nothing was published for a stale head");
  github.state.pr.head.sha = headSha;

  // The current head: in progress once, then completed in place with 120 annotations in three writes.
  assert.deepEqual((await aiReview(inProgress)).body, { accepted: true, checkRunId: 900, annotations: 0 });
  assert.deepEqual((await aiReview(inProgress)).body, { accepted: true, checkRunId: 900, annotations: 0 });
  assert.deepEqual((await aiReview(completed({}, 120))).body, { accepted: true, checkRunId: 900, annotations: 120 });
  assert.deepEqual(github.state.checkWrites.map(w => `${w.method} ${w.path} ${((w.body?.output as { annotations?: unknown[] })?.annotations ?? []).length}`),
    ["POST /check-runs 0", "PATCH /check-runs/900 50", "PATCH /check-runs/900 50", "PATCH /check-runs/900 20"]);
  assert.deepEqual(github.state.checks.map(c => `${c.name}|${c.status}|${c.conclusion}|${c.external_id}`), [`Bugspray / AI review|completed|neutral|ai-review:v1:${headSha}`]);
  const audits = database.prepare("SELECT action, target FROM broker_audit_events WHERE action='PUBLISH_AI_REVIEW_CHECK'").all();
  assert.equal(audits.length, 4, "every accepted publish is audited");
  assert.ok(audits.every(r => r.target === `${MERGE_RISK_REPOSITORY.fullName}#42@${headSha}`));
} finally { restore(); database.close(); }
console.log("AI review broker self-check passed: merge-risk allow-list; strict tenant output; fixed name and neutral conclusion; current head only; batched annotations; audited");
