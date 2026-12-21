import { findingPrTestApp, findingPrTestStore } from "./finding-pr-route-fixture.js";
import assert from "node:assert/strict";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { githubPullRequestIdentity } from "../../shared/github-pull-request.js";
import express from "express";
import { registerFindingPrMergeRoute } from "./finding-pr-merge.js";
import { githubUserReview } from "./github-user-review.js";
import { encryptJson } from "./cloudflare-storage.js";
import { registerFindingPrReviewRoutes } from "./finding-pr-review.js";
import type { GitHubPrStateChange } from "../../shared/github-pull-request.js";
import { linkedPullRequestReadiness } from "./merge-risk-merge.js";
import { fakeMergeGitHub } from "./merge-risk-merge-fixture.js";
import { MERGE_RISK_CANDIDATE as sha, MERGE_RISK_INSTALLATION as installation, MERGE_RISK_REPOSITORY as repository, mergeRiskAppConfig } from "./merge-risk-fixture.js";
import { tenantRoleAllowsRequest } from "./tenant-authorization.js";
import type { SuiteRegistryStore } from "./suite-registry-store.js";

const url = `https://github.com/${repository.fullName}/pull/42`;
const config = mergeRiskAppConfig();

for (const adapter of ["sqlite", "d1"] as const) test(`${adapter}: persisted links, role checks, errors and audit survive real HTTP`, async () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE findings(id TEXT PRIMARY KEY, archived_at TEXT);
    CREATE TABLE repro_runs(id TEXT PRIMARY KEY, finding_id TEXT, verification_pull_request_url TEXT, verification_commit_sha TEXT);
    CREATE TABLE settings(id INTEGER PRIMARY KEY, github_installation_id INTEGER);
    CREATE TABLE audit_events(id TEXT PRIMARY KEY, actor TEXT, action TEXT, target TEXT, status INTEGER, created_at TEXT);
    INSERT INTO findings VALUES ('finding', NULL); INSERT INTO settings VALUES(1, ${installation});`);
  db.prepare("INSERT INTO repro_runs VALUES('run', 'finding', ?, ?)").run(url, sha);
  const store: SuiteRegistryStore = findingPrTestStore(db, adapter);
  let role = "admin", service = false, calls = 0;
  const app = findingPrTestApp(() => ({ bugsprayIdentity: service ? undefined : { id: "alex", role }, bugsprayServiceToken: service ? { id: "token" } : undefined }));
  registerFindingPrMergeRoute(app, { store,
    readiness: async () => ({ state: "ready", pullRequestState: "open", diff: null, checks: null, checkDetails: null, reviewDecision: null, headSha: sha, baseBranch: "main", linkedHeadMatches: true, canMerge: true, canUpdate: false }),
  });
  const origin = "http://localhost", key = Buffer.alloc(32, 7).toString("base64url");
  const cookie = "bugspray_github_reviewer=" + await encryptJson(key, { actor: "alex", origin, login: "alex-gh", token: "personal", expires: Date.now() + 60000 });
  registerFindingPrReviewRoutes(app, { store, origin, key, perform: async operation => {
    calls++;
    assert.equal(operation.kind, "state");
    assert.deepEqual([operation.token, operation.login, operation.installationId, operation.url, operation.sha], ["personal", "alex-gh", installation, url, sha]);
    return { state: operation.state };
  } });
  app.use((error: { status?: number; message: string }, _req: express.Request, res: express.Response, _next: express.NextFunction) => res.status(error.status || 500).json({ error: error.message }));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const input = { expectedHeadSha: sha, expectedPullRequestUrl: url, expectedState: "open", state: "closed", reviewer: "alex-gh" };
  const post = (body = input, session = cookie) => fetch(base + "/api/repro-runs/run/pull-request-state", {
    method: "POST", headers: { "Content-Type": "application/json", Cookie: session }, body: JSON.stringify(body)
  });
  try {
    assert.equal((await fetch(base + "/api/repro-runs/run/update-pull-request", { method: "POST" })).status, 404);
    for (const value of ["read_only", "reviewer", "admin", "owner"] as const) {
      role = value;
      for (const path of ["review-pull-request", "merge-pull-request", "pull-request-state"])
        assert.equal(tenantRoleAllowsRequest(value, "POST", "/api/repro-runs/run/" + path), value !== "read_only");
      assert.equal((await fetch(base + "/api/repro-runs/run/pull-request-readiness")).status, 200);
      assert.equal((await post()).status, role === "read_only" ? 403 : 200);
    }
    service = true; assert.equal((await post()).status, 403); service = false;
    assert.equal((await post(input, "")).status, 409);
    assert.equal((await post({ ...input, reviewer: "other" })).status, 409);
    assert.equal((await post({ ...input, state: "merged" })).status, 400);
    assert.equal((await post({ ...input, expectedPullRequestUrl: url + "1" })).status, 409);
    db.exec("UPDATE findings SET archived_at='2026-12-17'");
    assert.equal((await post()).status, 404);
    db.exec("UPDATE findings SET archived_at=NULL; UPDATE settings SET github_installation_id=NULL");
    assert.equal((await post()).status, 409);
    assert.equal(calls, 3);
    assert.equal(db.prepare("SELECT actor FROM audit_events WHERE status=200").get()?.actor, "alex-gh");
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); db.close(); }
});

test("PR identity preserves supported file and discussion links", async () => {
  for (const suffix of ["", "/", "/files", "#discussion_r123", "?diff=split#issuecomment-123"]) {
    assert.deepEqual(githubPullRequestIdentity(url + suffix), { repository: repository.fullName, number: 42, url });
  }
  const github = fakeMergeGitHub(), restore = github.install();
  try { assert.equal((await linkedPullRequestReadiness(config, installation, url + "/files#diff-123", sha)).headSha, sha); }
  finally { restore(); }
});

const readinessCases = [
  ["clean", null, null, "ready", true, false],
  ["blocked", "REVIEW_REQUIRED", null, "blocked", false, false],
  ["blocked", "CHANGES_REQUESTED", null, "blocked", false, false],
  ["dirty", null, null, "conflicts", false, false],
  ["behind", "REVIEW_REQUIRED", null, "behind", false, true],
  ["blocked", null, null, "blocked", false, false],
  ["unstable", null, null, "checks_not_passing", false, false],
  ["unknown", null, null, "checking", false, false]
] as const;
for (const [mergeState, reviewDecision, _checksState, expected, canMerge, canUpdate] of readinessCases) test(`readiness: ${mergeState}/${reviewDecision} stays authoritative`, async () => {
  const github = fakeMergeGitHub(), restore = github.install();
  try {
    Object.assign(github.state, { reviewDecision });
    github.state.pr.mergeable_state = mergeState;
    const result = await linkedPullRequestReadiness(config, installation, url, sha);
    assert.deepEqual([result.state, result.reviewDecision, result.canMerge, result.canUpdate], [expected, reviewDecision, canMerge, canUpdate]);
    assert.equal(github.state.merges.length + github.state.updates.length, 0);
    assert.deepEqual(github.state.tokens.at(-1)?.permissions, { contents: "read", pull_requests: "read", checks: "read" });
  } finally { restore(); }
});

test("readiness preserves PR state without imposing protection or historical verification requirements", async () => {
  const github = fakeMergeGitHub(), restore = github.install();
  try {
    assert.equal((await linkedPullRequestReadiness(config, installation, url, "b".repeat(40))).canMerge, true);
    github.state.protection = null;
    assert.equal((await linkedPullRequestReadiness(config, installation, url, sha)).state, "ready");
    github.state.pr.draft = true;
    assert.equal((await linkedPullRequestReadiness(config, installation, url, sha)).state, "draft");
    github.state.pr.state = "closed";
    assert.equal((await linkedPullRequestReadiness(config, installation, url, sha)).state, "closed");
    github.state.pr.merged = true;
    assert.equal((await linkedPullRequestReadiness(config, installation, url, sha)).state, "merged");
  } finally { restore(); }
});

test("readiness refuses inconsistent heads and unavailable GitHub review decisions", async () => {
  const github = fakeMergeGitHub(), restore = github.install();
  try {
    github.state.readinessHead = "b".repeat(40);
    await assert.rejects(linkedPullRequestReadiness(config, installation, url, sha), /auto_merge_head_moved/);
    github.state.graphqlStatus = 500;
    await assert.rejects(linkedPullRequestReadiness(config, installation, url, sha), /manual_pr_readiness_unavailable/);
  } finally { restore(); }
});

test("readiness categorizes every diff page while preserving shipped files and zero-line binary changes", async () => {
  const github = fakeMergeGitHub(), restore = github.install();
  try {
    github.state.readinessFiles = [
      ...Array.from({ length: 101 }, (_, index) => ({ path: index === 0 ? "src/index.js" : `src/components/component-${index}.tsx`, additions: 2, deletions: 1 })),
      { path: "tests/accounts.spec.ts", additions: 6, deletions: 2 },
      { path: "apps/server/export-self-check.ts", additions: 4, deletions: 0 },
      { path: "apps/server/export-fixture.ts", additions: 3, deletions: 1 },
      { path: "api/README.md", additions: 5, deletions: 2 },
      { path: "docs/architecture.svg", additions: 0, deletions: 0 },
      { path: "src/features/tests/index.tsx", additions: 8, deletions: 2 },
      { path: "src/guide.mdx", additions: 3, deletions: 1 }
    ];
    const result = await linkedPullRequestReadiness(config, installation, url, sha);
    assert.deepEqual(Object.fromEntries(Object.entries(result.diff!).map(([category, { entries, ...stat }]) => [category, stat])), { implementation: { files: 103, additions: 213, deletions: 104 }, tests: { files: 3, additions: 13, deletions: 3 }, documentation: { files: 2, additions: 5, deletions: 2 } });
    assert.equal(result.diff?.implementation.entries.length, 103);
    assert.deepEqual(result.diff?.implementation.entries[0], { path: "src/index.js", additions: 2, deletions: 1, diffUrl: `${url}/files#diff-bfe9874d239014961b1ae4e89875a6155667db834a410aaaa2ebe3cf89820556` });
    assert.deepEqual(result.diff?.tests.entries.map(file => file.path), github.state.readinessFiles.slice(101, 104).map(file => file.path));
    assert.deepEqual(result.diff?.documentation.entries.map(file => file.path), github.state.readinessFiles.slice(104, 106).map(file => file.path));
    assert.deepEqual(result.diff?.implementation.entries.slice(-2).map(file => file.path), github.state.readinessFiles.slice(-2).map(file => file.path));
    assert.equal(github.state.graphql.length, 2);
    github.state.readinessTotalFiles = 109;
    assert.equal((await linkedPullRequestReadiness(config, installation, url, sha)).diff, null, "incomplete lists do not masquerade as complete counts");
    github.state.readinessTotalFiles = 0; github.state.readinessFiles = [];
    assert.deepEqual((await linkedPullRequestReadiness(config, installation, url, sha)).diff?.implementation, { files: 0, additions: 0, deletions: 0, entries: [] });
  } finally { restore(); }
});

test("readiness counts all check conclusions and legacy statuses without greenwashing cancelled or stale checks", async () => {
  const github = fakeMergeGitHub(), restore = github.install();
  try {
    github.state.readinessContexts = { totalCount: 140,
      checkRunCountsByState: [{ state: "SUCCESS", count: 120 }, { state: "TIMED_OUT", count: 2 }, { state: "QUEUED", count: 2 }, { state: "SKIPPED", count: 3 }, { state: "NEUTRAL", count: 1 }, { state: "CANCELLED", count: 2 }, { state: "STALE", count: 1 }],
      statusContextCountsByState: [{ state: "SUCCESS", count: 4 }, { state: "ERROR", count: 1 }, { state: "EXPECTED", count: 1 }, { state: "PENDING", count: 1 }]
    };
    const result = await linkedPullRequestReadiness(config, installation, url, sha);
    assert.deepEqual(result.checks, { passed: 124, failed: 3, pending: 4, skipped: 4, cancelled: 2, unknown: 3 });
    github.state.readinessContexts = null;
    assert.deepEqual((await linkedPullRequestReadiness(config, installation, url, sha)).checks, { passed: 0, failed: 0, pending: 0, skipped: 0, cancelled: 0, unknown: 0 });
    github.state.readinessContexts = { totalCount: 0, checkRunCountsByState: [{ state: "SUCCESS", count: 1 }], statusContextCountsByState: [] };
    assert.equal((await linkedPullRequestReadiness(config, installation, url, sha)).checks, null);
  } finally { restore(); }
});

test("readiness exposes named checks and legacy statuses with required flags and safe detail links", async () => {
  const github = fakeMergeGitHub(), restore = github.install();
  try {
    github.state.readinessCheckNodes[1].status = "REQUESTED";
    github.state.readinessCheckNodes[1].conclusion = null;
    github.state.readinessCheckNodes[0].conclusion = "TIMED_OUT";
    github.state.readinessCheckNodes[0].detailsUrl = "javascript:alert(1)";
    const result = await linkedPullRequestReadiness(config, installation, url, sha);
    assert.deepEqual(result.checkDetails?.items.map(item => [item.name, item.status, item.category, item.required, item.url]), [
      ["Build and test", "TIMED_OUT", "failed", true, null], ["Lint", "REQUESTED", "pending", false, null],
      ["Preview", "SUCCESS", "passed", false, "https://preview.example.test/"]
    ]);
    assert.equal(result.checkDetails?.items[0].app, "GitHub Actions");
    assert.equal(result.checkDetails?.items[2].description, "Preview is ready");
    assert.equal(result.checkDetails?.truncated, false);
    github.state.readinessContexts!.totalCount = 140;
    github.state.readinessMoreChecks = true;
    const limited = (await linkedPullRequestReadiness(config, installation, url, sha)).checkDetails!;
    assert.equal(limited.total, 140); assert.equal(limited.truncated, true); assert.equal(limited.items.length, 3);
    github.state.readinessContexts = null;
    assert.deepEqual((await linkedPullRequestReadiness(config, installation, url, sha)).checkDetails, { items: [], total: 0, truncated: false });
  } finally { restore(); }
});

function installPersonalGitHub(github: ReturnType<typeof fakeMergeGitHub>) {
  const restore = github.install(), fakeFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (path === "/user" || path === "/graphql" || path.endsWith("/pulls/42"))
      assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer personal");
    if (path === "/user") return Response.json({ login: "alex" });
    return fakeFetch(input, init);
  };
  return restore;
}

function change(sha: string, transition: GitHubPrStateChange) {
  return githubUserReview({ app: config, apiUrl: config.apiUrl, clientId: "test", clientSecret: "test" },
    { kind: "state", login: "alex", token: "personal", installationId: installation, url, sha, ...transition });
}

for (const from of ["open", "draft", "closed"] as const) for (const to of ["open", "draft", "closed"] as const) test(`PR state ${from} to ${to} is applied or idempotent`, async () => {
  const github = fakeMergeGitHub(), restore = installPersonalGitHub(github);
  try {
    github.state.pr.state = from === "closed" ? "closed" : "open"; github.state.pr.draft = from === "draft";
    assert.deepEqual(await change(sha, { expectedState: from, state: to }), { state: to });
    assert.equal(github.state.pr.state, to === "closed" ? "closed" : "open");
    if (to !== "closed") assert.equal(github.state.pr.draft, to === "draft");
    if (from === to) assert.equal(github.state.graphql.length, 0);
  } finally { restore(); }
});

test("PR state refuses merged PRs, moved commits, changed stages and GitHub permission failures", async () => {
  const github = fakeMergeGitHub(), restore = installPersonalGitHub(github);
  try {
    github.state.pr.merged = true; await assert.rejects(change(sha, { expectedState: "open", state: "closed" }), /Merged/);
    github.state.pr.merged = false; await assert.rejects(change("b".repeat(40), { expectedState: "open", state: "closed" }), /commit changed/);
    await assert.rejects(change(sha, { expectedState: "draft", state: "closed" }), /status changed/);
    assert.equal(github.state.graphql.length, 0);
    github.state.stateChangeFailure = "closePullRequest";
    await assert.rejects(change(sha, { expectedState: "open", state: "closed" }), /denied/);
    assert.equal(github.state.pr.state, "open");
    github.state.pr.state = "closed"; github.state.stateChangeFailure = "convertPullRequestToDraft";
    await assert.rejects(change(sha, { expectedState: "closed", state: "draft" }), /denied/);
    assert.equal(github.state.pr.state, "open", "a partial reopen is preserved and reported rather than falsely claiming draft or rolling back another change");
  } finally { restore(); }
});
