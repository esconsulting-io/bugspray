import assert from "node:assert/strict";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { githubPullRequestIdentity } from "../../shared/github-pull-request.js";
import express from "express";
import { registerFindingPrMergeRoute } from "./finding-pr-merge.js";
import { setLinkedPullRequestState, mergeLinkedPullRequest, linkedPullRequestReadiness, updateLinkedPullRequestBranch } from "./merge-risk-merge.js";
import { fakeMergeGitHub } from "./merge-risk-merge-fixture.js";
import { MERGE_RISK_CANDIDATE as sha, MERGE_RISK_INSTALLATION as installation, MERGE_RISK_REPOSITORY as repository, mergeRiskAppConfig } from "./merge-risk-fixture.js";
import { createSqliteSuiteRegistryStore } from "./suite-registry-sqlite.js";
import { createD1SuiteRegistryStore } from "./suite-registry-d1.js";
import { createSqliteD1 } from "./sqlite-d1-self-check.js";
import { tenantRoleAllowsRequest } from "./tenant-authorization.js";
import type { SuiteRegistryStore } from "./suite-registry-store.js";

const url = `https://github.com/${repository.fullName}/pull/42`;
const config = mergeRiskAppConfig();

test("manual merge is SHA-bound, repository-scoped and idempotent without changing auto-merge policy", async () => {
  const github = fakeMergeGitHub(), restore = github.install();
  try {
    github.state.checks = []; // Manual action does not claim automatic policy eligibility.
    assert.deepEqual(await mergeLinkedPullRequest(config, installation, url, sha), { status: "merged" });
    assert.deepEqual(github.state.merges, [{ sha, merge_method: "squash" }]);
    assert.deepEqual(await mergeLinkedPullRequest(config, installation, url, sha), { status: "merged" });
    assert.equal(github.state.merges.length, 1);
    assert.equal(github.state.graphql.length, 0);
    assert.deepEqual(github.state.tokens.filter(t => (t.permissions as Record<string, string> | undefined)?.contents).map(t => [t.repository_ids, t.permissions]), [
      [[repository.id], { contents: "write", pull_requests: "read" }], [[repository.id], { contents: "write", pull_requests: "read" }]
    ]);
  } finally { restore(); }
});

const refusals: [string, (state: ReturnType<typeof fakeMergeGitHub>["state"]) => void, string][] = [
  ["changed head", s => { s.pr.head.sha = "b".repeat(40); }, "auto_merge_head_moved"],
  ["draft", s => { s.pr.draft = true; }, "auto_merge_pr_draft"],
  ["closed", s => { s.pr.state = "closed"; }, "auto_merge_pr_not_open"],
  ["wrong repository", s => { s.pr.base.repo.id = 99; }, "manual_merge_pr_mismatch"],
  ["pending reviews or checks", s => { s.pr.mergeable_state = "blocked"; }, "auto_merge_not_mergeable"],
  ["conflicts", s => { s.pr.mergeable_state = "dirty"; }, "auto_merge_not_mergeable"],
  ["unprotected branch", s => { s.protection = null; }, "auto_merge_requires_branch_protection"],
  ["write permission missing", s => { s.mergeStatus = 403; }, "auto_merge_permission_missing"],
  ["head changes at merge", s => { s.mergeStatus = 409; }, "auto_merge_head_moved"]
];
for (const [label, change, error] of refusals) test(`manual merge refuses ${label}`, async () => {
  const github = fakeMergeGitHub(), restore = github.install();
  try {
    change(github.state);
    await assert.rejects(mergeLinkedPullRequest(config, installation, url, sha), { message: error });
    assert.equal(github.state.pr.merged, false);
    if (github.state.mergeStatus === 200) assert.equal(github.state.merges.length, 0);
  } finally { restore(); }
});

test("manual merge refuses non-GitHub URLs and repositories outside the installation", async () => {
  const github = fakeMergeGitHub(), restore = github.install();
  try {
    for (const link of [url.replace("https:", "http:"), url.replace("github.com", "github.com.evil.test"), "not a URL", url.replace("/42", "/9007199254740992")]) {
      await assert.rejects(mergeLinkedPullRequest(config, installation, link, sha), { message: "manual_merge_invalid_link" });
    }
    assert.equal(github.state.calls.length, 0);
    await assert.rejects(mergeLinkedPullRequest(config, installation, "https://github.com/elsewhere/project/pull/42", sha), /not available/);
    assert.equal(github.state.merges.length, 0);
  } finally { restore(); }
});

for (const adapter of ["sqlite", "d1"] as const) test(`${adapter}: persisted links, role checks, errors and audit survive real HTTP`, async () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE findings(id TEXT PRIMARY KEY, archived_at TEXT);
    CREATE TABLE repro_runs(id TEXT PRIMARY KEY, finding_id TEXT, verification_pull_request_url TEXT, verification_commit_sha TEXT);
    CREATE TABLE settings(id INTEGER PRIMARY KEY, github_installation_id INTEGER);
    CREATE TABLE audit_events(id TEXT PRIMARY KEY, actor TEXT, action TEXT, target TEXT, status INTEGER, created_at TEXT);
    INSERT INTO findings VALUES ('finding', NULL); INSERT INTO settings VALUES(1, ${installation});`);
  db.prepare("INSERT INTO repro_runs VALUES('run', 'finding', ?, ?)").run(url, sha);
  const store: SuiteRegistryStore = adapter === "sqlite" ? createSqliteSuiteRegistryStore(db) : createD1SuiteRegistryStore(createSqliteD1(db) as unknown as D1Database);
  let role = "admin", service = false, calls = 0, failure = "";
  const app = express();
  app.use(express.json(), (_req, res, next) => {
    res.locals.bugsprayIdentity = service ? undefined : { id: "alex", role };
    res.locals.bugsprayServiceToken = service ? { id: "token" } : undefined;
    next();
  });
  registerFindingPrMergeRoute(app, { store,
    state: async (id, link, commit, {expectedState: expected, state}) => { calls++; assert.deepEqual([id, link, commit, expected], [installation, url, sha, "open"]); if (failure) throw new Error(failure); return { state }; },
    readiness: async () => ({ state: "ready", pullRequestState: "open", diff: null, checks: null, checkDetails: null, reviewDecision: null, headSha: sha, baseBranch: "main", linkedHeadMatches: true, canMerge: true, canUpdate: false }),
    update: async (id, link, commit) => { calls++; assert.deepEqual([id, link, commit], [installation, url, sha]); return { status: "updating" }; },
    merge: async (id, link, commit) => {
    calls++;
    assert.deepEqual([id, link, commit], [installation, url, sha]);
    if (failure) throw new Error(failure);
    return { status: "merged" };
  } });
  app.use((error: { status?: number; message: string }, _req: express.Request, res: express.Response, _next: express.NextFunction) => res.status(error.status || 500).json({ error: error.message }));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  async function post(body: unknown = { expectedHeadSha: sha }, id = "run", operation = "merge") {
    const response = await fetch(`${base}/api/repro-runs/${id}/${operation === "state" ? "pull-request-state" : `${operation}-pull-request`}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() as { error?: string; status?: string } };
  }
  try {
    for (const value of ["read_only", "reviewer"]) {
      role = value;
      assert.equal((await post()).status, 403);
      assert.equal((await post(undefined, "run", "update")).status, 403);
      assert.equal((await post({ expectedHeadSha: sha, expectedPullRequestUrl: url, expectedState: "open", state: "closed" }, "run", "state")).status, 403);
      assert.equal((await fetch(`${base}/api/repro-runs/run/pull-request-readiness`)).status, 200);
    }
    service = true; assert.equal((await post()).status, 403); assert.equal((await post(undefined, "run", "update")).status, 403); service = false;
    assert.equal(calls, 0);
    role = "owner";
    assert.equal((await post({ expectedHeadSha: "b".repeat(40) })).status, 409);
    assert.equal((await post({ expectedHeadSha: sha, pullRequestUrl: "https://github.com/evil/repo/pull/1" })).status, 400);
    assert.equal((await post({}, "missing")).status, 400);
    assert.equal((await post(undefined, "missing")).status, 404);
    db.exec("UPDATE findings SET archived_at='2026-12-17'");
    assert.equal((await post()).status, 404);
    db.exec("UPDATE findings SET archived_at=NULL; UPDATE settings SET github_installation_id=NULL");
    assert.equal((await post()).status, 409);
    db.exec(`UPDATE settings SET github_installation_id=${installation}`);
    assert.equal(calls, 0);
    failure = "auto_merge_head_moved";
    assert.match((await post()).body.error!, /commit changed/);
    failure = "auto_merge_permission_missing";
    assert.equal((await post()).status, 403);
    failure = "";
    assert.deepEqual(await post(), { status: 200, body: { status: "merged" } });
    assert.deepEqual(await post(undefined, "run", "update"), { status: 202, body: { status: "updating" } });
    const change = { expectedHeadSha: sha, expectedPullRequestUrl: url, expectedState: "open", state: "draft" };
    service = true; assert.equal((await post(change, "run", "state")).status, 403); service = false;
    assert.equal((await post({ ...change, state: "merged" }, "run", "state")).status, 400);
    assert.equal((await post({ ...change, expectedPullRequestUrl: "https://github.com/other/repo/pull/1" }, "run", "state")).status, 409);
    assert.equal((await post(change, "run", "state")).status, 200);
    assert.equal(db.prepare("SELECT verification_commit_sha FROM repro_runs WHERE id='run'").get()?.verification_commit_sha, sha);
    await new Promise<void>(resolve => setImmediate(resolve));
    const audit = db.prepare("SELECT target, status FROM audit_events WHERE status=200").get();
    assert.equal(audit?.target, `${url}@${sha}`);
    assert.equal(db.prepare("SELECT status FROM audit_events WHERE action='UPDATE_LINKED_PULL_REQUEST' AND status=202").get()?.status, 202);
    for (const userRole of ["read_only", "reviewer", "admin", "owner"] as const) {
      assert.equal(tenantRoleAllowsRequest(userRole, "POST", "/api/repro-runs/run/merge-pull-request"), ["admin", "owner"].includes(userRole));
    }
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); db.close(); }
});

test("PR identity preserves supported file and discussion links", async () => {
  for (const suffix of ["", "/", "/files", "#discussion_r123", "?diff=split#issuecomment-123"]) {
    assert.deepEqual(githubPullRequestIdentity(url + suffix), { repository: repository.fullName, number: 42, url });
  }
  const github = fakeMergeGitHub(), restore = github.install();
  try { assert.deepEqual(await mergeLinkedPullRequest(config, installation, url + "/files#diff-123", sha), { status: "merged" }); }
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

test("readiness handles closed, draft, unprotected and unverified heads without allowing merges", async () => {
  const github = fakeMergeGitHub(), restore = github.install();
  try {
    assert.equal((await linkedPullRequestReadiness(config, installation, url, "b".repeat(40))).canMerge, false);
    github.state.protection = null;
    assert.equal((await linkedPullRequestReadiness(config, installation, url, sha)).state, "unprotected");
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

test("updating binds the observed head and leaves linked verification stale until reverified", async () => {
  const github = fakeMergeGitHub(), restore = github.install();
  try {
    github.state.pr.mergeable_state = "behind";
    assert.deepEqual(await updateLinkedPullRequestBranch(config, installation, url, sha), { status: "updating" });
    assert.deepEqual(github.state.updates, [{ expected_head_sha: sha }]);
    assert.deepEqual(github.state.tokens.at(-1)?.permissions, { contents: "write", pull_requests: "write" });
    const result = await linkedPullRequestReadiness(config, installation, url, sha);
    assert.equal(result.linkedHeadMatches, false);
    assert.equal(result.canMerge, false);
    await assert.rejects(mergeLinkedPullRequest(config, installation, url, sha), /auto_merge_head_moved/);
    assert.equal(github.state.merges.length, 0);
  } finally { restore(); }
});

for (const scenario of ["stale", "conflicts", "fork", "closed", "permission", "rejected"] as const) test(`branch update refuses ${scenario}`, async () => {
  const github = fakeMergeGitHub(), restore = github.install();
  try {
    github.state.pr.mergeable_state = "behind";
    if (scenario === "stale") github.state.pr.head.sha = "b".repeat(40);
    if (scenario === "conflicts") github.state.pr.mergeable_state = "dirty";
    if (scenario === "fork") github.state.pr.head.repo = { id: 999 };
    if (scenario === "closed") github.state.pr.state = "closed";
    if (scenario === "permission") github.state.updateStatus = 403;
    if (scenario === "rejected") github.state.updateStatus = 422;
    await assert.rejects(updateLinkedPullRequestBranch(config, installation, url, sha));
    assert.equal(github.state.pr.head.sha, scenario === "stale" ? "b".repeat(40) : sha);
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

for (const from of ["open", "draft", "closed"] as const) for (const to of ["open", "draft", "closed"] as const) test(`PR state ${from} to ${to} is applied or idempotent`, async () => {
  const github = fakeMergeGitHub(), restore = github.install();
  try {
    github.state.pr.state = from === "closed" ? "closed" : "open"; github.state.pr.draft = from === "draft";
    assert.deepEqual(await setLinkedPullRequestState(config, installation, url, sha, { expectedState: from, state: to }), { state: to });
    assert.equal(github.state.pr.state, to === "closed" ? "closed" : "open");
    if (to !== "closed") assert.equal(github.state.pr.draft, to === "draft");
    if (from === to) assert.equal(github.state.graphql.length, 0);
  } finally { restore(); }
});

test("PR state refuses merged PRs, moved commits, changed stages and GitHub permission failures", async () => {
  const github = fakeMergeGitHub(), restore = github.install();
  try {
    github.state.tokenStatus = 422; await assert.rejects(setLinkedPullRequestState(config, installation, url, sha, { expectedState: "open", state: "closed" }), /permission_missing/);
    github.state.tokenStatus = 201;
    github.state.pr.merged = true; await assert.rejects(setLinkedPullRequestState(config, installation, url, sha, { expectedState: "open", state: "closed" }), /manual_state_merged/);
    github.state.pr.merged = false; await assert.rejects(setLinkedPullRequestState(config, installation, url, "b".repeat(40), { expectedState: "open", state: "closed" }), /head_moved/);
    await assert.rejects(setLinkedPullRequestState(config, installation, url, sha, { expectedState: "draft", state: "closed" }), /manual_state_changed/);
    assert.equal(github.state.graphql.length, 0);
    github.state.stateChangeFailure = "closePullRequest";
    await assert.rejects(setLinkedPullRequestState(config, installation, url, sha, { expectedState: "open", state: "closed" }), /permission_missing/);
    assert.equal(github.state.pr.state, "open");
    github.state.pr.state = "closed"; github.state.stateChangeFailure = "convertPullRequestToDraft";
    await assert.rejects(setLinkedPullRequestState(config, installation, url, sha, { expectedState: "closed", state: "draft" }), /permission_missing/);
    assert.equal(github.state.pr.state, "open", "a partial reopen is preserved and reported rather than falsely claiming draft or rolling back another change");
  } finally { restore(); }
});
