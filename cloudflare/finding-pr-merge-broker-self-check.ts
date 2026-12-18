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
    assert.equal((await call("pull-request/merge", null, "other", target)).status, 403);
    assert.equal(github.state.calls.length, 0);
    assert.equal((await call("pull-request/merge", null, "esconsulting", { ...target, expectedHeadSha: "invalid" })).status, 400);
    assert.equal(github.state.calls.length, 0);
    github.state.pr.head.sha = "b".repeat(40);
    assert.equal((await call("pull-request/merge", null, "esconsulting", target)).body.error, "auto_merge_head_moved");
    assert.equal(github.state.merges.length, 0);
    github.state.pr.head.sha = sha;
    assert.deepEqual(await call("pull-request/merge", null, "esconsulting", target), { status: 200, body: { status: "merged" } });
    assert.deepEqual(database.prepare("SELECT status FROM broker_audit_events WHERE action='MERGE_LINKED_PULL_REQUEST' ORDER BY rowid").all().map(row => row.status), [409, 200]);
  } finally { restore(); database.close(); }
});
