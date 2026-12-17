import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { createSqliteSuiteRegistryStore } from "./suite-registry-sqlite.js";
import { createAutomaticPrFlow } from "./automatic-pr.js";
import { automaticPolicyReady, automaticPrPolicySchema, standingExecutionPolicySchema } from "../../shared/automatic-pr.js";
import { registeredSuitesPolicySchema } from "../../shared/registered-suites.js";
import { brokerRetireRegistered, createRegisteredSuitesProvider, directRegisteredSuiteActions, registeredSuitesInventory, registeredSuiteTarget } from "./registered-suites.js";
import { FIXTURE_INSTALLATION, FIXTURE_REPOSITORY, fakeGitHub, registeredSuitesFixture } from "./registered-suites-fixture.js";
import type { GitHubWebhookEvent } from "./github-webhook.js";
import { automaticPlanner, PREPARE_REUSE_MS, registeredSuitesPolicy, rememberedPrepares, suiteRepositories } from "./automatic-pr-runtime.js";
import { confirmSuitePreflight } from "./registered-preflight.js";
import { createPreflightReceipts } from "./preflight-receipts.js";
import { registryDigest } from "./suite-registry.js";
import { planningDigest } from "./suite-planning.js";

// Policy contract: tenant-bound, mandatory ⊆ observed, labels with a labeled trigger, disabled template stays inert.
const f0 = await registeredSuitesFixture();
const template = JSON.parse(readFileSync(new URL("../../../docs/examples/automatic-execution-policy.registered-suites.v3.json", import.meta.url), "utf8"));
assert.equal(automaticPolicyReady(registeredSuitesPolicySchema.parse(template), Date.now()), false, "The shipped template is disabled and has no dispatcher");
assert.equal(automaticPolicyReady(f0.policy, Date.now()), true);
assert.equal(automaticPolicyReady({ ...f0.policy, expiresAt: "2020-01-01T00:00:00Z" }, Date.now()), false);
for (const bad of [{ policyId: "syncly/registered-suites/v1" }, { mandatorySuiteIds: ["missing"] }, { allowedEventActions: ["labeled"], requiredLabels: [] },
  { runner: { ...template.runner, workflow: "../ci.yml" } }, { dispatcher: { id: 1, login: "octocat", type: "Bot" } }, { canSkip: true }])
  assert.equal(registeredSuitesPolicySchema.safeParse({ ...template, ...bad }).success, false, JSON.stringify(bad));
assert.equal(standingExecutionPolicySchema.safeParse(f0.policy).success, false, "The Syncly provider never accepts a registered-suites policy");
assert.equal(automaticPrPolicySchema.parse(f0.policy).schemaVersion, 3);
assert.equal(registeredSuitesPolicy({ BUGSPRAY_AUTOMATIC_PR_POLICY: undefined } as never), null, "No policy keeps the Syncly path");
assert.equal(registeredSuitesPolicy({ BUGSPRAY_AUTOMATIC_PR_POLICY: "{\"schemaVersion\":3}" } as never), undefined, "An invalid policy disables the flow");
{
  // Manifest repositories: each names its own product and repository once; an invalid list gates none of them.
  const second = { productId: f0.policy.scope.productId, automaticPrPolicy: f0.policy };
  assert.equal(suiteRepositories({ BUGSPRAY_SUITE_REPOSITORIES: JSON.stringify([second]) })[0].manifestPath, ".bugspray/suites.json");
  assert.deepEqual(suiteRepositories({}), []);
  for (const bad of [[second, second], [{ ...second, productId: "11111111-1111-4111-8111-111111111111" }], [{ ...second, token: "x" }], { not: "a list" }])
    assert.deepEqual(suiteRepositories({ BUGSPRAY_SUITE_REPOSITORIES: JSON.stringify(bad) }), [], JSON.stringify(bad).slice(0, 80));
}
assert.deepEqual(registeredSuitesInventory(f0.policy)(f0.full).manifest.suites.map(s => s.id), f0.policy.observationSuiteIds, "Unlisted registered suites are not dispatched");

async function harness(policyPatch: Partial<typeof f0.policy> = {}) {
  const f = await registeredSuitesFixture(), policy = registeredSuitesPolicySchema.parse({ ...f.policy, ...policyPatch });
  const github = fakeGitHub(f), restore = github.install();
  const db = new DatabaseSync(":memory:");
  for (const name of readdirSync(new URL("../../../migrations/", import.meta.url)).filter(n => n.endsWith(".sql")).sort()) db.exec(readFileSync(new URL(`../../../migrations/${name}`, import.meta.url), "utf8"));
  const store = createSqliteSuiteRegistryStore(db);
  let time = f.time;
  const receipts = createPreflightReceipts({ workspaceId: policy.scope.workspaceId, store, now: () => time,
    access: async () => ({ config: github.state.preflight, writer: async () => ({ status: "writer", login: "local-dev" }) }) });
  const direct = directRegisteredSuiteActions(f.config, FIXTURE_INSTALLATION, registeredSuiteTarget(policy));
  let oldBroker = false;
  const provider = createRegisteredSuitesProvider({ policy, lookup: receipts.lookup, now: () => time, actions(operation, signal) {
    if (oldBroker && operation.kind === "registered-preflight-key") throw new Error("unexpected_error");
    return direct(operation, signal);
  } });
  const wakes: number[] = [], models: boolean[] = [];
  let unplanned = 0, currentFails = false;
  const flow = createAutomaticPrFlow(store, { ...provider, installationId: FIXTURE_INSTALLATION, readInventory: async () => f.inventory,
    plan: async (_pr, _candidate, allowModel) => { models.push(allowModel); if (unplanned > 0) { unplanned--; return null; } return f.plan; }, isCurrent: async () => { if (currentFails) throw new Error("suite_ci_provider_deadline"); return true; }, wake: async (pr: number) => { wakes.push(pr); } }, () => time);
  const event: GitHubWebhookEvent = { action: "opened", installationId: FIXTURE_INSTALLATION, repositoryId: FIXTURE_REPOSITORY.id, repository: FIXTURE_REPOSITORY.fullName, pullRequestNumber: 42,
    headSha: f.candidate, pullRequestUrl: "https://github.com/esconsulting-io/agentflow/pull/42", trigger: "ignored", reason: null, triggerSource: null, triggeredBy: "synthetic" };
  const state = () => String(db.prepare("SELECT state, reason FROM automatic_pr_work WHERE pull_request_number=42").get()?.state);
  const checks = () => github.state.checks.map(c => `${c.status}:${c.conclusion}`);
  return { receipts, skew: () => { oldBroker = true; }, f, policy, github, db, flow, event, state, checks, wakes, models, holdPlan: (passes: number) => { unplanned = passes; }, slowCurrent: (on: boolean) => { currentFails = on; }, later: (ms: number) => { time += ms; }, close: () => { restore(); db.close(); } };
}

for (const scenario of ["match", "partial", "fork", "push", "tree", "manifest", "expired", "disabled", "drift", "parent", "old broker"]) {
  const x = await harness();
  try {
    const { state } = x.github, { repository, workspaceId } = x.policy.scope;
    const digest = await registryDigest(state.manifest);
    if (scenario === "partial") state.preflight.eligibleChecks = ["stack-smoke"];
    x.db.exec(`INSERT INTO tenant_memberships VALUES ('local@example.org','reviewer','today','today');
      INSERT INTO preflight_members VALUES ('${workspaceId}','local@example.org',42)`);
    const receipt = await x.receipts.record({ id: "local", email: "local@example.org", name: "Local", role: "reviewer" }, {
      repository, headRepository: repository, headSha: x.f.candidate, headTreeSha: "0".repeat(40),
      baseBranch: "main", baseSha: state.parent, mergedTreeSha: state.tree, manifestDigest: digest,
      manifestPath: state.preflight.manifestPath, lockfileDigest: digest, toolVersions: {}, serviceVersions: {},
      checks: state.preflight.eligibleChecks.map(name => ({ name, exitCode: 0, durationMs: 1, commandDigest: digest, logDigest: digest }))
    });
    if (scenario === "fork") state.pr.head.repo.id++;
    if (scenario === "tree") state.tree = "8".repeat(40);
    if (scenario === "parent") state.parent = "8".repeat(40);
    if (scenario === "manifest") state.manifest += "changed";
    if (scenario === "expired") x.later(86400001);
    if (scenario === "disabled") state.preflight.enabled = false;
    if (scenario === "drift") {
      const insert = x.db.prepare(`INSERT INTO preflight_drift (workspace_id,repository,check_name,sha,pr,receipt_id,evidence)
        VALUES (?,?,?,?,42,?,'{}')`);
      for (const sha of ["a","b"]) insert.run(workspaceId, repository, state.preflight.eligibleChecks[0], sha.repeat(40), receipt.id);
    }
    if (scenario === "old broker") x.skew();
    const event = await x.flow.onEvent(x.event, scenario === "push" ? "push" : "pull_request");
    if (scenario === "push" || scenario === "fork") {
      assert.equal(event.status, scenario === "push" ? "not_triggered" : "ineligible_or_superseded");
      assert.equal(state.checks.length, 0);
      continue;
    }
    await x.flow.reconcile();
    assert.equal(state.dispatches.length, scenario === "match" ? 0 : 1, scenario);
    if (scenario !== "match") { assert.equal(x.state(), "collecting", scenario); continue; }
    assert.equal(x.state(), "passed");
    assert.deepEqual(x.checks(), ["completed:success"]);
    for (const value of [receipt.id, receipt.recordedAt, receipt.mergedTreeSha, "@local-dev", ...state.preflight.eligibleChecks])
      assert.ok(state.checks[0].output!.summary.includes(value), value);
    const row = x.db.prepare("SELECT * FROM suite_ci_deliveries").get()!;
    assert.equal(row.delivery_status, "satisfied_by_receipt");
    assert.equal(JSON.parse(String(row.preflight_json)).id, receipt.id);
    assert.equal(row.receipt_json, null);
    assert.equal(row.receipt_digest, null);
    const claims = { requestId: row.request_id, policyDigest: await planningDigest(x.policy), receipt: JSON.parse(String(row.preflight_json)) };
    const store = createSqliteSuiteRegistryStore(x.db);
    assert.equal(await confirmSuitePreflight(store, claims), true);
    assert.equal(await confirmSuitePreflight(store, { ...claims, receipt: { ...claims.receipt, id: crypto.randomUUID() } }), false);
    assert.equal((await x.flow.report(42))?.canSkip, false);
  } finally { x.close(); }
}

// Happy path: the PR is planned, its own workflow is dispatched with the PR inputs, and only a full uploaded pass turns green.
{
  const x = await harness();
  try {
    assert.equal((await x.flow.onEvent(x.event, "pull_request")).status, "scheduled");
    await x.flow.reconcile();
    assert.equal(x.state(), "collecting");
    assert.equal(x.github.state.dispatches.length, 1);
    const inputs = x.github.state.dispatches[0];
    assert.deepEqual(Object.keys(inputs).sort(), ["profile", "request_json", "standing_policy_json"], "Same input names as the Syncly runner");
    assert.equal(inputs.profile, "bugspray");
    const dispatched = JSON.parse(inputs.request_json);
    assert.equal(dispatched.pullRequestNumber, 42); assert.equal(dispatched.identity.candidate.headCommit, x.f.candidate); assert.deepEqual(dispatched.suiteIds, ["stack-smoke", "stack-chat"]);
    assert.deepEqual(dispatched.environment, { origin: "runner-local", deploymentId: `runner-local:esconsulting-io/agentflow@${x.f.candidate}`,
      services: [{ service: "api", repository: "esconsulting-io/agentflow", revision: x.f.candidate, servedCommit: x.f.candidate, source: "candidate" }], fixtures: [] }, "No public origin or preview is needed");
    assert.deepEqual(JSON.parse(inputs.standing_policy_json), { kind: "registered-suites", policyId: x.policy.policyId, policyDigest: await planningDigest(x.policy) });
    assert.equal(x.github.state.runs[0].head_branch, "main", "Dispatched on the policy runner ref");
    assert.deepEqual(x.checks(), ["in_progress:null"], "Pending check opened and bound before dispatch");
    assert.equal(x.github.state.checks[0].name, "Bugspray / registered suites");
    await x.flow.reconcile(); assert.equal(x.github.state.dispatches.length, 1, "Collection never re-dispatches");
    x.github.complete("success", [{ suiteId: "stack-smoke", status: "passed", tests: 12 }, { suiteId: "stack-chat", status: "passed", tests: 3 }]);
    await x.flow.reconcile();
    assert.equal(x.state(), "passed"); assert.deepEqual(x.checks(), ["completed:success"]);
    assert.ok(x.github.state.tokens.every(t => JSON.stringify(t.repository_ids) === JSON.stringify([FIXTURE_REPOSITORY.id])), "Every token is scoped to the one repository");
    assert.ok(x.github.state.tokens.some(t => JSON.stringify(t.permissions) === '{"actions":"write"}'));
    const report = await x.flow.report(42);
    assert.equal(report?.attempts[0].status, "passed");
    assert.match(report!.attempts[0].receipt!.artifactUrl, /^https:\/\/github\.com\/esconsulting-io\/agentflow\/actions\/runs\/7000\/attempts\/1$/);
  } finally { x.close(); }
}
// A failing suite, a cancelled run, a report that disagrees with a failed run, or a missing report never turns green.
for (const [conclusion, outcomes, cause] of [
  // A trusted result that reports a failed suite is a test failure, whatever the workflow's own conclusion.
  ["failure", [{ suiteId: "stack-smoke", status: "passed", tests: 1 }, { suiteId: "stack-chat", status: "failed", tests: 1,
    failures: [{ nodeId: "tests/e2e/test_chat.py::test_reply", message: "AssertionError: no reply", file: "tests/e2e/test_chat.py", line: 12, durationMs: 900 }] }], "attempt_failed"],
  ["cancelled", undefined, "ci_run_failed_or_untrusted"],
  ["failure", [{ suiteId: "stack-smoke", status: "passed", tests: 1 }, { suiteId: "stack-chat", status: "passed", tests: 1 }], "ci_run_failed_or_untrusted"],
  ["success", undefined, "attempt_not_run"]
] as const) {
  const x = await harness();
  try {
    await x.flow.onEvent(x.event, "pull_request"); await x.flow.reconcile();
    x.github.complete(conclusion, outcomes as never); await x.flow.reconcile();
    assert.equal(x.state(), "failed", `${conclusion} ${JSON.stringify(outcomes)}`);
    assert.deepEqual(x.checks(), ["completed:failure"]);
    assert.equal(String(x.db.prepare("SELECT reason FROM automatic_pr_work").get()?.reason), cause);
    const output = x.github.state.checks.at(-1)!.output as { title: string; summary: string; text?: string; annotations?: { path: string; start_line: number }[] };
    assert.match(output.summary, new RegExp(`Commit tested:\\*\\* \`${x.f.candidate}\``), "names the tested commit");
    if (cause === "attempt_failed") {
      assert.equal(output.title, "1 test failed in 1 suite");
      assert.match(output.text ?? "", /tests\/e2e\/test_chat\.py::test_reply[\s\S]*AssertionError: no reply/);
      assert.deepEqual(output.annotations?.map(a => [a.path, a.start_line]), [["tests/e2e/test_chat.py", 12]]);
    } else assert.match(output.title, /^Bugspray couldn't run the tests: /, "an unusable run is not a test failure");
  } finally { x.close(); }
}
// The runner reports the commit its running app served; anything but the candidate invalidates the evidence.
{
  const x = await harness();
  try {
    await x.flow.onEvent(x.event, "pull_request"); await x.flow.reconcile();
    x.github.complete("success", [{ suiteId: "stack-smoke", status: "passed", tests: 1 }, { suiteId: "stack-chat", status: "passed", tests: 1 }],
      env => ({ ...env, services: (env.services as { servedCommit: string }[]).map(s => ({ ...s, servedCommit: "9".repeat(40) })) }));
    await x.flow.reconcile();
    assert.equal(x.state(), "failed"); assert.ok(!x.checks().includes("completed:success"));
  } finally { x.close(); }
}
// Conclusion mode: no report needed, but only `success` passes.
for (const [conclusion, expected] of [["success", "passed"], ["skipped", "failed"], ["neutral", "failed"]] as const) {
  const x = await harness({ resultMode: "conclusion" });
  try {
    await x.flow.onEvent(x.event, "pull_request"); await x.flow.reconcile();
    x.github.complete(conclusion); await x.flow.reconcile();
    assert.equal(x.state(), expected, conclusion);
  } finally { x.close(); }
}
// A run dispatched by someone other than the App, or a re-run, is untrusted evidence.
for (const mutate of [(r: { actor: { login: string } }) => { r.actor = { ...r.actor, login: "octocat" }; }, (r: { run_attempt: number }) => { r.run_attempt = 2; }]) {
  const x = await harness();
  try {
    await x.flow.onEvent(x.event, "pull_request"); await x.flow.reconcile();
    const run = x.github.complete("success", [{ suiteId: "stack-smoke", status: "passed", tests: 1 }, { suiteId: "stack-chat", status: "passed", tests: 1 }]);
    mutate(run as never); await x.flow.reconcile();
    assert.equal(x.state(), "failed"); assert.ok(!x.checks().includes("completed:success"));
  } finally { x.close(); }
}
// Triggers and eligibility come from the tenant policy: labels, actions, forks, drafts and other bases.
{
  const x = await harness({ allowedEventActions: ["labeled", "synchronize"], requiredLabels: ["Bugspray-Suites"] });
  try {
    assert.equal((await x.flow.onEvent({ ...x.event, action: "opened" }, "pull_request")).status, "not_triggered", "Actions outside the policy are ignored");
    assert.equal((await x.flow.onEvent({ ...x.event, action: "synchronize" }, "pull_request")).status, "ineligible_or_superseded", "A required label must be on the PR");
    x.github.state.pr.labels = [{ name: "bugspray-suites" }];
    assert.equal((await x.flow.onEvent({ ...x.event, action: "labeled" }, "pull_request")).status, "scheduled", "Adding the label schedules it");
  } finally { x.close(); }
}
for (const mutate of [(pr: { draft: boolean }) => { pr.draft = true; }, (pr: { base: { ref: string } }) => { pr.base.ref = "release"; }, (pr: { head: { repo: { id: number } } }) => { pr.head.repo.id = 1; }]) {
  const x = await harness();
  try { mutate(x.github.state.pr as never); assert.equal((await x.flow.onEvent(x.event, "pull_request")).status, "ineligible_or_superseded"); await x.flow.reconcile(); assert.equal(x.github.state.dispatches.length, 0); }
  finally { x.close(); }
}
// A merge to the runner ref mid-flight restarts the request against the new main; it is not a failure.
{
  const x = await harness();
  try {
    await x.flow.onEvent(x.event, "pull_request"); await x.flow.reconcile();
    x.github.state.main = "c".repeat(40);
    x.github.complete("success", [{ suiteId: "stack-smoke", status: "passed", tests: 1 }, { suiteId: "stack-chat", status: "passed", tests: 1 }]);
    await x.flow.reconcile(); assert.notEqual(x.state(), "failed"); assert.ok(!x.checks().includes("completed:success"));
    await x.flow.reconcile(); assert.equal(x.github.state.dispatches.length, 2, "A fresh request is dispatched against the new runner commit");
  } finally { x.close(); }
}
// A merge that leaves the runner untouched keeps the in-flight run: no second dispatch, and its pass turns the check green.
{
  const x = await harness();
  try {
    await x.flow.onEvent(x.event, "pull_request"); await x.flow.reconcile();
    x.github.state.mainChanges = ["framework/services/agent.py", "docs/readme.md"]; x.github.state.main = "c".repeat(40);
    await x.flow.reconcile(); assert.equal(x.state(), "collecting", "An unrelated merge leaves the work running");
    x.github.complete("success", [{ suiteId: "stack-smoke", status: "passed", tests: 1 }, { suiteId: "stack-chat", status: "passed", tests: 1 }]);
    await x.flow.reconcile(42);
    assert.equal(x.state(), "passed"); assert.equal(x.github.state.dispatches.length, 1, "No re-dispatch for a merge that did not touch the runner");
    assert.ok(x.checks().includes("completed:success"));
    // The same merge through a guarded path (or a policy runner path) is a runner change.
    for (const changed of [".bugspray/suites.json", ".github/actions/setup/action.yml"]) {
      const y = await harness();
      try {
        await y.flow.onEvent(y.event, "pull_request"); await y.flow.reconcile();
        y.github.state.mainChanges = [changed]; y.github.state.main = "c".repeat(40);
        await y.flow.reconcile(42); await y.flow.reconcile(42);
        assert.equal(y.github.state.dispatches.length, 2, `${changed} re-dispatches`);
        assert.equal(y.github.state.runs[1].conclusion, "cancelled", `${changed}: the stale run is cancelled, not left running`);
        assert.ok(y.wakes.includes(42) || y.github.state.dispatches.length === 2, `${changed}: the restart does not wait for a sweep`);
      } finally { y.close(); }
    }
    const z = await harness({ runner: { ...x.policy.runner, paths: ["scripts/stack_e2e_result.py"] } });
    try {
      await z.flow.onEvent(z.event, "pull_request"); await z.flow.reconcile();
      z.github.state.mainChanges = ["scripts/stack_e2e_result.py"]; z.github.state.main = "c".repeat(40);
      await z.flow.reconcile(42); await z.flow.reconcile(42);
      assert.equal(z.github.state.dispatches.length, 2, "A policy runner path counts as a runner change");
    } finally { z.close(); }
  } finally { x.close(); }
}
// A collecting pass goes straight to the result: no re-plan, re-preview or re-dispatch, and the 4 MiB run listing is
// read at most twice (state, then first-hand again before publishing success), not once per verification.
{
  const x = await harness();
  try {
    await x.flow.onEvent(x.event, "pull_request"); await x.flow.reconcile();
    assert.equal(x.state(), "collecting");
    const runList = `GET /repos/${FIXTURE_REPOSITORY.fullName}/actions/workflows/${x.policy.runner.workflow.split("/").at(-1)}/runs`;
    x.github.state.calls.length = 0;
    await x.flow.reconcile(42);
    assert.equal(x.state(), "collecting"); assert.equal(x.github.state.dispatches.length, 1);
    assert.ok(x.github.state.calls.filter(c => c === runList).length <= 1, `an unfinished run costs one listing: ${x.github.state.calls.filter(c => c === runList).length}`);
    x.github.complete("success", [{ suiteId: "stack-smoke", status: "passed", tests: 1 }, { suiteId: "stack-chat", status: "passed", tests: 1 }]);
    x.github.state.calls.length = 0;
    await x.flow.reconcile(42);
    assert.equal(x.state(), "passed"); assert.ok(x.checks().includes("completed:success"));
    assert.ok(x.github.state.calls.filter(c => c === runList).length <= 2, `a finished run is collected in one short pass: ${x.github.state.calls.filter(c => c === runList).length} listings`);
  } finally { x.close(); }
}
// A PR closed or pushed mid-flight: its check concludes neutral (never stuck in progress) and its run is cancelled, at once.
for (const move of ["closed", "pushed"] as const) {
  const x = await harness();
  try {
    await x.flow.onEvent(x.event, "pull_request"); await x.flow.reconcile();
    assert.equal(x.state(), "collecting"); assert.equal(x.github.state.runs[0].status, "queued");
    if (move === "closed") x.github.state.pr.state = "closed"; else x.github.state.pr.head.sha = "d".repeat(40);
    if (move === "closed") assert.equal((await x.flow.onEvent({ ...x.event, action: "closed" }, "pull_request")).status, "scheduled", "closed wakes the flow");
    await x.flow.reconcile(42).catch(() => "retry");
    const row = x.db.prepare("SELECT state FROM automatic_pr_work WHERE pull_request_number=42 AND candidate_commit=?").get(x.f.candidate) as { state: string };
    assert.equal(row.state, "superseded", move);
    assert.ok(x.github.state.checks.some(c => c.head_sha === x.f.candidate && c.status === "completed" && c.conclusion === "neutral"), `${move}: the old head's check concludes neutral`);
    assert.ok(!x.github.state.checks.some(c => c.head_sha === x.f.candidate && c.status !== "completed"), `${move}: nothing left in progress`);
    assert.equal(x.github.state.runs.at(-1)!.conclusion, "cancelled", `${move}: the orphaned run is cancelled`);
  } finally { x.close(); }
}
// Work superseded before retiring existed: the sweep retires its stranded check once and marks the row.
const started = async () => { const x = await harness(); await x.flow.onEvent(x.event, "pull_request"); await x.flow.reconcile(); return x; };
{
  const x = await started();
  try {
    assert.equal(x.state(), "collecting");
    x.db.prepare("UPDATE automatic_pr_work SET state='superseded',reason='candidate_or_eligibility_changed' WHERE pull_request_number=42").run();
    x.github.state.pr.state = "closed";
    await x.flow.reconcile();
    assert.ok(x.github.state.checks.some(c => c.head_sha === x.f.candidate && c.status !== "completed"), "a recent row is left to its own pass");
    x.later(5 * 60_000);
    await x.flow.reconcile();
    assert.ok(!x.github.state.checks.some(c => c.head_sha === x.f.candidate && c.status !== "completed"), "the stranded check concludes");
    assert.equal(x.github.state.runs.at(-1)!.conclusion, "cancelled", "and its run is cancelled");
    const row = x.db.prepare("SELECT state,reason FROM automatic_pr_work WHERE pull_request_number=42").get() as { state: string; reason: string };
    assert.deepEqual({ ...row }, { state: "superseded", reason: "retired" }, "marked, so it is not revisited");
    x.github.state.calls.length = 0;
    await x.flow.reconcile();
    assert.ok(!x.github.state.calls.some(c => /check-runs|cancel/.test(c)), "a retired row costs nothing later");
  } finally { x.close(); }
}
// The broker only retires work GitHub shows is over: a live head's check and run are never touched.
{
  const x = await harness();
  try {
    await x.flow.onEvent(x.event, "pull_request"); await x.flow.reconcile();
    const target = registeredSuiteTarget(x.policy), actions = directRegisteredSuiteActions(x.f.config, FIXTURE_INSTALLATION, target);
    const operation = { kind: "retire-registered" as const, pr: 42, candidate: x.f.candidate, policyDigest: await planningDigest(x.policy), cause: "pr_closed" as const };
    await assert.rejects(brokerRetireRegistered(actions, target, operation, AbortSignal.timeout(5000)), /registered_retire_not_superseded/);
    const request = JSON.parse(x.github.state.dispatches[0].request_json);
    await assert.rejects(brokerRetireRegistered(actions, target, { ...operation, cause: "runner_changed", request }, AbortSignal.timeout(5000)), /registered_retire_not_superseded/, "runner unchanged");
    x.github.state.mainChanges = ["src/app.py"]; x.github.state.main = "c".repeat(40);
    await assert.rejects(brokerRetireRegistered(actions, target, { ...operation, cause: "runner_changed", request }, AbortSignal.timeout(5000)), /registered_retire_not_superseded/, "an unrelated merge is not a runner change");
    await assert.rejects(brokerRetireRegistered(actions, target, { ...operation, request: { ...request, pullRequestNumber: 43 } }, AbortSignal.timeout(5000)), /registered_request_binding/);
    assert.ok(!x.github.state.checks.some(c => c.conclusion === "neutral")); assert.notEqual(x.github.state.runs[0].conclusion, "cancelled");
  } finally { x.close(); }
}
// The policy's own deadline applies to a run that never reports.
{
  const x = await harness({ timeouts: { waitMinutes: 5, evidenceMinutes: 5 } });
  try {
    await x.flow.onEvent(x.event, "pull_request"); await x.flow.reconcile();
    x.later(5 * 60 * 1000); await x.flow.reconcile();
    assert.equal(x.state(), "failed"); assert.equal(String(x.db.prepare("SELECT reason FROM automatic_pr_work").get()?.reason), "ci_evidence_timeout");
  } finally { x.close(); }
}
// Latency: a registered-suites policy dispatches on the deterministic plan (every observation suite runs and must pass,
// so the model could only delay dispatch), and a completed-run wake keeps re-reading while GitHub's run listing lags.
{
  const x = await harness();
  try {
    await x.flow.onEvent(x.event, "pull_request"); await x.flow.reconcile();
    assert.deepEqual(x.models, [false], "The first plan of a registered-suites check never waits on the model");
    assert.equal(x.state(), "collecting");
    assert.equal(await x.flow.reconcile(42, { afterRun: true }), "retry", "A completed-run wake that still finds the run listed as running is re-sent");
    assert.equal(await x.flow.reconcile(42), "done", "Any other wake of running work leaves it to the run's own completion wake");
    x.github.complete("success", [{ suiteId: "stack-smoke", status: "passed", tests: 12 }, { suiteId: "stack-chat", status: "passed", tests: 3 }]);
    assert.equal(await x.flow.reconcile(42, { afterRun: true }), "done");
    assert.equal(x.state(), "passed"); assert.deepEqual(x.checks(), ["completed:success"]);
  } finally { x.close(); }
}
// A plan not ready on the push's own wake (its evidence unreadable for a moment) is retried by that wake, not the sweep.
{
  const x = await harness();
  try {
    x.holdPlan(1); await x.flow.onEvent(x.event, "pull_request");
    assert.equal(await x.flow.reconcile(42), "retry"); assert.equal(x.state(), "waiting_plan"); assert.equal(x.github.state.dispatches.length, 0);
    assert.equal(await x.flow.reconcile(42), "done"); assert.equal(x.state(), "collecting"); assert.equal(x.github.state.dispatches.length, 1);
  } finally { x.close(); }
  const y = await harness();
  try {
    y.holdPlan(3); await y.flow.onEvent(y.event, "pull_request");
    assert.equal(await y.flow.reconcile(42), "retry");
    y.later(3 * 60_000); assert.equal(await y.flow.reconcile(42), "done", "A plan still not ready after three minutes is left to the sweep");
    assert.equal(y.state(), "waiting_plan");
  } finally { y.close(); }
}
// The planner prepares the input (PR evidence through the broker, inventory, catalog) once when it does not sample. The
// two identity re-reads around a model call are kept only when the model runs; the deterministic plan is unchanged.
{
  const f = await registeredSuitesFixture();
  for (const [allowModel, sampled, prepares] of [[false, 0, 1], [true, 1, 3]] as const) {
    let prepared = 0, samples = 0, currents = 0, imports = 0;
    const plan = automaticPlanner({ readInventory: async () => f.inventory, planningBlockers: new Map(),
      current: async () => { currents++; }, importInventory: async () => { imports++; },
      prepare: async () => { prepared++; return { status: "ready", input: { ...f.plan.input, budgets: { planningTokens: 120000, explorationSeconds: 0 } }, policy: f.plan.policy, inventory: f.inventory } as never; },
      sampler: () => ({ createMessage: async () => { samples++; return { model: "synthetic", role: "assistant", stopReason: "endTurn",
        content: { type: "text", text: JSON.stringify({ schemaVersion: 1, selections: [], advisoryScenarios: [], missingCoverage: [], exclusions: [] }) } }; } }) as never });
    const result = await plan(42, f.candidate, allowModel);
    assert.equal(samples, sampled); assert.equal(prepared, prepares, `prepare calls with allowModel=${allowModel}`); assert.equal(imports, 1);
    assert.equal(currents, allowModel ? 3 : 1);
    if (!allowModel) assert.deepEqual([result?.fallback, result?.selectedSuites.map(s => s.suiteId)], [f.plan.fallback, f.plan.selectedSuites.map(s => s.suiteId)], "The single-prepare plan selects the same suites");
  }
}
// A current-state read that runs out of time while collecting is unknown, not stale: the check keeps collecting,
// whether the run is still in progress or has just completed, and settles on the next pass that can read it.
{
  const x = await harness();
  try {
    await x.flow.onEvent(x.event, "pull_request"); await x.flow.reconcile();
    assert.equal(x.state(), "collecting");
    x.slowCurrent(true);
    assert.equal(await x.flow.reconcile(42, { afterRun: true }), "retry"); assert.equal(x.state(), "collecting", "A slow read while the run is in progress keeps collecting");
    x.github.complete("success", [{ suiteId: "stack-smoke", status: "passed", tests: 12 }, { suiteId: "stack-chat", status: "passed", tests: 3 }]);
    assert.equal(await x.flow.reconcile(42, { afterRun: true }), "retry"); assert.equal(x.state(), "collecting", "A slow read after the run completed keeps collecting");
    assert.deepEqual(x.checks(), ["in_progress:null"], "No failed check is published for a slow read");
    x.slowCurrent(false);
    await x.flow.reconcile(42, { afterRun: true });
    assert.equal(x.state(), "passed"); assert.deepEqual(x.checks(), ["completed:success"]);
  } finally { x.close(); }
}
{
  const x = await harness();
  try {
    await x.flow.onEvent(x.event, "pull_request"); await x.flow.reconcile();
    x.slowCurrent(true); x.later(24 * 60 * 60_000);
    await x.flow.reconcile(42);
    assert.equal(x.state(), "failed", "The evidence timeout still bounds a read that never succeeds");
  } finally { x.close(); }
}
// Dispatch's currency check reuses a ready prepare from the last minute; an older, blocked or other-candidate one is read again.
{
  let time = 0, reads = 0, status = "ready";
  const p = rememberedPrepares(async (pr, candidate) => { reads++; return { status, pr, candidate } as never; }, () => time);
  await p.fresh(42, "a"); time += PREPARE_REUSE_MS - 1; await p.recent(42, "a"); assert.equal(reads, 1, "A fresh prepare is reused");
  await p.recent(42, "b"); assert.equal(reads, 2, "Another candidate is read");
  time += 2; await p.recent(42, "a"); assert.equal(reads, 3, "A prepare older than the window is read again");
  status = "blocked"; await p.fresh(43, "a"); await p.recent(43, "a"); assert.equal(reads, 5, "A blocked prepare is never reused");
}
console.log("Registered suites: tenant policy, generic dispatch inputs, artifact/conclusion results, untrusted runs, label triggers, runner merges (unrelated merges keep the run, runner changes cancel it), closed/pushed PRs conclude neutral with the run cancelled, stranded backlog retired once, broker-verified retire and policy deadlines passed; offline only");
