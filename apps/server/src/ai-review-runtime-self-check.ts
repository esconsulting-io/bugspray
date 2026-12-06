import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { WorkersAiReviewInvoker } from "./ai-review.js";
import { aiReviewOperationSchema, createAiReviewPublisher, type AiReviewOperation } from "./ai-review-github.js";
import { createAiReviewRunner } from "./ai-review-runtime.js";
import { createAiReviewStore } from "./ai-review-store.js";
import { mergeRiskOperationSchema, type MergeRiskActions, type MergeRiskCheckOperation } from "./merge-risk-github.js";
import { createMergeRiskHeads } from "./merge-risk-heads.js";
import type { MergeRiskMergeActions, MergeRiskMergeOperation } from "./merge-risk-merge.js";
import { createMergeRiskPublisher } from "./merge-risk-runtime.js";
import type { LinearIssueReader } from "./merge-risk-ticket.js";
import { createSqliteSuiteRegistryStore } from "./suite-registry-sqlite.js";
import type { AiReviewSettings, MergeRiskMode } from "../../shared/merge-risk-settings.js";

// The "Bugspray / AI review" wiring, against the real migrations on SQLite with a fake Workers AI, a fake
// broker publisher and fake GitHub reads: when merge risk queues a review, what the queued run does in
// each mode, the daily cap, a missing AI binding, redelivery and retry, and the linked block_on_critical
// path that raises the score or holds auto-merge until the review completes.

const candidate = "a".repeat(40), moved = "b".repeat(40), elsewhere = "c".repeat(40);
const repository = "esconsulting-io/bugspray";
const linearReader: LinearIssueReader = { issueByKey: async () => ({ identifier: "ES-123", url: "https://linear.app/esconsulting/issue/ES-123/add-export",
  title: "Private", createdAt: "2026-11-01T10:00:00Z", team: { key: "ES" }, state: { type: "started", name: "In Progress" } }) };
const file = "apps/web/src/export.tsx";
const patch = "@@ -0,0 +1,3 @@\n+const a = 1;\n+export function f(x) { return x.y; }\n+export default f;";
const critical = { severity: "critical", path: file, line: 2, title: "Null dereference", body: "x may be undefined here." } as const;
const answer = (findings: object[], riskSignals: object[] = []) => ({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify({ summary: "Checked.", risk: 40, riskReason: "Touches a shared helper.", verdict: "concerns", riskSignals, findings }) } }],
  usage: { prompt_tokens: 900, completion_tokens: 60, total_tokens: 960 } });

function world(options: { mode?: MergeRiskMode; aiReview?: AiReviewSettings; planned?: boolean; ai?: boolean; dailyCap?: number; rescoreFails?: boolean } = {}) {
  const db = new DatabaseSync(":memory:");
  for (const migration of ["0056_merge_risk_settings.sql", "0057_merge_risk_heads.sql", "0058_merge_risk_ai_review_settings.sql", "0059_ai_reviews.sql", "0060_ai_review_claims.sql", "0061_ai_review_risk.sql", "0049_automatic_pr_work.sql", "0052_automatic_pr_wait_deadline.sql", "0070_merge_risk_finalized.sql", "0071_ai_review_signals.sql"]) {
    db.exec(readFileSync(new URL(`../../../migrations/${migration}`, import.meta.url), "utf8"));
  }
  db.prepare(`INSERT INTO merge_risk_settings (repository,mode,threshold,allowed_linear_team_keys,ai_review,version,update_token,updated_by,updated_at)
    VALUES (?,?,30,'[]',?,1,'t','admin@example.com','2026-11-01T00:00:00.000Z')`).run(repository, options.mode ?? "shadow", JSON.stringify(options.aiReview ?? { mode: "shadow", link: "independent" }));
  const store = createSqliteSuiteRegistryStore(db);
  const state = { head: candidate, open: true, title: options.planned === false ? "Add export" : "ES-123: Add export", answer: answer([critical]) as unknown };
  const log: (MergeRiskCheckOperation | MergeRiskMergeOperation)[] = [], published: AiReviewOperation[] = [], queued: string[] = [], models: string[] = [];
  const actions: MergeRiskActions = async operation => {
    mergeRiskOperationSchema.parse(operation);
    if (operation.kind === "pr") return { number: 42, state: state.open ? "open" : "closed", title: state.title, created_at: "2026-11-10T10:00:00Z", changed_files: 1, head: { ref: "export", sha: state.head } };
    if (operation.kind === "pr-files") return [{ filename: file, status: "added", additions: 3, deletions: 0 }];
    if (operation.kind === "coverage") return { status: "missing" };
    if (state.head !== operation.candidate || !state.open) throw new Error("merge_risk_pr_not_current");
    if (operation.kind === "pr-diff") return { status: "ok", files: [{ filename: file, status: "added", additions: 3, deletions: 0, patch }] };
    if (operation.kind === "ticket-guidance") return { comment: "none" };
    log.push(operation);
    return { accepted: true };
  };
  const autoMerge: MergeRiskMergeActions = async operation => {
    log.push(operation);
    if (operation.kind === "override") return { login: null };
    if (operation.kind === "auto-merge") return { status: "enabled", mechanism: "auto_merge" };
    return { status: "not_enabled" };
  };
  const reviews = createAiReviewStore(store);
  const mergeRisk = createMergeRiskPublisher({ actions, autoMerge, store, repositoryId: 1, repository, linearReader, aiReviews: reviews,
    requestAiReview: async (pr, head) => { queued.push(`${pr}:${head}`); } });
  // Like the broker: only the current open head is published.
  const publisher = createAiReviewPublisher({ actions: async operation => {
    aiReviewOperationSchema.parse(operation);
    if (operation.headSha !== state.head || !state.open) throw new Error("ai_review_pr_not_current");
    published.push(operation);
    return { accepted: true, checkRunId: published.length, annotations: operation.status === "completed" ? operation.output.annotations.length : 0 };
  } });
  const invoke: WorkersAiReviewInvoker = async model => {
    models.push(model);
    await new Promise(resolve => setTimeout(resolve, 5));
    if (state.answer instanceof Error) throw state.answer;
    return state.answer;
  };
  const runner = createAiReviewRunner({ actions, publisher, reviews, heads: createMergeRiskHeads(store, repository), store, repository,
    ...(options.ai === false ? {} : { invoke }), ...(options.dailyCap !== undefined ? { dailyCap: options.dailyCap } : {}),
    rescore: async (pr, head) => options.rescoreFails ? "failed" : mergeRisk.rescoreAiReview(pr, head) });
  const completed = () => log.filter((o): o is Extract<MergeRiskCheckOperation, { state: "completed" }> => o.kind === "merge-risk-check" && o.state === "completed");
  const merges = () => log.filter(o => o.kind === "auto-merge").length;
  const titles = () => published.map(o => o.status === "completed" ? o.output.title : o.status);
  return { state, db, reviews, mergeRisk, runner, queued, models, published, titles, completed, merges, read: () => reviews.read(repository, 42, candidate) };
}

const warnings: unknown[][] = [], warn = console.warn, info = console.info;
console.warn = (...args: unknown[]) => { warnings.push(args); };
console.info = () => {};
try {
  // 1. No valid planned ticket: the head is reviewed all the same, and the review never makes it eligible.
  {
    const w = world({ planned: false });
    await w.mergeRisk.onSuitesPublished(42, candidate, "passed");
    assert.equal(w.completed()[0].ticket.status, "missing_key");
    assert.deepEqual(w.queued, [`42:${candidate}`], "an unplanned head is queued for review");
    assert.equal(await w.runner.run(42, candidate), "reviewed");
    assert.equal(w.models.length, 1);
    assert.equal(w.completed().at(-1)?.eligibility.failedGate, "planned_ticket", "the re-score keeps it out of auto-merge");
    assert.equal(await w.runner.run(42, elsewhere), "not_scored", "a head merge risk never scored is not reviewed");
  }

  // 1b. Risk signals: shown at zero points by default; counted with score_signals, and only ever raising the score.
  {
    const signal = { kind: "auth_access", path: file, line: 2, reason: "Reads the tenant from the request body instead of the session." };
    const unanchored = { kind: "payments", path: file, line: 99, reason: "Not a line of this diff." };
    const shadow = world();
    shadow.state.answer = answer([], [signal, unanchored]);
    await shadow.mergeRisk.onSuitesPublished(42, candidate, "passed");
    const before = shadow.completed().at(-1)!.result.score;
    assert.equal(await shadow.runner.run(42, candidate), "reviewed");
    const shown = shadow.completed().at(-1)!;
    assert.equal(shown.result.score, before, "uncounted signals leave the score alone");
    assert.deepEqual(shown.result.reasons.filter(r => r.signal.startsWith("ai:")).map(r => [r.signal, r.points]), [["ai:auth_access:not_counted", 0]], "only the anchored signal is shown");
    assert.deepEqual((await shadow.read())?.signals, [signal], "the review stores its anchored signals");

    const scored = world({ aiReview: { mode: "on", link: "score_signals" } });
    scored.state.answer = answer([], [signal]);
    await scored.mergeRisk.onSuitesPublished(42, candidate, "passed");
    assert.equal(await scored.runner.run(42, candidate), "reviewed");
    const counted = scored.completed().at(-1)!;
    assert.ok(counted.result.score >= 50, `a counted auth signal makes the change high risk (${counted.result.score})`);
    assert.ok(counted.result.reasons.some(r => r.signal === "raise:ai:auth_access" || r.signal === "floor:raise:ai:auth_access"));
    assert.equal(counted.result.reasons.reduce((sum, r) => sum + r.points, 0), counted.result.score, "reasons still sum to the score");
    // Enforce with an unlinked review: showing its signals republishes the check but never merges again.
    const enforced = world({ mode: "enforce", aiReview: { mode: "shadow", link: "independent" } });
    enforced.state.answer = answer([], [signal]);
    await enforced.mergeRisk.onSuitesPublished(42, candidate, "passed");
    const merges = enforced.merges(), shownBefore = enforced.completed().length;
    assert.equal(await enforced.runner.run(42, candidate), "reviewed");
    assert.equal(enforced.completed().length, shownBefore + 1, "the signals are shown");
    assert.equal(enforced.merges(), merges, "a display-only republish requests no merge");
  }

  // 2. AI review off: nothing queued, nothing run.
  {
    const w = world({ aiReview: { mode: "off", link: "independent" } });
    await w.mergeRisk.onSuitesPublished(42, candidate, "passed");
    assert.deepEqual(w.queued, []);
    assert.equal(await w.runner.run(42, candidate), "off");
    assert.equal(w.models.length, 0);
  }

  // 3. Shadow (the default): queued once the suites settle, reviewed once, and the check IS published.
  //    Even with block_on_critical and enforce, shadow never touches merge risk.
  {
    const w = world({ mode: "enforce", aiReview: { mode: "shadow", link: "block_on_critical" } });
    await w.mergeRisk.onSuitesPublished(42, candidate, "pending");
    assert.deepEqual(w.queued, [], "nothing is queued while the suites run");
    await w.mergeRisk.onSuitesPublished(42, candidate, "passed");
    assert.deepEqual(w.queued, [`42:${candidate}`]);
    assert.equal(w.completed()[0].aiReviewAwaited, undefined, "shadow never holds auto-merge");
    assert.equal(w.completed()[0].eligibility.eligible, true);
    assert.equal(w.merges(), 1, "the eligible head merges without waiting for the review");
    const scored = w.completed().length;
    assert.equal(await w.runner.run(42, candidate), "reviewed");
    assert.deepEqual(w.titles(), ["in_progress", "AI review · risk 86/100 · 1 critical"], "in progress, then the result");
    const result = w.published[1];
    assert.ok(result.status === "completed" && result.output.annotations[0].annotation_level === "failure" && result.output.annotations[0].start_line === 2);
    assert.deepEqual(await w.read().then(r => [r?.status, r?.verdict, r?.model]), ["reviewed", "critical", "@cf/openai/gpt-oss-120b"]);
    assert.equal(w.completed().length, scored, "no re-score: shadow is independent of merge risk");
    // A re-delivered message, or a second suites publication, never calls the model again.
    assert.equal(await w.runner.run(42, candidate), "already_reviewed");
    await w.mergeRisk.rescoreCoverage(42, candidate);
    assert.deepEqual([w.models.length, w.published.length, w.queued.length], [1, 2, 1]);
  }

  // 4. On but independent: published, never raises the score.
  {
    const w = world({ mode: "enforce", aiReview: { mode: "on", link: "independent" } });
    await w.mergeRisk.onSuitesPublished(42, candidate, "passed");
    const scored = w.completed().length;
    assert.equal(await w.runner.run(42, candidate), "reviewed");
    assert.deepEqual(w.titles(), ["in_progress", "AI review · risk 86/100 · 1 critical"]);
    assert.equal(w.completed().length, scored);
    assert.ok(!w.completed()[0].result.reasons.some(r => r.signal.includes("ai-review")));
  }

  // 5. The tenant's daily cap: published as not reviewed, no model call.
  {
    const w = world({ dailyCap: 1 });
    await w.reviews.record(repository, 7, elsewhere, { status: "failed", reason: "provider_unavailable", provider: "cloudflare-workers-ai", model: "m", tier: "small", usage: null });
    await w.mergeRisk.onSuitesPublished(42, candidate, "passed");
    assert.equal(await w.runner.run(42, candidate), "not_reviewed");
    assert.deepEqual(w.titles(), ["in_progress", "AI review · not reviewed: daily review cap reached"]);
    assert.equal(w.models.length, 0);
    assert.equal(await w.runner.run(42, candidate), "already_reviewed", "a capped head is not retried");
  }

  // 6. No Workers AI binding: "not reviewed: AI unavailable", never a crash.
  {
    const w = world({ ai: false });
    await w.mergeRisk.onSuitesPublished(42, candidate, "passed");
    assert.equal(await w.runner.run(42, candidate), "not_reviewed");
    assert.deepEqual(w.titles(), ["in_progress", "AI review · not reviewed: AI unavailable"]);
    assert.equal((await w.read())?.reason, "ai_unavailable");
  }

  // 7. A failed model call is published, recorded, releases its claim, and the retry reviews the head.
  //    Two deliveries at once call the model once.
  {
    const w = world();
    await w.mergeRisk.onSuitesPublished(42, candidate, "passed");
    w.state.answer = new Error("upstream 503");
    assert.equal(await w.runner.run(42, candidate), "failed");
    assert.deepEqual(w.titles(), ["in_progress", "AI review · not reviewed: review failed"]);
    assert.equal((await w.read())?.status, "failed");
    w.state.answer = answer([]);
    const outcomes = await Promise.all([w.runner.run(42, candidate), w.runner.run(42, candidate)]);
    assert.deepEqual(outcomes.sort(), ["claimed_elsewhere", "reviewed"], "a duplicate delivery does not review twice");
    assert.equal(w.models.length, 2, "one failed call and one retry");
    assert.equal(w.titles().at(-1), "AI review · risk 40/100 · no concerns");
    assert.equal(await w.runner.run(42, candidate), "already_reviewed");
  }

  // 8. A head that moved on: nothing read or published for it.
  {
    const w = world();
    await w.mergeRisk.onSuitesPublished(42, candidate, "passed");
    w.state.head = moved;
    assert.equal(await w.runner.run(42, candidate), "not_current");
    assert.deepEqual([w.models.length, w.published.length], [0, 0]);
    assert.equal(await w.reviews.claim(repository, 42, candidate), true, "the claim was released");
  }

  // 9. Linked (enforce, on, block_on_critical): auto-merge waits for the review; a critical finding
  //    raises the score above the threshold, so a human decides.
  const linked: AiReviewSettings = { mode: "on", link: "block_on_critical" };
  {
    const w = world({ mode: "enforce", aiReview: linked });
    await w.mergeRisk.onSuitesPublished(42, candidate, "passed");
    const [waiting] = w.completed();
    assert.deepEqual([waiting.aiReviewAwaited, waiting.eligibility], [true, { eligible: false, failedGate: "ai_review" }], "the head waits for its review");
    assert.equal(w.merges(), 0, "nothing merges while the review is awaited");
    assert.equal(await w.runner.run(42, candidate), "reviewed");
    assert.equal(w.completed().length, 2, "the completed review re-scores the head");
    const raised = w.completed()[1];
    assert.equal(raised.aiReviewAwaited, undefined);
    assert.equal(raised.result.score, 31, "the floor is lifted to threshold + 1");
    assert.ok(raised.result.reasons.some(r => r.signal === "floor:raise:ai-review" && r.evidence === `${file}:2 Null dereference`));
    assert.deepEqual(raised.eligibility, { eligible: false, failedGate: "threshold" });
    assert.equal(w.merges(), 0);
    assert.equal(raised.ticket.status, "valid", "the re-score keeps the published ticket verdict");
    // A redelivered message re-applies the recorded review to merge risk without calling the model.
    assert.equal(await w.runner.run(42, candidate), "already_reviewed");
    assert.deepEqual([w.models.length, w.completed().length, w.completed()[2].result.score], [1, 3, 31]);
  }

  // 10. Linked, no concerns: the re-score releases the wait and the head auto-merges.
  {
    const w = world({ mode: "enforce", aiReview: linked });
    w.state.answer = answer([{ ...critical, severity: "suggestion" }]);
    await w.mergeRisk.onSuitesPublished(42, candidate, "passed");
    assert.equal(w.merges(), 0);
    assert.equal(await w.runner.run(42, candidate), "reviewed");
    assert.deepEqual(w.completed().at(-1)?.eligibility, { eligible: true, failedGate: null });
    assert.equal(w.merges(), 1, "auto-merge proceeds once the review completed clean");
  }

  // 11. Linked, the re-score after the review fails: the run throws so the queue retries it.
  {
    const w = world({ mode: "enforce", aiReview: linked, rescoreFails: true });
    await w.mergeRisk.onSuitesPublished(42, candidate, "passed");
    await assert.rejects(w.runner.run(42, candidate), /ai_review_rescore_failed/);
    assert.equal((await w.read())?.status, "reviewed", "the review itself is kept");
    await assert.rejects(w.runner.run(42, candidate), /ai_review_rescore_failed/);
    assert.equal(w.models.length, 1, "the retry re-scores only; the model is not called again");
  }

  // 12. Linked, failed review: the head keeps waiting (fails closed) until a retry completes.
  {
    const w = world({ mode: "enforce", aiReview: linked });
    w.state.answer = new Error("upstream 503");
    await w.mergeRisk.onSuitesPublished(42, candidate, "passed");
    assert.equal(await w.runner.run(42, candidate), "failed");
    assert.deepEqual([w.completed().length, w.merges()], [1, 0], "a failed review re-scores nothing and merges nothing");
    w.state.answer = answer([]);
    assert.equal(await w.runner.run(42, candidate), "reviewed");
    assert.equal(w.merges(), 1);
  }
} finally { console.warn = warn; console.info = info; }

console.log("AI review runtime self-check passed: every scored head queued (planned or not), risk signals shown or counted (raise only, display-only republish never merges), off/shadow/on, published shadow check, daily cap, missing AI binding, idempotent redelivery, failed retry, one claim per head, linked raise, wait and re-score");
