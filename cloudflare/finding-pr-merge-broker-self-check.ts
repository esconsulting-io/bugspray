import assert from "node:assert/strict";
import { test } from "node:test";
import { mergeRiskBroker } from "./merge-risk-broker-fixture.js";
import { fakeMergeGitHub } from "../apps/server/src/merge-risk-merge-fixture.js";
import { MERGE_RISK_INSTALLATION as installation, MERGE_RISK_REPOSITORY as repository, MERGE_RISK_CANDIDATE as sha } from "../apps/server/src/merge-risk-fixture.js";

test("branch metadata broker enforces tenant installation ownership without exposing installation merges", async () => {
  const { database, call } = await mergeRiskBroker([]);
  const github = fakeMergeGitHub(), restore = github.install();
  const target = { pullRequestUrl: `https://github.com/${repository.fullName}/pull/42`, expectedHeadSha: sha };
  try {
    assert.equal((await call("pull-request/readiness", null, "other", target)).status, 403);
    assert.equal(github.state.calls.length, 0);
    assert.equal((await call("pull-request/merge", null, "esconsulting", target)).status, 404);
    assert.equal((await call("pull-request/readiness", null, "esconsulting", {...target,expectedHeadSha:""})).status,200);
    github.state.pr.mergeable_state = "behind";
    assert.equal((await call("pull-request/readiness", null, "esconsulting", target)).body.canUpdate, true);
    for (const route of ["pull-request/update", "pull-request/state"])
      assert.equal((await call(route, null, "esconsulting", target)).status, 404);
  } finally { restore(); database.close(); }
});

test("personal review broker refuses another tenant's installation and foreign OAuth callbacks", async () => {
  const { database, call } = await mergeRiskBroker([]);
  try {
    const operation = { kind: "submit", review: { event: "APPROVE", body: "" }, installationId: installation, token: "human-token", login: "alex", url: "https://github.com/northstar/portal/pull/1", sha };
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

test("PR state broker rejects foreign installations, invalid stages and missing OAuth", async () => {
  const { database, call } = await mergeRiskBroker([]);
  const target = { kind: "state", installationId: installation, token: "human-token", login: "alex",
    url: `https://github.com/${repository.fullName}/pull/42`, sha, expectedState: "open", state: "draft" };
  try {
    assert.equal((await call("user-review", target, "other")).status, 403);
    assert.equal((await call("user-review", { ...target, state: "merged" })).status, 400);
    assert.equal((await call("user-review", target)).status, 409);
  } finally { database.close(); }
});

test("broker changes PR status as the verified GitHub user and records attribution", async () => {
  const { database, env, call } = await mergeRiskBroker([]);
  const github = fakeMergeGitHub(), restore = github.install(), fakeFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (path === "/user" || path === "/graphql" || path.endsWith("/pulls/42"))
      assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer human-token");
    if (path === "/user") return Response.json({ login: "alex" });
    return fakeFetch(input, init);
  };
  try {
    const target = { kind: "state", installationId: installation, token: "human-token", login: "alex",
      url: `https://github.com/${repository.fullName}/pull/42`, sha, expectedState: "open", state: "draft" };
    const bindings = { ...env, BUGSPRAY_GITHUB_USER_CLIENT_ID: "client", BUGSPRAY_GITHUB_USER_CLIENT_SECRET: "secret" };
    assert.deepEqual(await call("user-review", target, "esconsulting", {}, bindings), { status: 200, body: { state: "draft" } });
    const audit = database.prepare("SELECT target FROM broker_audit_events WHERE action='CHANGE_LINKED_PULL_REQUEST_STATE' AND status=200").get();
    assert.match(String(audit?.target), /open -> draft by alex/);
  } finally { restore(); database.close(); }
});
