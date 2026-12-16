import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { createSqliteSuiteRegistryStore } from "./suite-registry-sqlite.js";
import { readAutomaticCheck, recordsCheckDisplay } from "./automatic-check-read.js";
import type { SuiteCiReport } from "../../shared/suite-ci-delivery.js";

const db = new DatabaseSync(":memory:");
for (const name of readdirSync(new URL("../../../migrations/", import.meta.url)).filter(n => n.endsWith(".sql")).sort()) db.exec(readFileSync(new URL(`../../../migrations/${name}`, import.meta.url), "utf8"));
const store = createSqliteSuiteRegistryStore(db);
const scope = { workspaceId: "syncly", repository: "synclyus/snc-spa", productId: "87f62a55-8d3a-4a29-bad8-bbf07da8328e" };
const recordsContext = { store, scope, pr: 3731, display: recordsCheckDisplay };
const old = "a".repeat(40), head = "b".repeat(40);
const work = (s: typeof scope, pr: number, candidate: string, digest: string, state: string, reason: string | null, requestId: string | null, updated: string) =>
  db.prepare("INSERT INTO automatic_pr_work (workspace_id,repository,product_id,pull_request_number,candidate_commit,policy_digest,state,reason,request_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
    .run(s.workspaceId, s.repository, s.productId, pr, candidate, digest, state, reason, requestId, updated, updated);
const request = (pr: number, candidate: string, requestId: string, created: string) =>
  db.prepare("INSERT INTO automatic_pr_requests (workspace_id,repository,product_id,pull_request_number,candidate_commit,policy_digest,request_id,created_at) VALUES (?,?,?,?,?,?,?,?)")
    .run(scope.workspaceId, scope.repository, scope.productId, pr, candidate, "d".repeat(64), requestId, created);
const r1 = "1".repeat(64), r2 = "2".repeat(64), r3 = "3".repeat(64);
work(scope, 3731, old, "c".repeat(64), "superseded", "standing_policy_changed", null, "2026-11-09T13:00:00.000Z");
work(scope, 3731, old, "d".repeat(64), "superseded", "candidate_or_eligibility_changed", r1, "2026-11-09T14:00:00.000Z");
work(scope, 3731, head, "d".repeat(64), "failed", "attempt_failed", r3, "2026-11-09T15:30:00.000Z");
request(3731, old, r1, "2026-11-09T13:50:00.000Z"); request(3731, head, r2, "2026-11-09T15:00:00.000Z"); request(3731, head, r3, "2026-11-09T15:20:00.000Z");
// Other products and other PRs never leak into the page.
work({ ...scope, productId: "other" }, 3731, head, "d".repeat(64), "passed", null, null, "2026-11-09T16:00:00.000Z");
work(scope, 9999, head, "d".repeat(64), "passed", null, null, "2026-11-09T16:00:00.000Z");

const reported = (requestId: string, status: string, artifactUrl?: string) => ({ request: { requestId, attempt: 1 }, status, deliveryStatus: "delivered", blockers: [], evidenceDigest: null,
  suites: [{ suiteId: "syncly-smoke", status: "passed" }, { suiteId: "records-filter", status }],
  receipt: artifactUrl ? { status, reason: null, artifactUrl, runId: "42623011231", runAttempt: 1, suites: [] } : null });
const report = async () => ({ attempts: [reported(r3, "failed"), reported(r2, "failed", "https://evil.example/actions/runs/1")], hasMore: false, canSkip: false, canAutoMerge: false } as unknown as SuiteCiReport);
let looked: string[] = [];
const runs = async (ids: string[]) => { looked = ids; return new Map([[r3, { runId: 42623011231, status: "completed", conclusion: "failure", url: "https://github.com/SynclyUS/snc-spa/actions/runs/42623011231" }]]); };

let check = await readAutomaticCheck({ ...recordsContext, candidate: head, report, runs });
assert.ok(check);
assert.equal(check.state, "failed"); assert.equal(check.reason, "attempt_failed"); assert.equal(check.requestId, r3);
assert.equal(check.attempt?.status, "failed");
assert.equal(check.attempt?.runUrl, "https://github.com/SynclyUS/snc-spa/actions/runs/42623011231", "a receipt-less failure still links its run, found by dispatch title");
assert.deepEqual(check.history!.requests.map(r => r.requestId), [r3, r2, r1], "every request for the PR, newest first");
assert.equal(check.history!.requests[1].run, undefined, "a foreign receipt URL is dropped");
assert.deepEqual(looked, [r3, r2, r1]);
assert.equal(check.history!.requests[0].runTitle, `Records request ${r3}`);
assert.deepEqual(check.history!.commits, [{ candidate: old, state: "superseded", reason: "candidate_or_eligibility_changed", updatedAt: "2026-11-09T14:00:00.000Z" }], "other commits once each, newest row");
assert.equal(check.history!.workflowUrl, "https://github.com/SynclyUS/snc-spa/actions/workflows/e2e-evals.yml");
assert.deepEqual(check.history!.unavailable, []);

// GitHub outages leave the stored verdict readable and name what is missing, as codes only.
check = await readAutomaticCheck({ ...recordsContext, candidate: head, report: async () => { throw new Error("standing_policy_disabled"); }, runs: async () => { throw new TypeError("fetch failed: https://api.github.com/secret"); } });
assert.equal(check?.reason, "attempt_failed"); assert.equal(check?.attempt, null); assert.equal(check?.attemptError, "standing_policy_disabled");
assert.deepEqual(check?.history!.unavailable, ["ci_report:standing_policy_disabled", "records_runs:unexpected_error"]);

assert.equal((await readAutomaticCheck({ ...recordsContext, candidate: "e".repeat(40) })), null, "unknown commit is not found");
assert.equal((await readAutomaticCheck({ ...recordsContext, scope: { ...scope, productId: "missing" }, candidate: head })), null, "scope comes from settings");
check = await readAutomaticCheck({ ...recordsContext, candidate: old });
assert.equal(check?.state, "superseded", "an old check link keeps its own commit");
console.log("Automatic check read: stored verdict first, scoped rows, full request history, dispatch-title run links, fail-soft enrichment passed; offline");
