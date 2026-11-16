import assert from "node:assert/strict";
import { MERGE_RISK_CHECK, mergeRiskCheckOutput } from "./merge-risk-github.js";
import { MERGE_RISK_CANDIDATE as candidate, MERGE_RISK_INSTALLATION, MERGE_RISK_REPOSITORY, mergeRiskAppConfig } from "./merge-risk-fixture.js";
import { fakeMergeGitHub, mergeRiskCompleted, publishedMergeRiskCheck, suitesCheck } from "./merge-risk-merge-fixture.js";
import { AUTO_MERGE_PERMISSION_MISSING, AUTO_MERGE_REQUIRES_BRANCH_PROTECTION, parseMergeRiskMarker, renderMergeRiskMarker } from "./merge-risk-marker.js";
import { directMergeRiskMergeActions, mergeRiskMergeOperationSchema } from "./merge-risk-merge.js";
import { mergeRiskEligibility } from "./merge-risk.js";

const signal = new AbortController().signal;
const other = "b".repeat(40);

// --- The marker: exact, last line only, never forgeable from rendered data. ---
const marker = { pr: 42, candidate, mode: "enforce" as const, eligible: true, override: null };
assert.deepEqual(parseMergeRiskMarker(`table\n\n${renderMergeRiskMarker(marker)}\n`), marker);
assert.deepEqual(parseMergeRiskMarker(renderMergeRiskMarker({ ...marker, override: "octo-cat" }))?.override, "octo-cat");
assert.equal(parseMergeRiskMarker(`${renderMergeRiskMarker(marker)}\ntrailing`), null, "only the last line counts");
assert.equal(parseMergeRiskMarker(renderMergeRiskMarker(marker).replace("eligible=true", "eligible=yes")), null);
assert.throws(() => renderMergeRiskMarker({ ...marker, override: "bugspray[bot]" }), /merge_risk_override_login_invalid/);
const eligible = mergeRiskCompleted();
assert.deepEqual(eligible.eligibility, { eligible: true, failedGate: null }, "fixture: a small tested change is eligible");
const shownText = mergeRiskCheckOutput(eligible).text!;
assert.deepEqual(parseMergeRiskMarker(shownText), marker, "the published check carries the marker");
// A file path is evidence in a table row; even one spelling the marker cannot become the last line.
const forged = mergeRiskCompleted();
forged.result = { ...forged.result, reasons: forged.result.reasons.map((r, i) => i ? r : { ...r, evidence: renderMergeRiskMarker({ ...marker, pr: 7 }) }) };
assert.equal(parseMergeRiskMarker(mergeRiskCheckOutput(forged).text)?.pr, 42, "a forged marker in evidence is escaped and never last");
const ineligible = mergeRiskCompleted({ highRisk: true });
assert.equal(parseMergeRiskMarker(mergeRiskCheckOutput(ineligible).text)?.eligible, false);
assert.equal(parseMergeRiskMarker(mergeRiskCheckOutput(mergeRiskCompleted({ mode: "shadow" })).text)?.mode, "shadow");

// --- Check copy: what Bugspray did. ---
assert.match(mergeRiskCheckOutput(mergeRiskCompleted({ mode: "shadow" })).title, /^Merge risk 20\/100 · eligible \(shadow\)$/);
assert.match(mergeRiskCheckOutput(eligible).title, /· eligible, enabling auto-merge$/);
assert.match(mergeRiskCheckOutput({ ...eligible, autoMerge: { status: "enabled" } }).title, /· auto-merge enabled$/);
assert.match(mergeRiskCheckOutput({ ...eligible, autoMerge: { status: "merged" } }).title, /· merged$/);
const denied = mergeRiskCheckOutput({ ...eligible, autoMerge: { status: "failed", code: AUTO_MERGE_PERMISSION_MISSING } });
assert.match(denied.title, /· eligible, but auto-merge failed: auto_merge_permission_missing$/);
assert.match(denied.summary, /Eligible, but Bugspray lacks permission to merge: an org owner must grant the GitHub App Contents: write/);
const overridden = { ...ineligible, eligibility: mergeRiskEligibility({ score: ineligible.result.score, threshold: 30, suites: { state: "passed" }, ticket: ineligible.ticket, override: true }), override: { login: "maintainer" } };
assert.match(mergeRiskCheckOutput(overridden).title, /^Merge risk 70\/100 · eligible, enabling auto-merge · override by @maintainer$/);
assert.equal(parseMergeRiskMarker(mergeRiskCheckOutput(overridden).text)?.override, "maintainer");

// --- Strict operations. ---
for (const value of [{ kind: "auto-merge", pr: 42, candidate, method: "merge" }, { kind: "auto-merge", pr: 42, candidate: "abc" }, { kind: "merge", pr: 42, candidate },
  { kind: "auto-merge-disable", pr: 42, candidate }, { kind: "override", pr: 42 }]) {
  assert.equal(mergeRiskMergeOperationSchema.safeParse(value).success, false, JSON.stringify(value));
}

const config = mergeRiskAppConfig();
const actions = directMergeRiskMergeActions(config, MERGE_RISK_INSTALLATION, MERGE_RISK_REPOSITORY);
async function scenario(label: string, setup: (g: ReturnType<typeof fakeMergeGitHub>) => void, run: (g: ReturnType<typeof fakeMergeGitHub>) => Promise<void>) {
  const github = fakeMergeGitHub(); setup(github);
  const restore = github.install();
  try { await run(github); } catch (error) { throw Object.assign(error as Error, { message: `${label}: ${(error as Error).message}` }); } finally { restore(); }
}
const autoMerge = () => actions({ kind: "auto-merge", pr: 42, candidate }, signal);

// --- Override detection. ---
const approve = (id: number, login: string, commit = candidate, type = "User", state = "APPROVED") => ({ id, state, commit_id: commit, user: { login, type } });
await scenario("override", g => {
  g.state.permissions = { writer: "write", reader: "read", admin: "admin", stale: "write" };
}, async g => {
  const override = async () => (await actions({ kind: "override", pr: 42, candidate }, signal) as { login: string | null }).login;
  assert.equal(await override(), null, "no reviews, no override");
  g.state.reviews = [approve(1, "stale", other)];
  assert.equal(await override(), null, "an approval of an older commit does not count");
  g.state.reviews.push(approve(2, "bugspray-helper[bot]", candidate, "Bot"));
  g.state.permissions["bugspray-helper[bot]"] = "admin";
  assert.equal(await override(), null, "a bot approval does not count");
  g.state.reviews.push(approve(3, "reader"));
  assert.equal(await override(), null, "an approval from a read-only user does not count");
  g.state.reviews.push(approve(4, "writer"));
  assert.equal(await override(), "writer", "a write-permission approval of the current head is an override");
  g.state.reviews.push(approve(5, "writer", candidate, "User", "CHANGES_REQUESTED"));
  assert.equal(await override(), null, "the user's later change request withdraws it");
  g.state.reviews.push(approve(6, "admin", candidate, "User", "COMMENTED"), approve(7, "admin"));
  assert.equal(await override(), "admin");
  assert.ok(g.state.tokens.every(t => JSON.stringify(t.permissions) === JSON.stringify({ pull_requests: "read" })), "the override read asks for pull requests read only");
  assert.deepEqual(g.mutations(), []);
});

// --- Enforce + eligible: native auto-merge, squash, bound to the head. ---
await scenario("enable", () => {}, async g => {
  assert.deepEqual(await autoMerge(), { status: "enabled", mechanism: "auto_merge" });
  assert.deepEqual(g.mutations(), ["enable"]);
  assert.match(g.state.graphql[0].query, /mergeMethod: SQUASH, expectedHeadOid: \$head/);
  assert.deepEqual(g.state.graphql[0].variables, { id: "PR_kwDOfixture42", head: candidate });
  assert.deepEqual(g.state.tokens.map(t => t.permissions), [{ contents: "write", pull_requests: "write", checks: "read" }]);
  assert.ok(g.state.tokens.every(t => JSON.stringify(t.repository_ids) === JSON.stringify([MERGE_RISK_REPOSITORY.id])));
  // Never twice: auto-merge already on is a no-op.
  assert.deepEqual(await autoMerge(), { status: "already_enabled", mechanism: "none" });
  assert.deepEqual(g.mutations(), ["enable"]);
});

// --- Fallback to the REST merge endpoint, bound to the candidate by `sha`. ---
for (const message of ["Pull request Auto merge is not allowed for this repository", "Pull request Pull request is in clean status"]) {
  await scenario(`fallback: ${message}`, g => { g.state.enableErrors = [{ type: "UNPROCESSABLE", message }]; }, async g => {
    assert.deepEqual(await autoMerge(), { status: "merged", mechanism: "merge" });
    assert.deepEqual(g.state.merges, [{ sha: candidate, merge_method: "squash" }], "the REST merge names the candidate sha");
    // Already merged: a no-op.
    assert.deepEqual(await autoMerge(), { status: "already_merged", mechanism: "none" });
    assert.equal(g.state.merges.length, 1);
  });
}
await scenario("fallback refused for a moved head", g => { g.state.enableErrors = [{ message: "Pull request is in clean status" }]; g.state.mergeStatus = 409; }, async () => {
  await assert.rejects(autoMerge(), /auto_merge_head_moved/);
});

// --- The REST fallback never gets around the repository's own CI. ---
const noProtection = "Pull request Protected branch rules not configured for this branch";
for (const [label, setup] of [
  ["an unprotected branch", (g: ReturnType<typeof fakeMergeGitHub>) => { g.state.protection = null; }],
  ["protection without required checks", (g: ReturnType<typeof fakeMergeGitHub>) => { g.state.protection = { enabled: true, required_status_checks: null }; }],
  ["required checks switched off", (g: ReturnType<typeof fakeMergeGitHub>) => { g.state.protection = { enabled: true, required_status_checks: { enforcement_level: "off", contexts: ["ci"], checks: [] } }; }],
  ["a ruleset with no required checks", (g: ReturnType<typeof fakeMergeGitHub>) => { g.state.protection = null; g.state.rules = [{ type: "pull_request" }, { type: "required_status_checks", parameters: { required_status_checks: [] } }]; }]
] as const) {
  await scenario(`fallback: ${label}`, g => { setup(g); g.state.enableErrors = [{ type: "UNPROCESSABLE", message: noProtection }]; }, async g => {
    await assert.rejects(autoMerge(), new RegExp(`^Error: ${AUTO_MERGE_REQUIRES_BRANCH_PROTECTION}$`), label);
    assert.deepEqual(g.state.merges, [], `${label}: no merge call`);
  });
}
const unprotected = mergeRiskCheckOutput({ ...eligible, autoMerge: { status: "failed", code: AUTO_MERGE_REQUIRES_BRANCH_PROTECTION } });
assert.match(unprotected.title, /eligible, but auto-merge failed: auto_merge_requires_branch_protection$/);
assert.match(unprotected.summary, /Eligible, but this repository's default branch has no required status checks, so Bugspray will not merge it: protect the branch with required checks\./);
for (const mergeable of ["blocked", "unstable", "behind", "dirty", "draft", "has_hooks"]) {
  await scenario(`fallback: protected but ${mergeable}`, g => { g.state.pr.mergeable_state = mergeable; g.state.enableErrors = [{ message: "Pull request Auto merge is not allowed for this repository" }]; }, async g => {
    await assert.rejects(autoMerge(), /auto_merge_not_mergeable/, mergeable);
    assert.deepEqual(g.state.merges, [], `${mergeable}: no merge call`);
  });
}
await scenario("fallback: required checks from a ruleset, clean", g => {
  g.state.protection = null; g.state.rules = [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "Build and test (Node 22)" }] } }];
  g.state.enableErrors = [{ message: "Pull request Auto merge is not allowed for this repository" }];
}, async g => {
  assert.deepEqual(await autoMerge(), { status: "merged", mechanism: "merge" });
  assert.deepEqual(g.state.merges, [{ sha: candidate, merge_method: "squash" }]);
});
await scenario("fallback: mergeable_state computed lazily", g => { g.state.mergeableStates = ["clean", "unknown", "clean"]; g.state.enableErrors = [{ message: "Pull request is in clean status" }]; }, async g => {
  // The first read is verification; the fallback re-reads, gets unknown, waits once and reads clean.
  assert.deepEqual(await autoMerge(), { status: "merged", mechanism: "merge" });
  assert.deepEqual(g.state.merges, [{ sha: candidate, merge_method: "squash" }]);
});
await scenario("fallback: mergeable_state never computed", g => { g.state.pr.mergeable_state = "unknown"; g.state.enableErrors = [{ message: "Pull request is in clean status" }]; }, async g => {
  await assert.rejects(autoMerge(), /auto_merge_not_mergeable/);
  assert.deepEqual(g.state.merges, []);
});

// --- The broker's independent re-verification: every refusal leaves the pull request untouched. ---
const refusals: [string, (g: ReturnType<typeof fakeMergeGitHub>) => void, RegExp][] = [
  ["the check says ineligible", g => { g.state.checks[0] = publishedMergeRiskCheck(mergeRiskCompleted({ highRisk: true })); }, /auto_merge_check_not_eligible/],
  ["the check is shadow mode", g => { g.state.checks[0] = publishedMergeRiskCheck(mergeRiskCompleted({ mode: "shadow" })); }, /auto_merge_check_not_eligible/],
  ["the check is still in progress", g => { g.state.checks[0] = { ...g.state.checks[0], status: "in_progress", conclusion: null }; }, /auto_merge_check_not_eligible/],
  ["no merge-risk check", g => { g.state.checks = [suitesCheck()]; }, /auto_merge_check_not_eligible/],
  ["only another App's eligible check", g => { g.state.checks[0] = { ...g.state.checks[0], appId: 99 }; }, /auto_merge_check_not_eligible/],
  ["a newer ineligible run", g => { g.state.checks.push(publishedMergeRiskCheck(mergeRiskCompleted({ highRisk: true }), { id: 501 })); }, /auto_merge_check_not_eligible/],
  ["a check for another pull request", g => { g.state.checks[0] = { ...g.state.checks[0], external_id: `merge-risk:v1:41:${candidate}` }; }, /auto_merge_check_not_eligible/],
  ["a check without the marker", g => { g.state.checks[0] = { ...g.state.checks[0], output: { title: "Merge risk 20/100 · eligible", summary: "x", text: "Eligible." } }; }, /auto_merge_check_not_eligible/],
  ["an override nobody gave", g => { g.state.checks[0] = publishedMergeRiskCheck({ ...overridden }); }, /auto_merge_override_not_verified/],
  ["suites failed", g => { g.state.checks[1] = suitesCheck({ conclusion: "failure" }); }, /auto_merge_suites_not_passed/],
  ["suites still running", g => { g.state.checks[1] = suitesCheck({ status: "in_progress", conclusion: null }); }, /auto_merge_suites_not_passed/],
  ["suites green only from another App", g => { g.state.checks[1] = suitesCheck({ appId: 99 }); }, /auto_merge_suites_not_passed/],
  ["suites green for another pull request", g => { g.state.checks[1] = suitesCheck({ external_id: `automatic-pr:v1:41:${candidate}:${"d".repeat(64)}` }); }, /auto_merge_suites_not_passed/],
  ["the head moved", g => { g.state.pr.head.sha = other; }, /auto_merge_head_moved/],
  ["a fork", g => { g.state.pr.head.repo = { id: 9 }; }, /auto_merge_fork/],
  ["a deleted fork", g => { g.state.pr.head.repo = null; }, /auto_merge_fork/],
  ["a draft", g => { g.state.pr.draft = true; }, /auto_merge_pr_draft/],
  ["a closed pull request", g => { g.state.pr.state = "closed"; }, /auto_merge_pr_not_open/],
  ["a base that is not the default branch", g => { g.state.pr.base.ref = "release"; }, /auto_merge_base_not_default/]
];
for (const [label, setup, code] of refusals) {
  await scenario(`refuse: ${label}`, setup, async g => {
    await assert.rejects(autoMerge(), code, label);
    assert.deepEqual(g.mutations(), [], `${label}: nothing was enabled or merged`);
  });
}
await scenario("override verified", g => { g.state.checks[0] = publishedMergeRiskCheck(overridden); g.state.reviews = [approve(1, "maintainer")]; g.state.permissions = { maintainer: "maintain" }; }, async g => {
  assert.deepEqual(await autoMerge(), { status: "enabled", mechanism: "auto_merge" }, "a live write-permission approval on the head backs the override");
  assert.deepEqual(g.mutations(), ["enable"]);
});
await scenario("already merged", g => { g.state.pr.state = "closed"; g.state.pr.merged = true; }, async g => {
  assert.deepEqual(await autoMerge(), { status: "already_merged", mechanism: "none" });
  assert.deepEqual(g.mutations(), []);
});

// --- Missing contents: write is one stable code, wherever GitHub says it. ---
await scenario("permission: token", g => { g.state.tokenStatus = 422; }, async g => {
  await assert.rejects(autoMerge(), new RegExp(`^Error: ${AUTO_MERGE_PERMISSION_MISSING}$`));
  assert.equal(g.state.calls.filter(c => c.includes("/repos/")).length, 0);
});
await scenario("permission: GraphQL", g => { g.state.enableErrors = [{ type: "FORBIDDEN", message: "Resource not accessible by integration" }]; }, async g => {
  await assert.rejects(autoMerge(), new RegExp(AUTO_MERGE_PERMISSION_MISSING));
  assert.equal(g.state.merges.length, 0, "a permission refusal does not fall back to merging");
});
await scenario("permission: REST merge", g => { g.state.enableErrors = [{ message: "Pull request is in clean status" }]; g.state.mergeStatus = 403; }, async () => {
  await assert.rejects(autoMerge(), new RegExp(AUTO_MERGE_PERMISSION_MISSING));
});

// --- Disabling only the auto-merge this App enabled. ---
await scenario("disable", g => { g.state.pr.auto_merge = { enabled_by: { login: "bugspray[bot]", type: "Bot" }, merge_method: "squash" }; }, async g => {
  assert.deepEqual(await actions({ kind: "auto-merge-disable", pr: 42 }, signal), { status: "disabled" });
  assert.deepEqual(await actions({ kind: "auto-merge-disable", pr: 42 }, signal), { status: "not_enabled" });
  g.state.pr.auto_merge = { enabled_by: { login: "maintainer", type: "User" }, merge_method: "squash" };
  assert.deepEqual(await actions({ kind: "auto-merge-disable", pr: 42 }, signal), { status: "not_ours" }, "a human's auto-merge is left alone");
  assert.deepEqual(g.mutations(), ["disable"]);
});
await scenario("disable without a slug", g => { g.state.pr.auto_merge = { enabled_by: { login: "[bot]", type: "Bot" }, merge_method: "squash" }; }, async g => {
  const slugless = directMergeRiskMergeActions({ ...config, slug: "" }, MERGE_RISK_INSTALLATION, MERGE_RISK_REPOSITORY);
  assert.deepEqual(await slugless({ kind: "auto-merge-disable", pr: 42 }, signal), { status: "not_ours" }, "without a slug nothing is disabled");
  assert.deepEqual(g.mutations(), []);
});
assert.equal(MERGE_RISK_CHECK, "Bugspray / merge risk");
console.log("Merge risk merge self-check passed: marker round trip and forgery, check copy, override (stale head, bot, read-only, withdrawn), squash auto-merge bound to the head, REST fallback only on a protected clean branch with sha, independent re-verification refusals, no double merge, auto_merge_permission_missing, bot-only disable");
