import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { mergeRiskCheckOutput, mergeRiskOperationSchema, type MergeRiskActions, type MergeRiskCheckOperation, type MergeRiskOperation } from "./merge-risk-github.js";
import {
  MERGE_RISK_HEAD_RETENTION_MS, MERGE_RISK_OVERRIDE_POLL_MS, MERGE_RISK_REEVALUATE_WINDOW_MS, MERGE_RISK_RETRY_INTERVAL_MS,
  createMergeRiskHeads, mergeRiskCoverageWakes, retryableAutoMergeFailure
} from "./merge-risk-heads.js";
import { AUTO_MERGE_PERMISSION_MISSING, AUTO_MERGE_REQUIRES_BRANCH_PROTECTION } from "./merge-risk-marker.js";
import type { MergeRiskMergeActions, MergeRiskMergeOperation } from "./merge-risk-merge.js";
import { createMergeRiskPublisher } from "./merge-risk-runtime.js";
import type { LinearIssueReader } from "./merge-risk-ticket.js";
import { createSqliteSuiteRegistryStore } from "./suite-registry-sqlite.js";
import type { SuiteRegistryStore } from "./suite-registry-store.js";

// Revisiting a completed "Bugspray / merge risk" decision after the registered suites settled, against the
// real migrations on SQLite and fake GitHub operations:
//   1. coverage that arrives after the score re-scores the head once, and never again;
//   2. a human override approved after a threshold failure merges in enforce mode, and does nothing in shadow;
//   3. a retryable merge failure is retried by the sweep, at most every 30 minutes, for 24 hours, and stops
//      when the head changes.

const candidate = "a".repeat(40), moved = "b".repeat(40);
const repository = "esconsulting-io/bugspray";
const repositoryId = 1236490570;
const linearReader: LinearIssueReader = { issueByKey: async () => ({ identifier: "ES-123", url: "https://linear.app/esconsulting/issue/ES-123/add-export",
  title: "Private", createdAt: "2026-11-01T10:00:00Z", team: { key: "ES" }, state: { type: "started", name: "In Progress" } }) };

function world(mode: "shadow" | "enforce") {
  const db = new DatabaseSync(":memory:");
  for (const file of ["0049_automatic_pr_work.sql", "0052_automatic_pr_wait_deadline.sql", "0056_merge_risk_settings.sql", "0057_merge_risk_heads.sql", "0057_merge_risk_heads.sql", "0070_merge_risk_finalized.sql"]) db.exec(readFileSync(new URL(`../../../migrations/${file}`, import.meta.url), "utf8"));
  const setMode = (value: string) => db.prepare(`INSERT INTO merge_risk_settings (repository,mode,threshold,allowed_linear_team_keys,version,update_token,updated_by,updated_at)
    VALUES (?,?,30,'[]',1,'t','admin@example.com','2026-11-01T00:00:00.000Z') ON CONFLICT (repository) DO UPDATE SET mode=excluded.mode`).run(repository, value);
  setMode(mode);
  const sqlite = createSqliteSuiteRegistryStore(db);
  // No stored route impact analysis for the head (the PR gate's table is not part of this check).
  const store: SuiteRegistryStore = { all: (sql, values) => /FROM pr_runs/.test(sql) ? Promise.resolve([]) : sqlite.all(sql, values), batch: commands => sqlite.batch(commands) };
  let time = Date.parse("2026-11-16T12:00:00.000Z");
  const state = {
    head: candidate, open: true, migration: false, coverage: { status: "pending" } as unknown, override: null as string | null,
    merge: { status: "enabled", mechanism: "auto_merge" } as unknown
  };
  const log: (MergeRiskOperation | MergeRiskMergeOperation)[] = [];
  const actions: MergeRiskActions = async (operation) => {
    mergeRiskOperationSchema.parse(operation);
    log.push(operation);
    if (operation.kind === "pr") return { number: 42, state: state.open ? "open" : "closed", title: "ES-123: Add export", created_at: "2026-11-10T10:00:00Z", changed_files: 1, head: { ref: "es-123", sha: state.head } };
    if (operation.kind === "pr-files") return [{ filename: state.migration ? "migrations/0042_add.sql" : "apps/web/src/export.tsx", status: "modified", additions: 4, deletions: 1 }];
    if (operation.kind === "coverage") { if (state.head !== operation.candidate) throw new Error("merge_risk_pr_not_current"); return state.coverage; }
    // Like the broker, a check for a head that is no longer the open head is refused.
    if (state.head !== operation.candidate || !state.open) throw new Error("merge_risk_pr_not_current");
    return { accepted: true };
  };
  const autoMerge: MergeRiskMergeActions = async (operation) => {
    log.push(operation);
    if (operation.kind === "override") return { login: state.override };
    if (operation.kind === "auto-merge") { if (state.merge instanceof Error) throw state.merge; return state.merge; }
    return { status: "not_enabled" };
  };
  const publisher = createMergeRiskPublisher({ actions, autoMerge, store, repositoryId, repository, linearReader, now: () => time });
  const heads = createMergeRiskHeads(store, repository, () => time);
  const completed = () => log.filter((o): o is Extract<MergeRiskCheckOperation, { state: "completed" }> => o.kind === "merge-risk-check" && o.state === "completed");
  const count = (kind: string) => log.filter(o => o.kind === kind).length;
  return { db, store, state, log, publisher, heads, completed, count, setMode, later: (ms: number) => { time += ms; }, row: () => heads.read(42, candidate) };
}
const minutes = (n: number) => n * 60_000;
// A completed workflow run for the head, as GitHub delivers it.
const run = (overrides: { event?: string; headRepository?: number | null; prHead?: string; head?: string } = {}) => ({
  action: "completed", repository: { id: repositoryId, full_name: "EsConsulting-io/Bugspray" },
  workflow_run: { id: 77, event: overrides.event ?? "pull_request", head_sha: overrides.head ?? candidate,
    head_repository: overrides.headRepository === null ? null : { id: overrides.headRepository ?? repositoryId },
    pull_requests: [{ number: 42, head: { sha: overrides.prHead ?? candidate } }] }
});

const warnings: unknown[][] = [], warn = console.warn;
console.warn = (...args: unknown[]) => { warnings.push(args); };
try {
  assert.ok(retryableAutoMergeFailure(AUTO_MERGE_PERMISSION_MISSING) && retryableAutoMergeFailure("auto_merge_not_mergeable") && retryableAutoMergeFailure("auto_merge_http_502")
    && retryableAutoMergeFailure("provider_timeout") && retryableAutoMergeFailure("merge_risk_github_http_429"));
  for (const code of ["auto_merge_head_moved", "auto_merge_check_not_eligible", AUTO_MERGE_REQUIRES_BRANCH_PROTECTION, "auto_merge_override_not_verified", "auto_merge_rejected", undefined]) {
    assert.equal(retryableAutoMergeFailure(code), false, `${code} is final for the head`);
  }

  // 1. Coverage arrives after the score.
  {
    const w = world("shadow");
    await w.publisher.onSuitesPublished(42, candidate, "passed");
    assert.equal(w.completed().length, 1);
    assert.match(mergeRiskCheckOutput(w.completed()[0]).summary, /coverage: CI was still running for this head when scored/);
    assert.equal((await w.row())?.coverage, "pending", "the head is recorded as waiting on coverage");

    // The webhook queues only a pull_request run of this repository, for this head, of a waiting PR.
    assert.deepEqual(await mergeRiskCoverageWakes(w.store, run()), [{ repositoryId, pr: 42, candidate }]);
    for (const [label, other] of [["a push run", run({ event: "push" })], ["a fork's run", run({ headRepository: 99 })], ["a run with no head repository", run({ headRepository: null })],
      ["a run for another head", run({ head: moved, prHead: moved })], ["a PR that moved on", run({ prHead: moved })], ["not a workflow run", { action: "completed" }]] as const) {
      assert.deepEqual(await mergeRiskCoverageWakes(w.store, other), [], label);
    }

    // Another workflow finished first: CI still running, so nothing is published and the one re-score is kept.
    assert.equal(await w.publisher.rescoreCoverage(42, candidate), "still_pending");
    assert.equal(w.completed().length, 1, "no publication while coverage is still pending");
    assert.equal((await w.row())?.coverage_rescored_at, null);
    w.state.coverage = new Error("records_github_http_502");
    assert.equal(await w.publisher.rescoreCoverage(42, candidate), "still_pending", "an unreadable artifact is not a re-score either");

    // CI finished: the head is re-scored once, through the same publication, with the same suites state.
    w.state.coverage = { status: "found", runId: 9001, patchless: 0, files: [{ path: "apps/web/src/export.tsx", changedLines: 4, coveredChangedLines: 4 }] };
    const [first, second] = await Promise.all([w.publisher.rescoreCoverage(42, candidate), w.publisher.rescoreCoverage(42, candidate)]);
    assert.deepEqual([first, second].sort(), ["claimed_elsewhere", "rescored"], "two concurrent wakes re-score once");
    assert.equal(w.completed().length, 2);
    const rescored = w.completed()[1];
    assert.equal(rescored.suites, "passed", "the stored suites state is kept");
    assert.deepEqual(rescored.tests?.coverage, { status: "used", files: 1, changedLines: 4, coveredChangedLines: 4, patchless: 0 });
    assert.ok(rescored.result.score < w.completed()[0].result.score, "covered changed lines lower the score");
    assert.equal((await w.row())?.coverage, "used");

    // And never again: not on another completed run, not from the webhook.
    assert.equal(await w.publisher.rescoreCoverage(42, candidate), "not_waiting");
    assert.deepEqual(await mergeRiskCoverageWakes(w.store, run()), []);
    assert.equal(w.completed().length, 2);

    // A new suites pass for the head reopens the check: the old decision is forgotten, not revisited.
    await w.publisher.onSuitesPublished(42, candidate, "pending");
    assert.equal(await w.row(), null);
    w.db.close();
  }
  // Coverage re-scoring stops when the head moves, and is never claimed for a failed suites run.
  {
    const w = world("shadow");
    await w.publisher.onSuitesPublished(42, candidate, "passed");
    w.state.head = moved;
    assert.equal(await w.publisher.rescoreCoverage(42, candidate), "not_current");
    assert.equal(await w.row(), null, "a head that moved on is forgotten");
    const failed = world("shadow");
    await failed.publisher.onSuitesPublished(42, candidate, "failed");
    assert.equal((await failed.row())?.coverage, null);
    assert.equal(await failed.publisher.rescoreCoverage(42, candidate), "not_waiting");
    w.db.close(); failed.db.close();
  }

  // 2. A human override approved after the check completed.
  {
    const w = world("enforce");
    w.state.migration = true;
    w.state.coverage = { status: "missing" };
    await w.publisher.onSuitesPublished(42, candidate, "passed");
    assert.deepEqual(w.completed()[0].eligibility, { eligible: false, failedGate: "threshold" });
    assert.equal(w.count("override"), 1, "the override is read once at scoring");
    assert.equal((await w.row())?.failed_gate, "threshold");

    // Not due yet: a threshold failure is re-read no more often than every 10 minutes.
    await w.publisher.sweep();
    assert.equal(w.count("override"), 1);
    // Due, but nobody approved yet: one read, nothing published, nothing merged.
    w.later(MERGE_RISK_OVERRIDE_POLL_MS + 1);
    const published = w.completed().length;
    await w.publisher.sweep();
    assert.equal(w.count("override"), 2); assert.equal(w.completed().length, published); assert.equal(w.count("auto-merge"), 0);

    // A maintainer approves the current head: the next sweep publishes the override and requests the merge.
    w.state.override = "maintainer";
    w.later(MERGE_RISK_OVERRIDE_POLL_MS + 1);
    await w.publisher.sweep();
    const [eligible, outcome] = w.completed().slice(-2);
    assert.deepEqual(eligible.eligibility, { eligible: true, failedGate: null }); assert.deepEqual(eligible.override, { login: "maintainer" });
    assert.equal(eligible.result.score, w.completed()[0].result.score, "the override never changes the score");
    assert.deepEqual(outcome.autoMerge, { status: "enabled" });
    assert.equal(w.count("override"), 3, "the override is read once per revisit, not again to publish");
    assert.equal(w.count("auto-merge"), 1, "the eligible check is published, then the merge requested once");
    assert.equal((await w.row())?.failed_gate, null);
    // Done: no further reads or merges for this head.
    w.later(MERGE_RISK_RETRY_INTERVAL_MS + 1);
    await w.publisher.sweep();
    assert.equal(w.count("override"), 3); assert.equal(w.count("auto-merge"), 1);
    w.db.close();
  }
  // Shadow does nothing with a late approval; enforce turned to shadow stops too; a moved head is forgotten.
  {
    const shadow = world("shadow");
    shadow.state.migration = true; shadow.state.coverage = { status: "missing" };
    await shadow.publisher.onSuitesPublished(42, candidate, "passed");
    shadow.state.override = "maintainer";
    const before = shadow.log.length;
    shadow.later(MERGE_RISK_OVERRIDE_POLL_MS + 1);
    await shadow.publisher.sweep();
    assert.equal(shadow.log.length, before, "shadow: the sweep reads nothing, publishes nothing, merges nothing");

    const switched = world("enforce");
    switched.state.migration = true; switched.state.coverage = { status: "missing" };
    await switched.publisher.onSuitesPublished(42, candidate, "passed");
    switched.setMode("shadow"); switched.state.override = "maintainer";
    const seen = switched.log.length;
    switched.later(MERGE_RISK_OVERRIDE_POLL_MS + 1);
    await switched.publisher.sweep();
    assert.equal(switched.log.length, seen, "a repository switched to shadow is not revisited");

    const movedOn = world("enforce");
    movedOn.state.migration = true; movedOn.state.coverage = { status: "missing" };
    await movedOn.publisher.onSuitesPublished(42, candidate, "passed");
    movedOn.state.override = "maintainer"; movedOn.state.head = moved;
    movedOn.later(MERGE_RISK_OVERRIDE_POLL_MS + 1);
    await movedOn.publisher.sweep();
    assert.equal(movedOn.count("override"), 1, "no override read for a head that moved on");
    assert.equal(movedOn.count("auto-merge"), 0);
    assert.equal(await movedOn.row(), null);
    shadow.db.close(); switched.db.close(); movedOn.db.close();
  }

  // 3. A failed merge is retried by the sweep, bounded.
  {
    const w = world("enforce");
    w.state.coverage = { status: "missing" };
    w.state.merge = new Error(AUTO_MERGE_PERMISSION_MISSING);
    await w.publisher.onSuitesPublished(42, candidate, "passed");
    assert.equal(w.count("auto-merge"), 1);
    assert.deepEqual(w.completed().at(-1)?.autoMerge, { status: "failed", code: AUTO_MERGE_PERMISSION_MISSING });
    const since = (await w.row())?.merge_failed_since;
    assert.ok(since);

    // At most every 30 minutes.
    w.later(minutes(5)); await w.publisher.sweep();
    assert.equal(w.count("auto-merge"), 1, "not retried before 30 minutes");
    w.later(MERGE_RISK_RETRY_INTERVAL_MS); await w.publisher.sweep(); await w.publisher.sweep();
    assert.equal(w.count("auto-merge"), 2, "retried once on the next due sweep, and only once");
    assert.equal((await w.row())?.merge_failed_since, since, "the retry window runs from the first failure");

    // The org owner grants Contents: write: the next retry enables auto-merge and the retries stop.
    w.state.merge = { status: "enabled", mechanism: "auto_merge" };
    w.later(MERGE_RISK_RETRY_INTERVAL_MS + 1); await w.publisher.sweep();
    assert.equal(w.count("auto-merge"), 3);
    assert.deepEqual(w.completed().at(-1)?.autoMerge, { status: "enabled" });
    assert.match(mergeRiskCheckOutput(w.completed().at(-1)!).title, /auto-merge enabled$/);
    assert.equal((await w.row())?.merge_failed_since, null);
    w.later(MERGE_RISK_RETRY_INTERVAL_MS + 1); await w.publisher.sweep();
    assert.equal(w.count("auto-merge"), 3, "a successful merge is never requested again");
    w.db.close();
  }
  // Stops after 24 hours of failures.
  {
    const w = world("enforce");
    w.state.coverage = { status: "missing" };
    w.state.merge = new Error("auto_merge_not_mergeable");
    await w.publisher.onSuitesPublished(42, candidate, "passed");
    for (let elapsed = 0; elapsed <= MERGE_RISK_REEVALUATE_WINDOW_MS + minutes(120); elapsed += minutes(5)) { w.later(minutes(5)); await w.publisher.sweep(); }
    const attempts = w.count("auto-merge");
    assert.ok(attempts >= MERGE_RISK_REEVALUATE_WINDOW_MS / (MERGE_RISK_RETRY_INTERVAL_MS + minutes(5)), `retried through the window (${attempts})`);
    assert.ok(attempts <= MERGE_RISK_REEVALUATE_WINDOW_MS / MERGE_RISK_RETRY_INTERVAL_MS + 1, `at most every 30 minutes (${attempts})`);
    w.later(minutes(60)); await w.publisher.sweep();
    assert.equal(w.count("auto-merge"), attempts, "no retry after 24 hours");
    // Rows nothing will revisit are pruned after a week.
    w.later(MERGE_RISK_HEAD_RETENTION_MS); await w.publisher.sweep();
    assert.equal(await w.row(), null);
    w.db.close();
  }
  // Stops on a head change; a final refusal is never retried; shadow never merges.
  {
    const w = world("enforce");
    w.state.coverage = { status: "missing" };
    w.state.merge = new Error(AUTO_MERGE_PERMISSION_MISSING);
    await w.publisher.onSuitesPublished(42, candidate, "passed");
    w.state.head = moved;
    w.later(MERGE_RISK_RETRY_INTERVAL_MS + 1); await w.publisher.sweep();
    assert.equal(w.count("auto-merge"), 1, "no retry for a head that moved on");
    assert.equal(await w.row(), null);
    w.state.head = candidate;
    w.later(MERGE_RISK_RETRY_INTERVAL_MS + 1); await w.publisher.sweep();
    assert.equal(w.count("auto-merge"), 1, "and it stays forgotten");

    const closed = world("enforce");
    closed.state.coverage = { status: "missing" };
    closed.state.merge = new Error("auto_merge_http_502");
    await closed.publisher.onSuitesPublished(42, candidate, "passed");
    closed.state.open = false;
    closed.later(MERGE_RISK_RETRY_INTERVAL_MS + 1); await closed.publisher.sweep();
    assert.equal(closed.count("auto-merge"), 1, "no retry for a closed pull request");

    const final = world("enforce");
    final.state.coverage = { status: "missing" };
    final.state.merge = new Error(AUTO_MERGE_REQUIRES_BRANCH_PROTECTION);
    await final.publisher.onSuitesPublished(42, candidate, "passed");
    assert.equal((await final.row())?.merge_failed_since, null);
    final.later(MERGE_RISK_RETRY_INTERVAL_MS + 1); await final.publisher.sweep();
    assert.equal(final.count("auto-merge"), 1, "a final refusal is not retried");

    const shadow = world("shadow");
    shadow.state.coverage = { status: "missing" };
    await shadow.publisher.onSuitesPublished(42, candidate, "passed");
    shadow.later(MERGE_RISK_RETRY_INTERVAL_MS + 1); await shadow.publisher.sweep();
    assert.equal(shadow.count("auto-merge"), 0, "shadow never merges");
    w.db.close(); closed.db.close(); final.db.close(); shadow.db.close();
  }

  // Everything is best-effort: an unwritable store never breaks the suites publication, and the sweep and
  // the re-score never throw.
  {
    warnings.length = 0;
    const w = world("enforce");
    w.db.exec("DROP TABLE merge_risk_heads");
    w.state.coverage = { status: "missing" };
    await w.publisher.onSuitesPublished(42, candidate, "passed");
    assert.equal(w.count("auto-merge"), 1, "the decision is published and acted on without its row");
    assert.ok(warnings.some(([, d]) => (d as { kind?: string }).kind === "merge_risk_head_unrecorded"));
    await w.publisher.sweep();
    assert.equal(await w.publisher.rescoreCoverage(42, candidate), "failed");
    assert.ok(warnings.every(([, d]) => /^[a-z0-9_:.-]+$/.test(String((d as { cause?: string }).cause))), "logs carry codes only");
    w.db.close();
  }
} finally { console.warn = warn; }
console.log("Merge risk revisit self-check passed: late coverage re-scores once (concurrent wakes, still-pending runs, moved heads), late overrides merge in enforce and do nothing in shadow, retryable merge failures retried every 30 minutes for 24 hours and stop on a head change, final refusals never retried, failures contained");
