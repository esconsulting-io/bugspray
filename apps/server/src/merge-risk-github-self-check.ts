import assert from "node:assert/strict";
import { computeMergeRisk, mergeRiskEligibility, type MergeRiskResult } from "./merge-risk.js";
import {
  AI_REVIEW_DIFF_PAGE_BYTES, MERGE_RISK_CHECK, MERGE_RISK_REASONS_MAX, aiReviewDiffPageSchema, directMergeRiskActions, mergeRiskCheckOutput, mergeRiskOperationSchema, mergeRiskResultForCheck, mergeRiskTicketForCheck,
  type MergeRiskCheckOperation
} from "./merge-risk-github.js";
import { MERGE_RISK_APP_ID, MERGE_RISK_CANDIDATE as candidate, MERGE_RISK_INSTALLATION, MERGE_RISK_REPOSITORY, fakeMergeRiskGitHub, mergeRiskAppConfig } from "./merge-risk-fixture.js";

const signal = new AbortController().signal;
const externalId = `merge-risk:v1:42:${candidate}`;
const engine = computeMergeRisk({ files: [{ path: "migrations/0042_add.sql", status: "added", additions: 30, deletions: 0 }], suites: { state: "passed" } });
const ticket = { status: "valid" as const, key: "ES-123", url: "https://linear.app/esconsulting/issue/ES-123/add-export", stateName: "In Progress", source: "title" as const };
const completed = (result: MergeRiskResult = engine, overrides: Partial<MergeRiskCheckOperation> = {}) => {
  const bounded = mergeRiskResultForCheck(result);
  return { kind: "merge-risk-check" as const, pr: 42, candidate, state: "completed" as const, mode: "shadow" as const, threshold: 30, suites: "passed" as const,
    result: bounded, eligibility: mergeRiskEligibility({ score: bounded.score, threshold: 30, suites: { state: "passed" }, ticket, override: false }), ticket,
    files: { scored: 1, truncated: false }, ...overrides } as MergeRiskCheckOperation;
};

// --- The operation schema: strict, structured, bounded. ---
assert.equal(mergeRiskOperationSchema.safeParse({ kind: "pr", pr: 42 }).success, true);
assert.equal(mergeRiskOperationSchema.safeParse({ kind: "pr-files", pr: 42, page: 30 }).success, true, "30 pages reach GitHub's 3000-file cap");
for (const [label, value] of [
  ["page 0", { kind: "pr-files", pr: 42, page: 0 }],
  ["page beyond GitHub's cap", { kind: "pr-files", pr: 42, page: 31 }],
  ["free markdown on a publish", { ...completed(), summary: "# owned" }],
  ["a details link", { kind: "merge-risk-check", pr: 42, candidate, state: "pending", detailsUrl: "https://evil.example" }],
  ["a short candidate", { kind: "merge-risk-check", pr: 42, candidate: "abc", state: "pending" }],
  ["off mode", { ...completed(), mode: "off" }],
  ["points that do not sum to the score", { ...completed(), result: { ...mergeRiskResultForCheck(engine), score: 99 } }],
  ["a ticket URL outside linear.app", { ...completed(), ticket: { ...ticket, url: "https://linear.app.evil.example/x" } }],
  ["the Linear issue title", { ...completed(), ticket: { ...ticket, issueTitle: "Private roadmap item" } }],
  ["a control character in evidence", { ...completed(), result: { ...mergeRiskResultForCheck(engine), reasons: mergeRiskResultForCheck(engine).reasons.map((r, i) => i ? r : { ...r, evidence: "a\nb" }) } }],
  ["too many reasons", { ...completed(), result: { score: 0, impact: 0, testConfidence: 0, floor: 0, reasons: Array.from({ length: MERGE_RISK_REASONS_MAX + 1 }, () => ({ signal: "size", evidence: "x", points: 0 })) } }],
  ["a free-text cause", { kind: "merge-risk-check", pr: 42, candidate, state: "unavailable", cause: "Token ghs_123 expired" }],
  ["a diff page past the AI review's 300 files", { kind: "pr-diff", pr: 42, candidate, page: 4 }],
  ["a diff read without its head", { kind: "pr-diff", pr: 42, page: 1 }],
  ["an AI review wait that is not true", { ...completed(), aiReviewAwaited: false }]
] as const) {
  assert.equal(mergeRiskOperationSchema.safeParse(value).success, false, `${label} is refused`);
}

// A linked AI review that has not completed holds an otherwise eligible head, and says so; the wait must be declared to be claimed.
const waiting = completed(computeMergeRisk({ files: [{ path: "docs/a.md", status: "modified", additions: 1, deletions: 0 }], suites: { state: "passed" } }));
assert.deepEqual(mergeRiskEligibility({ score: 0, threshold: 30, suites: { state: "passed" }, ticket, override: false, aiReviewAwaited: true }), { eligible: false, failedGate: "ai_review" });
assert.deepEqual(mergeRiskEligibility({ score: 70, threshold: 30, suites: { state: "passed" }, ticket, override: false, aiReviewAwaited: true }), { eligible: false, failedGate: "threshold" }, "a human decision comes first");
const awaitedCheck = { ...waiting, aiReviewAwaited: true as const, eligibility: { eligible: false, failedGate: "ai_review" as const } };
assert.equal(mergeRiskOperationSchema.safeParse(awaitedCheck).success, true);
assert.match(mergeRiskCheckOutput(awaitedCheck).title, /^Merge risk \d+\/100 \((low|medium|high)\) · waiting for AI review$/);
assert.match(mergeRiskCheckOutput(awaitedCheck).summary, /Waiting for AI review: auto-merge waits for the AI review of this commit/);
assert.match(mergeRiskCheckOutput(awaitedCheck).text ?? "", / eligible=false /, "the merge marker reads not eligible, so the broker refuses to merge");

// --- Bounding helpers keep the score explainable and nothing private. ---
const many: MergeRiskResult = { score: 0, impact: 0, testConfidence: 0, floor: 0,
  reasons: Array.from({ length: 450 }, (_, i) => ({ signal: `area:r${i}`, evidence: `apps/${"deep/".repeat(200)}${i}.ts\u0007`, points: i % 2 ? 1 : -1, detail: "d".repeat(500) })) };
const folded = mergeRiskResultForCheck(many);
assert.equal(folded.reasons.length, MERGE_RISK_REASONS_MAX);
assert.equal(folded.reasons.reduce((sum, r) => sum + r.points, 0), many.score, "folding keeps the points summing to the score");
assert.equal(mergeRiskOperationSchema.safeParse(completed(many, { eligibility: { eligible: true, failedGate: null } })).success, true, "a folded result fits the schema");
assert.deepEqual(mergeRiskTicketForCheck({ ...ticket, issueTitle: "Private roadmap item", url: "https://example.com/ES-123" }),
  { status: "valid", key: "ES-123", stateName: "In Progress", source: "title" }, "the issue title and a non-Linear URL are dropped");

// --- Rendering happens at publish time from structured data, and stays within GitHub's limits. ---
const output = mergeRiskCheckOutput(completed(many, { eligibility: { eligible: true, failedGate: null } }));
assert.ok(output.title.length <= 255 && output.summary.length <= 65_535 && (output.text ?? "").length <= 65_535, "rendered output is bounded");
const shown = mergeRiskCheckOutput(completed());
assert.match(shown.title, /^Merge risk 70\/100 \(high\) · needs human review: score above threshold 30$/, "an untested migration is above the default threshold");
assert.match(shown.summary, /\*\*Planned ticket:\*\* Planned in ES-123 \(In Progress\) \(\[Linear\]\(https:\/\/linear\.app\/esconsulting\/issue\/ES-123\/add-export\)\)/);
assert.match(shown.summary, /Shadow mode: nothing merges automatically\. This check itself is informational and never blocks a merge\./);
assert.match(mergeRiskCheckOutput(completed(engine, { mode: "enforce" })).summary, /Enforce mode: this commit is not eligible, so Bugspray does not merge it\./);
assert.match(mergeRiskCheckOutput(completed(engine, { files: { scored: 3000, truncated: true } })).summary, /listed only the first 3000/);
assert.match(mergeRiskCheckOutput(completed(engine, { ticket: { status: "inactive_state", key: "ES-123", stateName: "Done <b>`x`</b>" }, eligibility: { eligible: false, failedGate: "planned_ticket" } })).summary,
  /is Done \\<b\\>\\`x\\`\\<\/b\\>; it must be Todo/, "a Linear state name cannot inject markup");
const notConnectedOp = completed(engine, { ticket: { status: "linear_not_connected", key: "ES-1042", source: "title" }, eligibility: { eligible: false, failedGate: "planned_ticket" } });
assert.equal(mergeRiskOperationSchema.safeParse(notConnectedOp).success, true);
const notConnectedOut = mergeRiskCheckOutput(notConnectedOp);
assert.match(notConnectedOut.title, /needs human review: Linear not connected$/);
assert.match(notConnectedOut.summary, /Needs human review: Linear not connected\./);
assert.match(notConnectedOut.summary, /\*\*Planned ticket:\*\* Could not verify ES-1042 with Linear because Linear is not connected in workspace settings/);
const unavailableOp = completed(engine, { ticket: { status: "linear_unavailable", key: "ES-1042", source: "title" }, eligibility: { eligible: false, failedGate: "planned_ticket" } });
assert.equal(mergeRiskOperationSchema.safeParse(unavailableOp).success, true);
const unavailableOut = mergeRiskCheckOutput(unavailableOp);
assert.match(unavailableOut.title, /needs human review: Linear unavailable$/);
assert.match(unavailableOut.summary, /Needs human review: Linear unavailable\./);
assert.match(unavailableOut.summary, /\*\*Planned ticket:\*\* Could not verify ES-1042 with Linear \(Linear unavailable\)/);

// --- GitHub operations. ---
const config = mergeRiskAppConfig();
const github = fakeMergeRiskGitHub(), restore = github.install();
try {
  const actions = directMergeRiskActions(config, MERGE_RISK_INSTALLATION, MERGE_RISK_REPOSITORY);
  const pr = await actions({ kind: "pr", pr: 42 }, signal) as Record<string, unknown>;
  assert.deepEqual(Object.keys(pr).sort(), ["changed_files", "created_at", "head", "number", "state", "title"], "only what the score needs leaves the read");
  const files = await actions({ kind: "pr-files", pr: 42, page: 1 }, signal) as Record<string, unknown>[];
  assert.equal(files.length, 2); assert.ok(files.every(f => !("patch" in f)), "patches never leave the read");
  assert.ok(github.state.calls.some(c => c.endsWith("/pulls/42/files?per_page=100&page=1")));
  assert.deepEqual(github.state.tokens.map(t => t.permissions), [{ pull_requests: "read" }, { pull_requests: "read" }], "reads only read pull requests");
  assert.ok(github.state.tokens.every(t => JSON.stringify(t.repository_ids) === JSON.stringify([MERGE_RISK_REPOSITORY.id])), "every token is scoped to the one repository");

  // The AI review's diff read: patches for the current head only, lockfile and minified patches left out, an oversize page refused.
  github.state.files.push({ filename: "pnpm-lock.yaml", status: "modified", additions: 400, deletions: 10, patch: "@@ -1 +1 @@\n-a\n+b" });
  const diff = aiReviewDiffPageSchema.parse(await actions({ kind: "pr-diff", pr: 42, candidate, page: 1 }, signal));
  assert.equal(diff.status, "ok");
  assert.deepEqual(diff.status === "ok" && diff.files.map(f => [f.filename, typeof f.patch]), [["apps/web/src/export.tsx", "string"], ["docs/export.md", "string"], ["pnpm-lock.yaml", "undefined"]]);
  await assert.rejects(actions({ kind: "pr-diff", pr: 42, candidate: "f".repeat(40), page: 1 }, signal), /merge_risk_pr_not_current/, "a head that moved on reads no diff");
  github.state.files.push({ filename: "src/huge.ts", status: "added", additions: 1, deletions: 0, patch: "x".repeat(AI_REVIEW_DIFF_PAGE_BYTES) });
  assert.equal(aiReviewDiffPageSchema.parse(await actions({ kind: "pr-diff", pr: 42, candidate, page: 1 }, signal)).status, "too_large");
  github.state.files.splice(2);
  github.state.tokens.length = 0;

  // A foreign App's check of the same name is never touched.
  github.state.checks.push({ id: 1, name: MERGE_RISK_CHECK, external_id: externalId, status: "in_progress", conclusion: null, head_sha: candidate, appId: 99 });
  github.state.tokens.length = 0;
  assert.deepEqual(await actions({ kind: "merge-risk-check", pr: 42, candidate, state: "pending" }, signal), { accepted: true });
  assert.deepEqual(github.state.tokens.map(t => t.permissions), [{ checks: "write", pull_requests: "read" }]);
  const ours = () => github.state.checks.filter(c => c.appId === undefined);
  assert.deepEqual(ours().map(c => `${c.name}|${c.external_id}|${c.status}|${c.conclusion}`), [`${MERGE_RISK_CHECK}|${externalId}|in_progress|null`], "pending creates one in-progress check");
  assert.equal(ours()[0].output?.title, "Merge risk: waiting for registered suites");
  const before = github.writes().length;
  await actions({ kind: "merge-risk-check", pr: 42, candidate, state: "pending" }, signal);
  assert.equal(github.writes().length, before, "an in-progress check is not written again");

  // Completion updates the same run with a neutral conclusion and the rendered score.
  await actions(completed(), signal);
  assert.equal(ours().length, 1, "completion PATCHes, it does not create a second run");
  assert.deepEqual([ours()[0].status, ours()[0].conclusion], ["completed", "neutral"], "the check is informational: never failure");
  assert.match(ours()[0].output!.title, /^Merge risk 70\/100/);
  assert.equal(github.state.checks[0].status, "in_progress", "the foreign App's run is untouched");

  // An unavailable recompute never replaces a published score.
  const settled = github.writes().length;
  await actions({ kind: "merge-risk-check", pr: 42, candidate, state: "unavailable", cause: "merge_risk_pr_files_unavailable" }, signal);
  assert.equal(github.writes().length, settled);

  // Suites restarting reopen the check with a new run, since GitHub cannot reset a conclusion.
  await actions({ kind: "merge-risk-check", pr: 42, candidate, state: "pending" }, signal);
  assert.deepEqual(ours().map(c => c.status), ["completed", "in_progress"]);
  // While in progress, an unavailable result completes it so it is not left spinning.
  await actions({ kind: "merge-risk-check", pr: 42, candidate, state: "unavailable", cause: "merge_risk_pr_files_unavailable" }, signal);
  assert.deepEqual([ours()[1].status, ours()[1].conclusion, ours()[1].output?.title], ["completed", "neutral", "Merge risk unavailable"]);

  // A stale or closed head is refused before anything is written.
  const writes = github.writes().length;
  github.state.pr.head.sha = "f".repeat(40);
  await assert.rejects(actions(completed(), signal), /merge_risk_pr_not_current/);
  github.state.pr.head.sha = candidate; github.state.pr.state = "closed";
  await assert.rejects(actions({ kind: "merge-risk-check", pr: 42, candidate, state: "pending" }, signal), /merge_risk_pr_not_current/);
  github.state.pr.state = "open";
  // An eligibility that does not follow from the data is refused without a GitHub call.
  const calls = github.state.calls.length;
  await assert.rejects(actions(completed(engine, { eligibility: { eligible: true, failedGate: null } }), signal), /merge_risk_eligibility_inconsistent/);
  assert.equal(github.state.calls.length, calls);
  assert.equal(github.writes().length, writes, "refusals write nothing");

  // An accepted POST whose response is lost is observed once, never repeated.
  const other = "b".repeat(40);
  github.state.pr.head.sha = other; github.state.losePostResponse = true;
  assert.deepEqual(await actions({ kind: "merge-risk-check", pr: 42, candidate: other, state: "pending" }, signal), { accepted: true });
  assert.equal(github.state.checks.filter(c => c.head_sha === other).length, 1, "exactly one run for the new head");
} finally { restore(); }
console.log("Merge risk GitHub self-check passed: strict structured operations, bounded rendering, scoped tokens, create/patch/reopen, neutral conclusion, stale-head refusal and lost-POST observation");
