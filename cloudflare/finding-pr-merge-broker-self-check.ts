import assert from "node:assert/strict";
import { test } from "node:test";
import { mergeRiskBroker } from "./merge-risk-broker-fixture.js";
import { fakeMergeGitHub } from "../apps/server/src/merge-risk-merge-fixture.js";
import { MERGE_RISK_REPOSITORY as repository, MERGE_RISK_CANDIDATE as sha } from "../apps/server/src/merge-risk-fixture.js";

test("branch metadata broker enforces tenant installation ownership without exposing installation merges", async () => {
  const { database, call } = await mergeRiskBroker([]);
  const github = fakeMergeGitHub(), restore = github.install();
  const target = { pullRequestUrl: `https://github.com/${repository.fullName}/pull/42`, expectedHeadSha: sha };
  try {
    for (const operation of ["update", "readiness"]) assert.equal((await call(`pull-request/${operation}`, null, "other", target)).status, 403);
    assert.equal(github.state.calls.length, 0);
    assert.equal((await call("pull-request/merge", null, "esconsulting", target)).status, 404);
    assert.equal((await call("pull-request/readiness", null, "esconsulting", {...target,expectedHeadSha:""})).status,200);
    github.state.pr.mergeable_state = "behind";
    assert.equal((await call("pull-request/readiness", null, "esconsulting", target)).body.canUpdate, true);
    assert.deepEqual(await call("pull-request/update", null, "esconsulting", target), { status: 202, body: { status: "updating" } });
    assert.equal(database.prepare("SELECT status FROM broker_audit_events WHERE action='UPDATE_LINKED_PULL_REQUEST'").get()?.status, 202);
  } finally { restore(); database.close(); }
});

test("personal review broker refuses another tenant's installation and foreign OAuth callbacks", async () => {
  const { database, call } = await mergeRiskBroker([]);
  try {
    const operation = { kind: "submit", review: { event: "APPROVE", body: "" }, installationId: 77, token: "human-token", login: "alex", url: "https://github.com/northstar/portal/pull/1", sha };
    assert.equal((await call("user-review", operation, "other")).status, 403);
    const {sha: _sha, review: _review, ...target}=operation;
    assert.equal((await call("user-review", {...target,kind:"context"}, "other")).status,403);
    assert.equal((await call("user-review", {...target,kind:"merge-context"}, "other")).status,403);
    assert.equal((await call("user-review", {...target,kind:"merge",sha,method:"squash",bypassRules:false}, "other")).status,403);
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
