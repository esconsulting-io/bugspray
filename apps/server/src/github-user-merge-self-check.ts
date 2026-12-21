import { findingPrTestApp, findingPrTestStore } from "./finding-pr-route-fixture.js";
import assert from "node:assert/strict";
import { test } from "node:test";
import { once } from "node:events";
import express from "express";
import { DatabaseSync } from "node:sqlite";
import { githubUserMerge, type GitHubUserRequest, type GitHubUserMergeOperation } from "./github-user-merge.js";
import { registerFindingPrReviewRoutes } from "./finding-pr-review.js";
import { encryptJson } from "./cloudflare-storage.js";
import { tenantRoleAllowsRequest } from "./tenant-authorization.js";

const sha = "b".repeat(40), url = "https://github.com/northstar/portal/pull/1";
function provider() {
  const pr = { headRefOid: sha, state: "OPEN", isDraft: false, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", viewerCanMergeAsAdmin: false, mergeQueueEntry: null as { id: string } | null };
  const repo = { permissions: { push: true }, allow_merge_commit: true, allow_squash_merge: true, allow_rebase_merge: true };
  let result = { status: "merged", details: {} as { uuid?: string; message?: string } };
  const writes: unknown[] = [];
  const request: GitHubUserRequest = async (endpoint, token, body, method) => {
    assert.equal(token, "human-token");
    if (endpoint.endsWith("/graphql")) return { data: { repository: { pullRequest: pr } } };
    if (endpoint.endsWith("/repos/northstar/portal")) return repo;
    if (method === "PUT") writes.push(body);
    return result;
  };
  return { pr, repo, writes, result: (value: typeof result) => { result = value; }, run: (operation: GitHubUserMergeOperation) => githubUserMerge({ request, apiUrl: "https://github.invalid", base: "https://github.invalid/repos/northstar/portal/pulls/1", repository: "northstar/portal", number: 1, token: "human-token", login: "alex", operation }) };
}
for (const method of ["squash", "merge", "rebase"] as const) test(`personal merge uses the human and repository-enabled ${method} method without Bugspray protection gates`, async () => {
  const fake = provider();
  const context = (await fake.run({ kind: "merge-context" })).mergeContext!;
  assert.equal(context.canMerge, true); assert.equal(context.canBypass, false);
  assert.deepEqual((await fake.run({ kind: "merge", sha, method, bypassRules: false })).mergeResult, { status: "merged", message: undefined });
  assert.deepEqual(fake.writes, [{ sha, merge_method: method, merge_action: "default", bypass_rules: false }]);
});
test("personal merge exposes optional overrides and never silently applies one", async () => {
  const fake = provider(); fake.pr.mergeStateStatus = "BLOCKED";
  await assert.rejects(fake.run({ kind: "merge", sha, method: "squash", bypassRules: true }), /cannot override/);
  assert.equal(fake.writes.length, 0);
  fake.pr.viewerCanMergeAsAdmin = true;
  assert.equal((await fake.run({ kind: "merge-context" })).mergeContext?.canBypass, true);
  await fake.run({ kind: "merge", sha, method: "squash", bypassRules: false });
  await fake.run({ kind: "merge", sha, method: "squash", bypassRules: true });
  assert.deepEqual(fake.writes.map(value => (value as { bypass_rules: boolean }).bypass_rules), [false, true]);
});
test("personal merge refuses moved heads, disabled methods, read access, drafts, conflicts and closed PRs", async () => {
  const fake = provider(), action = { kind: "merge" as const, sha, method: "squash" as const, bypassRules: false };
  fake.pr.headRefOid = "c".repeat(40); await assert.rejects(fake.run(action), /commit changed/); fake.pr.headRefOid = sha;
  fake.repo.allow_squash_merge = false; await assert.rejects(fake.run(action), /no longer enabled/); fake.repo.allow_squash_merge = true;
  fake.repo.permissions.push = false; await assert.rejects(fake.run(action), /permission/); fake.repo.permissions.push = true;
  for (const [key, value] of [["isDraft", true], ["mergeable", "CONFLICTING"], ["state", "CLOSED"]] as const) {
    const previous = fake.pr[key]; Object.assign(fake.pr, { [key]: value });
    await assert.rejects(fake.run(action)); Object.assign(fake.pr, { [key]: previous });
  }
  assert.equal(fake.writes.length, 0);
});
test("personal merge distinguishes pending, queued, failed and merged results without repeating writes", async () => {
  const fake = provider(), requestId = "630b9d5e-3f2a-4f7e-8b0c-2d5f9a8c1e42";
  fake.result({ status: "pending", details: { uuid: requestId } });
  assert.equal((await fake.run({ kind: "merge", sha, method: "squash", bypassRules: false })).mergeResult?.requestId, requestId);
  fake.result({ status: "failed", details: { message: "Required approval is missing." } });
  const failed = await fake.run({ kind: "merge-context", requestId });
  assert.equal(failed.mergeResult?.status, "failed"); assert.match(failed.mergeContext!.reason!, /approval/);
  fake.result({ status: "enqueued", details: {} }); fake.pr.mergeQueueEntry = { id: "queue-entry" };
  const queued = await fake.run({ kind: "merge-context", requestId });
  assert.equal(queued.mergeContext?.canMerge, false); assert.equal(queued.mergeResult?.status, "enqueued");
  assert.equal(fake.writes.length, 1);
});
for (const adapter of ["sqlite", "d1"] as const) test(`${adapter}: personal merges require a writing role and bind the current PR`, async () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE findings(id TEXT, archived_at TEXT); CREATE TABLE repro_runs(id TEXT, finding_id TEXT, verification_pull_request_url TEXT); CREATE TABLE settings(id INTEGER, github_installation_id INTEGER); CREATE TABLE audit_events(id TEXT, actor TEXT, action TEXT, target TEXT, status INTEGER, created_at TEXT);
    INSERT INTO findings VALUES('f',NULL); INSERT INTO repro_runs VALUES('r','f','${url}'); INSERT INTO settings VALUES(1,77);`);
  let role = "read_only", actor = "alex", service = false, calls = 0;
  const key = Buffer.alloc(32, 3).toString("base64url"), origin = "http://localhost";
  const store = findingPrTestStore(db, adapter);
  const app = findingPrTestApp(() => ({ bugsprayIdentity: { id: actor, role }, bugsprayServiceToken: service ? { id: "service" } : undefined }));
  registerFindingPrReviewRoutes(app, { store, origin, key, perform: async operation => {
    if (operation.kind !== "merge") throw new Error("Unexpected operation");
    calls++; assert.equal(operation.sha, sha); assert.equal(operation.token, "human-token"); assert.equal(operation.installationId, 77);
    return { mergeResult: { status: "merged" } };
  } });
  app.use((error: {status?:number;message:string}, _req:express.Request, res:express.Response, _next:express.NextFunction) => res.status(error.status || 500).json({ error:error.message }));
  const server = app.listen(0, "127.0.0.1"); await once(server, "listening");
  const endpoint = `http://127.0.0.1:${(server.address() as {port:number}).port}/api/repro-runs/r/merge-pull-request`;
  const cookie = `bugspray_github_reviewer=${await encryptJson(key, { origin, actor, token: "human-token", login: "alex-github", expires: Date.now() + 60000 })}`;
  const input = { expectedHeadSha: sha, expectedPullRequestUrl: url, reviewer: "alex-github", method: "squash", bypassRules: false };
  const post = (body = input, authorized = true) => fetch(endpoint, { method: "POST", headers: { "Content-Type":"application/json", ...(authorized ? { Cookie:cookie } : {}) }, body:JSON.stringify(body) });
  try {
    for (const value of ["read_only", "reviewer", "admin", "owner"] as const) {
      role = value; assert.equal(tenantRoleAllowsRequest(value, "POST", "/api/repro-runs/r/merge-pull-request"), value !== "read_only");
      assert.equal((await post()).status, value === "read_only" ? 403 : 200);
    }
    assert.equal(calls, 3);
    const validCalls = calls;
    service = true; assert.equal((await post()).status, 403); service = false;
    actor = "someone-else"; assert.equal((await post()).status, 409); actor = "alex";
    assert.equal((await post(input, false)).status, 409);
    assert.equal((await post({ ...input, reviewer: "other" })).status, 409);
    db.exec("UPDATE repro_runs SET verification_pull_request_url='https://github.com/northstar/portal/pull/2'");
    assert.equal((await post()).status, 409);
    db.exec(`UPDATE repro_runs SET verification_pull_request_url='${url}'; UPDATE findings SET archived_at='2026-12-18'`);
    assert.equal((await post()).status, 404); assert.equal(calls, validCalls);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(db.prepare("SELECT actor FROM audit_events WHERE status=200").get()?.actor, "alex-github");
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); db.close(); }
});
