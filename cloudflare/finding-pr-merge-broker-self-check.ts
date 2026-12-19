import assert from "node:assert/strict";
import { test } from "node:test";
import { mergeRiskBroker } from "./merge-risk-broker-fixture.js";
import { fakeMergeGitHub } from "../apps/server/src/merge-risk-merge-fixture.js";
import { MERGE_RISK_REPOSITORY as repository, MERGE_RISK_CANDIDATE as sha } from "../apps/server/src/merge-risk-fixture.js";

test("manual merge broker enforces tenant installation ownership and audits successful and refused attempts", async () => {
  const { database, call } = await mergeRiskBroker([]);
  const github = fakeMergeGitHub(), restore = github.install();
  const target = { pullRequestUrl: `https://github.com/${repository.fullName}/pull/42`, expectedHeadSha: sha };
  try {
    for (const operation of ["merge", "update", "readiness"]) assert.equal((await call(`pull-request/${operation}`, null, "other", target)).status, 403);
    assert.equal(github.state.calls.length, 0);
    assert.equal((await call("pull-request/merge", null, "esconsulting", { ...target, expectedHeadSha: "invalid" })).status, 400);
    assert.equal(github.state.calls.length, 0);
    github.state.pr.head.sha = "b".repeat(40);
    assert.equal((await call("pull-request/merge", null, "esconsulting", target)).body.error, "auto_merge_head_moved");
    assert.equal(github.state.merges.length, 0);
    github.state.pr.head.sha = sha;
    assert.deepEqual(await call("pull-request/merge", null, "esconsulting", target), { status: 200, body: { status: "merged" } });
    github.state.pr.merged = false; github.state.pr.state = "open"; github.state.pr.mergeable_state = "behind";
    const readiness = await call("pull-request/readiness", null, "esconsulting", target);
    assert.equal(readiness.body.canUpdate, true);
    assert.deepEqual(await call("pull-request/update", null, "esconsulting", target), { status: 202, body: { status: "updating" } });
    assert.equal((await call("pull-request/merge", null, "esconsulting", target)).body.error, "auto_merge_head_moved");
    assert.equal(database.prepare("SELECT status FROM broker_audit_events WHERE action='UPDATE_LINKED_PULL_REQUEST'").get()?.status, 202);
    assert.deepEqual(database.prepare("SELECT status FROM broker_audit_events WHERE action='MERGE_LINKED_PULL_REQUEST' ORDER BY rowid").all().map(row => row.status), [409, 200, 409]);
  } finally { restore(); database.close(); }
});


test("personal review broker refuses another tenant's installation and foreign OAuth callbacks", async () => {
  const { database, call } = await mergeRiskBroker([]);
  try {
    const operation = { kind: "submit", review: { event: "APPROVE", body: "" }, installationId: 77, token: "human-token", login: "alex", url: "https://github.com/northstar/portal/pull/1", sha };
    assert.equal((await call("user-review", operation, "other")).status, 403);
    const {sha: _sha, review: _review, ...target}=operation;
    assert.equal((await call("user-review", {...target,kind:"context"}, "other")).status,403);
    assert.equal((await call("user-review", {...operation,review:{event:"COMMENT",body:"  "}})).status,400);
    assert.equal((await call("user-review", {...operation,review:{event:"REQUEST_CHANGES",body:""}})).status,400);
    assert.equal((await call("user-review", { kind: "exchange", code: "code", verifier: "a".repeat(64), redirectUri: "https://evil.test/api/github-review/callback" })).status, 400);
  } finally { database.close(); }
});

test("PR state broker checks tenant ownership and applies installation-authorized transitions", async () => {
  const {database,call} = await mergeRiskBroker([]); const github = fakeMergeGitHub(), restore = github.install();
  const target = {pullRequestUrl:`https://github.com/${repository.fullName}/pull/42`,expectedHeadSha:sha,expectedState:"open",state:"draft"};
  try {
    assert.equal((await call("pull-request/state", null, "other", target)).status,403);assert.equal(github.state.calls.length,0);
    assert.equal((await call("pull-request/state", null, "esconsulting", {...target,state:"merged"})).status,400);
    assert.deepEqual(await call("pull-request/state",null,"esconsulting",target),{status:200,body:{state:"draft"}});
    assert.equal(database.prepare("SELECT status FROM broker_audit_events WHERE action='CHANGE_LINKED_PULL_REQUEST_STATE'").get()?.status,200);
  } finally {restore();database.close();}
});
