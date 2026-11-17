import assert from "node:assert/strict";
import {
  AI_REVIEW_ANNOTATIONS_MAX, AI_REVIEW_CHECK, AI_REVIEW_REQUEST_MAX_BYTES, aiReviewOperationSchema, annotationBatches, createAiReviewPublisher, directAiReviewActions, fitAiReviewOperation,
  type AiReviewAnnotation, type AiReviewOperation, type AiReviewRendered
} from "./ai-review-github.js";
import { MERGE_RISK_APP_ID, MERGE_RISK_CANDIDATE as headSha, MERGE_RISK_INSTALLATION, MERGE_RISK_REPOSITORY, fakeMergeRiskGitHub, mergeRiskAppConfig } from "./merge-risk-fixture.js";

const externalId = `ai-review:v1:${headSha}`;
const annotation = (n: number, extra: Partial<AiReviewAnnotation> = {}): AiReviewAnnotation =>
  ({ path: `apps/web/src/file-${n}.ts`, start_line: n + 1, end_line: n + 2, annotation_level: "warning", title: `Finding ${n}`, message: `Possible issue ${n}.`, ...extra });
const rendered = (count: number, extra: Partial<AiReviewRendered> = {}): AiReviewRendered =>
  ({ title: "AI review: 2 findings", summary: "**Second opinion.** Two things to look at.", text: "Details\n\n- one\n- two", annotations: Array.from({ length: count }, (_, n) => annotation(n)), ...extra });
const completed = (output: AiReviewRendered = rendered(2)) => ({ pullNumber: 42, headSha, status: "completed", output });
const valid = (value: unknown) => aiReviewOperationSchema.safeParse(value).success;

// --- The operation schema: only the output is the tenant's; GitHub's limits hold. ---
assert.equal(valid({ pullNumber: 42, headSha, status: "in_progress" }), true);
assert.equal(valid(completed()), true);
assert.equal(valid(completed(rendered(AI_REVIEW_ANNOTATIONS_MAX))), true, "200 annotations are allowed");
assert.equal(valid(completed(rendered(0, { text: undefined }))), true, "no annotations and no text is a valid review");
assert.equal(valid(completed(rendered(1, { annotations: [annotation(0, { start_line: 7, end_line: 7, title: undefined })] }))), true, "a one-line annotation without a title");
const withAnnotation = (extra: Partial<AiReviewAnnotation> | Record<string, unknown>) => completed(rendered(0, { annotations: [annotation(0, extra as Partial<AiReviewAnnotation>)] }));
for (const [label, value] of [
  ["a check name", { pullNumber: 42, headSha, status: "in_progress", name: "Bugspray / merge risk" }],
  ["a conclusion", { ...completed(), conclusion: "success" }],
  ["a conclusion in the output", completed({ ...rendered(1), conclusion: "failure" } as AiReviewRendered)],
  ["an external id", { ...completed(), external_id: "merge-risk:v1:42" }],
  ["a details link", { ...completed(), details_url: "https://evil.example" }],
  ["output on in_progress", { pullNumber: 42, headSha, status: "in_progress", output: rendered(1) }],
  ["completed without output", { pullNumber: 42, headSha, status: "completed" }],
  ["a queued status", { pullNumber: 42, headSha, status: "queued" }],
  ["a short head SHA", { pullNumber: 42, headSha: "abc", status: "in_progress" }],
  ["an upper-case head SHA", { pullNumber: 42, headSha: "A".repeat(40), status: "in_progress" }],
  ["pull request 0", { pullNumber: 0, headSha, status: "in_progress" }],
  ["a title over 255", completed(rendered(1, { title: "x".repeat(256) }))],
  ["a multi-line title", completed(rendered(1, { title: "a\nb" }))],
  ["an empty summary", completed(rendered(1, { summary: "" }))],
  ["a summary over 65535", completed(rendered(1, { summary: "x".repeat(65_536) }))],
  ["text over 65535", completed(rendered(1, { text: "x".repeat(65_536) }))],
  ["a NUL in the summary", completed(rendered(1, { summary: "a\u0000b" }))],
  ["more than 200 annotations", completed(rendered(AI_REVIEW_ANNOTATIONS_MAX + 1))],
  ["a parent-directory path", withAnnotation({ path: "../secrets.txt" })],
  ["a nested parent-directory path", withAnnotation({ path: "apps/../../etc/passwd" })],
  ["a trailing parent segment", withAnnotation({ path: "apps/.." })],
  ["an absolute path", withAnnotation({ path: "/etc/passwd" })],
  ["a dot segment", withAnnotation({ path: "./apps/x.ts" })],
  ["an empty segment", withAnnotation({ path: "apps//x.ts" })],
  ["a backslash path", withAnnotation({ path: "apps\\..\\x.ts" })],
  ["an empty path", withAnnotation({ path: "" })],
  ["a newline in a path", withAnnotation({ path: "apps/x.ts\n" })],
  ["start line 0", withAnnotation({ start_line: 0, end_line: 1 })],
  ["a fractional line", withAnnotation({ start_line: 1.5, end_line: 2 })],
  ["an end before the start", withAnnotation({ start_line: 9, end_line: 8 })],
  ["an unknown level", withAnnotation({ annotation_level: "error" })],
  ["an annotation title over 255", withAnnotation({ title: "x".repeat(256) })],
  ["an empty message", withAnnotation({ message: "" })],
  ["a message over 64 KB", withAnnotation({ message: "é".repeat(32 * 1024 + 1) })],
  ["annotation columns", withAnnotation({ start_column: 1, end_column: 2 })],
  ["raw annotation details", withAnnotation({ raw_details: "stack" })]
] as const) {
  assert.equal(valid(value), false, `${label} is refused`);
}
assert.equal(valid(withAnnotation({ message: "x".repeat(64 * 1024) })), true, "a message of exactly 64 KB is allowed");
assert.equal(valid(withAnnotation({ path: "apps/web/src/..hidden/x.ts" })), true, "a segment that only starts with dots is a name");

// --- Batching: GitHub takes 50 annotations per request. ---
assert.deepEqual(annotationBatches([]).map(b => b.length), [0]);
assert.deepEqual(annotationBatches(rendered(50).annotations).map(b => b.length), [50]);
assert.deepEqual(annotationBatches(rendered(120).annotations).map(b => b.length), [50, 50, 20]);
assert.deepEqual(annotationBatches(rendered(200).annotations).map(b => b.length), [50, 50, 50, 50]);

const github = fakeMergeRiskGitHub(), restore = github.install();
const actions = directAiReviewActions(mergeRiskAppConfig(), MERGE_RISK_INSTALLATION, MERGE_RISK_REPOSITORY);
const signal = new AbortController().signal;
const reset = () => { github.state.checks.length = 0; github.state.checkWrites.length = 0; github.state.calls.length = 0; github.state.tokens.length = 0; };
const writes = () => github.state.checkWrites.map(w => `${w.method} ${w.path} ${((w.body?.output as { annotations?: unknown[] })?.annotations ?? []).length}`);
try {
  // A fresh head with 120 annotations: create with the first 50, then two PATCHes append 50 and 20.
  const published = await actions(completed(rendered(120)) as AiReviewOperation, signal);
  assert.deepEqual(published, { accepted: true, checkRunId: 900, annotations: 120 });
  assert.deepEqual(writes(), ["POST /check-runs 50", "PATCH /check-runs/900 50", "PATCH /check-runs/900 20"]);
  const [create, ...patches] = github.state.checkWrites.map(w => w.body!);
  assert.equal(create.name, AI_REVIEW_CHECK, "the broker fixes the name");
  assert.equal(create.conclusion, "neutral", "and the conclusion");
  assert.equal(create.external_id, externalId);
  assert.equal(create.head_sha, headSha);
  assert.deepEqual((create.output as { annotations: AiReviewAnnotation[] }).annotations[0], annotation(0), "annotations are passed to GitHub field for field");
  assert.ok(patches.every(p => Object.keys(p).join() === "output" && (p.output as { title: string }).title === "AI review: 2 findings"), "a PATCH carries only output, with its required title");
  assert.deepEqual(github.state.tokens.map(t => t.permissions), [{ checks: "write", pull_requests: "read" }], "one token, scoped to checks write and pull requests read");
  assert.deepEqual(github.state.checks.map(c => `${c.name}|${c.status}|${c.conclusion}`), ["Bugspray / AI review|completed|neutral"]);

  // Idempotent in progress, then completed in place: one run per head.
  reset();
  assert.deepEqual(await actions({ pullNumber: 42, headSha, status: "in_progress" }, signal), { accepted: true, checkRunId: 900, annotations: 0 });
  assert.deepEqual(await actions({ pullNumber: 42, headSha, status: "in_progress" }, signal), { accepted: true, checkRunId: 900, annotations: 0 }, "an in-progress run is not written again");
  assert.deepEqual(writes(), ["POST /check-runs 0"]);
  assert.equal(github.state.checkWrites[0].body!.conclusion, undefined, "in progress has no conclusion");
  assert.deepEqual(await actions(completed(rendered(60)) as AiReviewOperation, signal), { accepted: true, checkRunId: 900, annotations: 60 });
  assert.deepEqual(writes(), ["POST /check-runs 0", "PATCH /check-runs/900 50", "PATCH /check-runs/900 10"], "the in-progress run is completed in place");
  assert.equal(github.state.checks.length, 1, "no duplicate run for the head");

  // A completed run cannot drop its annotations or conclusion: a new publish for the head replaces it.
  assert.deepEqual(await actions(completed(rendered(1)) as AiReviewOperation, signal), { accepted: true, checkRunId: 901, annotations: 1 });
  assert.deepEqual(await actions({ pullNumber: 42, headSha, status: "in_progress" }, signal), { accepted: true, checkRunId: 902, annotations: 0 });
  assert.deepEqual(github.state.checks.map(c => `${c.id}|${c.status}`), ["900|completed", "901|completed", "902|in_progress"]);

  // Another App's run, or another head's, is never updated.
  reset();
  github.state.checks.push({ id: 700, name: AI_REVIEW_CHECK, head_sha: headSha, status: "in_progress", conclusion: null, external_id: externalId, appId: MERGE_RISK_APP_ID + 1 });
  github.state.checks.push({ id: 701, name: AI_REVIEW_CHECK, head_sha: headSha, status: "in_progress", conclusion: null, external_id: `ai-review:v1:${"b".repeat(40)}` });
  await actions(completed() as AiReviewOperation, signal);
  assert.deepEqual(writes(), ["POST /check-runs 2"]);

  // An accepted POST whose response was lost is observed, never repeated.
  reset();
  github.state.losePostResponse = true;
  assert.deepEqual(await actions(completed(rendered(51)) as AiReviewOperation, signal), { accepted: true, checkRunId: 900, annotations: 51 });
  assert.deepEqual(writes(), ["POST /check-runs 50", "PATCH /check-runs/900 1"]);

  // Only the current open head is published.
  reset();
  github.state.pr.head.sha = "f".repeat(40);
  await assert.rejects(actions(completed() as AiReviewOperation, signal), /^Error: ai_review_pr_not_current$/);
  github.state.pr.head.sha = headSha; github.state.pr.state = "closed";
  await assert.rejects(actions({ pullNumber: 42, headSha, status: "in_progress" }, signal), /^Error: ai_review_pr_not_current$/);
  github.state.pr.state = "open";
  await assert.rejects(actions({ ...completed(), name: "Bugspray / merge risk" } as AiReviewOperation, signal), { name: "ZodError" }, "the direct actions parse too");
  assert.equal(github.state.checkWrites.length, 0, "nothing was written for a refused publish");

  // --- The tenant publisher: validated, fitted, bounded, and never throwing. ---
  reset();
  const publisher = createAiReviewPublisher({ actions });
  const pr = { number: 42, headSha };
  assert.deepEqual(await publisher.publishInProgress(pr), { ok: true, checkRunId: 900, annotations: 0, trimmed: false });
  assert.deepEqual(await publisher.publishResult(pr, rendered(120)), { ok: true, checkRunId: 900, annotations: 120, trimmed: false });
  assert.deepEqual(writes(), ["POST /check-runs 0", "PATCH /check-runs/900 50", "PATCH /check-runs/900 50", "PATCH /check-runs/900 20"]);

  const warn = console.warn; const warnings: unknown[] = []; console.warn = (...args: unknown[]) => { warnings.push(args[1]); };
  try {
    let called = 0;
    const counting = createAiReviewPublisher({ actions: async () => { called++; return {}; } });
    assert.deepEqual(await counting.publishResult(pr, rendered(1, { title: "" })), { ok: false, cause: "ai_review_operation_invalid" }, "an invalid render is reported");
    assert.deepEqual(await counting.publishResult({ number: 42, headSha: "abc" }, rendered(1)), { ok: false, cause: "ai_review_operation_invalid" });
    assert.equal(called, 0, "and never sent");
    assert.deepEqual(await counting.publishInProgress(pr), { ok: false, cause: "invalid_provider_response" }, "an unexpected broker answer is a failure");
    github.state.pr.head.sha = "f".repeat(40);
    assert.deepEqual(await publisher.publishResult(pr, rendered(1)), { ok: false, cause: "ai_review_pr_not_current" });
    github.state.pr.head.sha = headSha;
    // The budget bounds a hung broker.
    const hung = createAiReviewPublisher({ budgetMs: 20, actions: (_operation, budget) => new Promise((_, reject) => {
      // AbortSignal.timeout does not keep the process alive; this timer stands in for the pending request.
      const pending = setTimeout(() => {}, 5_000);
      budget.addEventListener("abort", () => { clearTimeout(pending); reject(budget.reason); });
    }) });
    assert.deepEqual(await hung.publishInProgress(pr), { ok: false, cause: "provider_timeout" });
    const broken = createAiReviewPublisher({ actions: async () => { throw new Error("Token ghs_secret expired"); } });
    assert.deepEqual(await broken.publishInProgress(pr), { ok: false, cause: "unexpected_error" }, "free error text never becomes a cause");
    assert.deepEqual(warnings.map(w => (w as { cause: string }).cause),
      ["ai_review_operation_invalid", "ai_review_operation_invalid", "invalid_provider_response", "ai_review_pr_not_current", "provider_timeout", "unexpected_error"]);
    assert.ok(warnings.every(w => (w as { kind: string }).kind === "ai_review_publish_failed"));
  } finally { console.warn = warn; }

  // A render too large for the broker request is fitted: text first, then trailing annotations.
  let sent: AiReviewOperation | undefined;
  const capture = createAiReviewPublisher({ actions: async operation => { sent = operation; return { accepted: true, checkRunId: 5, annotations: operation.status === "completed" ? operation.output.annotations.length : 0 }; } });
  const big = (n: number) => annotation(n, { message: "m".repeat(60 * 1024) });
  const outcome = await capture.publishResult(pr, rendered(0, { text: "t".repeat(65_535), annotations: Array.from({ length: 12 }, (_, n) => big(n)) }));
  assert.equal(outcome.ok && outcome.trimmed, true);
  assert.ok(sent?.status === "completed" && sent.output.text === undefined && sent.output.annotations.length === 8, "the text and the last annotations were dropped");
  assert.ok(new TextEncoder().encode(JSON.stringify({ operation: sent })).length < AI_REVIEW_REQUEST_MAX_BYTES);
  // A summary alone too large (only under a small limit) is cut, and still valid.
  const tiny = fitAiReviewOperation(completed(rendered(3, { summary: "s".repeat(5000) })) as AiReviewOperation, 1000);
  assert.ok(tiny.trimmed && tiny.operation.status === "completed" && tiny.operation.output.annotations.length === 0);
  assert.ok(new TextEncoder().encode(JSON.stringify({ operation: tiny.operation })).length <= 1000 && valid(tiny.operation));
  assert.equal(fitAiReviewOperation(completed() as AiReviewOperation).trimmed, false, "a normal review is untouched");
} finally { restore(); }
console.log("AI review GitHub self-check passed: strict tenant output only; fixed name and neutral conclusion; 50-annotation batches; one run per head; current head only; publisher never throws");
