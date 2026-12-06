import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { mergeRiskOperationSchema, type MergeRiskActions, type MergeRiskOperation } from "./merge-risk-github.js";
import { MERGE_RISK_STRANDED_GRACE_MS, MERGE_RISK_STRANDED_WINDOW_MS, createMergeRiskHeads } from "./merge-risk-heads.js";
import { createMergeRiskPublisher } from "./merge-risk-runtime.js";
import type { LinearIssueReader } from "./merge-risk-ticket.js";
import { createSqliteSuiteRegistryStore } from "./suite-registry-sqlite.js";
import type { SuiteRegistryStore } from "./suite-registry-store.js";

// Finishing merge-risk checks the suites flow left in progress, against the real migrations on SQLite:
//   1. suites passed but the merge-risk publish after them was lost (the PR merged mid-publish): the sweep scores
//      the merged head once, and never merges or retries it;
//   2. the PR closed while its suites still ran (superseded): the check completes as unavailable;
//   3. a head still inside the grace period, one with a recorded decision, one with an unsettled product row,
//      and one older than the window are left alone;
//   4. shadow mode finalizes too, and a failed attempt is not retried.

const repository = "esconsulting-io/bugspray";
const sha = (c: string) => c.repeat(40);
const linearReader: LinearIssueReader = { issueByKey: async () => null };

function world() {
  const db = new DatabaseSync(":memory:");
  for (const file of ["0049_automatic_pr_work.sql", "0052_automatic_pr_wait_deadline.sql", "0056_merge_risk_settings.sql", "0057_merge_risk_heads.sql", "0070_merge_risk_finalized.sql", "0070_merge_risk_finalized.sql"]) {
    db.exec(readFileSync(new URL(`../../../migrations/${file}`, import.meta.url), "utf8"));
  }
  db.prepare(`INSERT INTO merge_risk_settings (repository,mode,threshold,allowed_linear_team_keys,version,update_token,updated_by,updated_at)
    VALUES (?,'shadow',30,'[]',1,'t','admin@example.com','2026-11-01T00:00:00.000Z')`).run(repository);
  const sqlite = createSqliteSuiteRegistryStore(db);
  const store: SuiteRegistryStore = { all: (sql, values) => /FROM pr_runs/.test(sql) ? Promise.resolve([]) : sqlite.all(sql, values), batch: commands => sqlite.batch(commands) };
  let time = Date.parse("2026-12-06T12:00:00.000Z");
  const prs = new Map<number, { sha: string; open: boolean }>();
  const log: MergeRiskOperation[] = [];
  let failChecks = false;
  const actions: MergeRiskActions = async (operation) => {
    mergeRiskOperationSchema.parse(operation);
    log.push(operation);
    const pr = prs.get(operation.pr)!;
    if (operation.kind === "pr") return { number: operation.pr, state: pr.open ? "open" : "closed", merged: !pr.open, title: "Add export", created_at: "2026-12-01T10:00:00Z", changed_files: 1, head: { ref: "x", sha: pr.sha } };
    if (operation.kind === "pr-files") return [{ filename: "apps/web/src/export.tsx", status: "modified", additions: 4, deletions: 1 }];
    if (operation.kind === "coverage") return { status: "missing" };
    if (failChecks) throw new Error("merge_risk_github_http_502");
    // Like the broker now: the current head may be settled closed; only reopening needs it open.
    if (pr.sha !== operation.candidate || (operation.kind === "merge-risk-check" && operation.state === "pending" && !pr.open)) throw new Error("merge_risk_pr_not_current");
    return { accepted: true };
  };
  const autoMerge = async () => { throw new Error("nothing merges in this check"); };
  const publisher = createMergeRiskPublisher({ actions, autoMerge, store, repositoryId: 1297041459, repository, linearReader, now: () => time });
  const work = (pr: number, candidate: string, state: string, updatedAt: number, product = "p1") => db.prepare(`INSERT INTO automatic_pr_work
    (product_id,workspace_id,repository,pull_request_number,candidate_commit,policy_digest,state,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)`)
    .run(product, "w", repository, pr, candidate, "d", state, new Date(updatedAt).toISOString(), new Date(updatedAt).toISOString());
  const checks = (pr: number) => log.filter((o): o is Extract<MergeRiskOperation, { kind: "merge-risk-check" }> => o.kind === "merge-risk-check" && o.pr === pr);
  return { db, store, prs, log, publisher, work, checks, now: () => time, later: (ms: number) => { time += ms; }, failChecks: (v: boolean) => { failChecks = v; },
    finalized: () => db.prepare("SELECT pull_request_number AS pr, outcome FROM merge_risk_finalized ORDER BY pr").all().map(r => ({ ...r })) };
}

const warn = console.warn, info = console.info;
console.warn = () => {}; console.info = () => {};
try {
  const w = world();
  const settled = w.now() - MERGE_RISK_STRANDED_GRACE_MS - 60_000;
  // 1. Passed, then merged before the merge-risk publish: scored as merged, never merged again.
  w.prs.set(534, { sha: sha("a"), open: false }); w.work(534, sha("a"), "passed", settled);
  // 2. Closed while suites ran.
  w.prs.set(527, { sha: sha("b"), open: false }); w.work(527, sha("b"), "superseded", settled - 1000);
  // 3. Not yet: inside the grace period; another product still collecting; too old; already decided.
  w.prs.set(600, { sha: sha("c"), open: true }); w.work(600, sha("c"), "passed", w.now() - 60_000);
  w.prs.set(601, { sha: sha("d"), open: true }); w.work(601, sha("d"), "passed", settled); w.work(601, sha("d"), "collecting", settled, "p2");
  w.prs.set(602, { sha: sha("e"), open: false }); w.work(602, sha("e"), "passed", w.now() - MERGE_RISK_STRANDED_WINDOW_MS - 60_000);
  w.prs.set(603, { sha: sha("f"), open: true }); w.work(603, sha("f"), "failed", settled);
  await w.publisher.onSuitesPublished(603, sha("f"), "failed");
  const before603 = w.checks(603).length;

  await w.publisher.sweep();
  const scored = w.checks(534).filter(o => o.state === "completed");
  assert.equal(scored.length, 1, "the merged head is scored once");
  assert.equal(scored[0].state === "completed" && scored[0].suites, "passed");
  assert.equal(w.checks(527).at(-1)?.state, "unavailable", "a head whose suites never settled completes as unavailable");
  { const last = w.checks(527).at(-1); assert.equal(last?.state === "unavailable" ? last.cause : null, "suites_did_not_settle"); }
  assert.equal(w.checks(600).length + w.checks(601).length + w.checks(602).length, 0, "grace, unsettled and old heads are left alone");
  assert.equal(w.checks(603).length, before603, "a head with a recorded decision is not finalized");
  assert.deepEqual(w.finalized(), [{ pr: 527, outcome: "suites_did_not_settle" }, { pr: 534, outcome: "scored_passed" }]);
  assert.ok(await createMergeRiskHeads(w.store, repository, w.now).read(534, sha("a")), "the scored head is recorded like any other");

  // Each head is finished once: a second sweep publishes nothing new.
  const published = w.log.length;
  await w.publisher.sweep();
  assert.equal(w.log.filter(o => o.kind === "merge-risk-check").length, w.log.slice(0, published).filter(o => o.kind === "merge-risk-check").length, "no head is finished twice");

  // The grace period ends: the head scores; a failing publish is recorded and not retried.
  w.later(MERGE_RISK_STRANDED_GRACE_MS);
  w.failChecks(true);
  await w.publisher.sweep();
  assert.deepEqual(w.finalized().map((r: any) => r.pr), [527, 534, 600], "the attempt is claimed even when the publish fails");
  w.failChecks(false);
  const attempts = w.checks(600).length;
  await w.publisher.sweep();
  assert.equal(w.checks(600).length, attempts, "a failed finalize is not retried in a loop");
} finally {
  console.warn = warn; console.info = info;
}
console.log("Merge risk finalize self-check passed: stranded merged heads scored once without merging, unsettled heads completed as unavailable, grace/window/unsettled/decided heads left alone, one attempt per head");
