import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { exportJWK, generateKeyPair } from "jose";
import broker from "./integration-broker.js";
import { hashToken } from "../apps/server/src/cloudflare-storage.js";
import { createSqliteD1 } from "../apps/server/src/sqlite-d1-self-check.js";
import { MERGE_RISK_API, MERGE_RISK_CANDIDATE as candidate, MERGE_RISK_INSTALLATION, MERGE_RISK_REPOSITORY, mergeRiskAppConfig } from "../apps/server/src/merge-risk-fixture.js";
import { fakeMergeGitHub, mergeRiskCompleted, suitesCheck } from "../apps/server/src/merge-risk-merge-fixture.js";
import { AUTO_MERGE_PERMISSION_MISSING, parseMergeRiskMarker } from "../apps/server/src/merge-risk-marker.js";

// The broker's merge route: the merge-risk allow-list, a strict operation, and a merge only of a head this
// App itself already published as eligible (enforce) and suites-green -- never on the tenant's word.
const root = path.resolve(import.meta.dirname, "..");
const database = new DatabaseSync(":memory:");
database.exec("PRAGMA foreign_keys = ON");
for (const name of ["0001_initial.sql", "0002_linear_oauth.sql", "0003_universal_mcp.sql"]) database.exec(await readFile(path.join(root, "broker-migrations", name), "utf8"));
const now = new Date().toISOString();
const tokens = { esconsulting: "esconsulting-broker-token-at-least-32-characters", other: "other-broker-token-that-is-at-least-32-characters" };
for (const [id, token] of Object.entries(tokens)) database.prepare("INSERT INTO broker_tenants (id, public_origin, token_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run(id, `https://${id}.bugspray.io`, await hashToken(token), now, now);
for (const [installation, tenant] of [[MERGE_RISK_INSTALLATION, "esconsulting"], [555, "esconsulting"], [888, "other"]] as const) {
  database.prepare("INSERT INTO broker_github_installations (installation_id, tenant_id, account, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run(installation, tenant, tenant, now, now);
}
const config = mergeRiskAppConfig();
const { publicKey, privateKey } = await generateKeyPair("ES256", { extractable: true });
const env = {
  CONTROL_DB: createSqliteD1(database),
  BUGSPRAY_BROKER_PUBLIC_JWK: JSON.stringify({ ...await exportJWK(publicKey), alg: "ES256", use: "sig" }),
  BUGSPRAY_BROKER_SIGNING_JWK: JSON.stringify({ ...await exportJWK(privateKey), alg: "ES256", use: "sig" }),
  BUGSPRAY_BROKER_PUBLIC_URL: "https://integrations.bugspray.io", BUGSPRAY_MCP_PUBLIC_URL: "https://mcp.bugspray.io", BUGSPRAY_PORTAL_PUBLIC_URL: "https://bugspray.io",
  BUGSPRAY_GITHUB_APP_ID: config.appId, BUGSPRAY_GITHUB_APP_SLUG: "bugspray", BUGSPRAY_GITHUB_APP_PRIVATE_KEY: config.privateKey, GITHUB_API_URL: MERGE_RISK_API,
  BUGSPRAY_LINEAR_CLIENT_ID: "linear-client", BUGSPRAY_LINEAR_CLIENT_SECRET: "linear-secret", BUGSPRAY_SLACK_CLIENT_ID: "slack-client", BUGSPRAY_SLACK_CLIENT_SECRET: "slack-secret",
  BUGSPRAY_AUTOMATIC_PR_TENANTS: JSON.stringify([{ tenantId: "esconsulting", mode: "registered-suites", installationId: MERGE_RISK_INSTALLATION, repositoryId: MERGE_RISK_REPOSITORY.id,
    repository: MERGE_RISK_REPOSITORY.fullName, workflow: ".github/workflows/bugspray.yml", ref: "refs/heads/main" }])
};
const target = { installationId: MERGE_RISK_INSTALLATION, repositoryId: MERGE_RISK_REPOSITORY.id, repository: MERGE_RISK_REPOSITORY.fullName };
async function call(route: string, operation: unknown, tenant: keyof typeof tokens = "esconsulting", extra: Record<string, unknown> = {}) {
  const response = await broker.fetch!(new Request(`https://integrations.bugspray.io/internal/github/${route}`, { method: "POST", body: JSON.stringify({ ...target, ...extra, operation }),
    headers: { Authorization: `Bearer ${tokens[tenant]}`, "Content-Type": "application/json", "X-Bugspray-Tenant": tenant } }), env as never, {} as never);
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}
const autoMerge = (extra: Record<string, unknown> = {}, tenant: keyof typeof tokens = "esconsulting") => call("merge-risk/auto-merge", { kind: "auto-merge", pr: 42, candidate }, tenant, extra);
const audits = () => database.prepare("SELECT action, target, status FROM broker_audit_events WHERE action IN ('MERGE_PULL_REQUEST','READ_MERGE_RISK_OVERRIDE','DISABLE_AUTO_MERGE') ORDER BY rowid").all()
  .map(r => `${r.action}|${r.target}|${r.status}`);

const github = fakeMergeGitHub(), restore = github.install();
const errors: unknown[][] = [], error = console.error;
console.error = (...args: unknown[]) => { errors.push(args); };
try {
  // The same allow-list as the merge-risk route; nothing reaches GitHub for a refused request.
  assert.deepEqual(await autoMerge({}, "other"), { status: 400, body: { error: "merge_risk_not_enabled" } });
  assert.deepEqual(await autoMerge({ installationId: 555 }), { status: 403, body: { error: "merge_risk_repository_not_approved" } });
  assert.equal((await autoMerge({ repositoryId: 1 })).status, 403);
  assert.equal((await autoMerge({ repository: "esconsulting-io/other" })).status, 403);
  for (const operation of [{ kind: "auto-merge", pr: 42, candidate, mergeMethod: "merge" }, { kind: "merge-risk-check", pr: 42, candidate, state: "pending" }, { kind: "auto-merge", pr: 42 }]) {
    assert.deepEqual(await call("merge-risk/auto-merge", operation), { status: 400, body: { error: "merge_risk_operation_invalid" } });
  }
  assert.equal(github.state.calls.length, 0, "refused requests never reach GitHub");

  // The broker refuses on its own reading of GitHub: an ineligible published check merges nothing.
  github.state.checks = [suitesCheck()];
  const ineligible = mergeRiskCompleted({ highRisk: true });
  assert.deepEqual((await call("merge-risk", ineligible)).body, { accepted: true }, "the tenant publishes an ineligible check through the publish route");
  assert.equal(parseMergeRiskMarker(github.state.checks.at(-1)!.output?.text)?.eligible, false);
  assert.deepEqual(await autoMerge(), { status: 500, body: { error: "auto_merge_check_not_eligible" } }, "a tenant asking anyway is refused");
  assert.deepEqual(github.mutations(), []);
  // A shadow-mode eligible check is not an enforce decision.
  assert.deepEqual((await call("merge-risk", mergeRiskCompleted({ mode: "shadow" }))).body, { accepted: true });
  assert.deepEqual((await autoMerge()).body, { error: "auto_merge_check_not_eligible" });
  // Suites not green from this App: refused even with an eligible enforce check.
  assert.deepEqual((await call("merge-risk", mergeRiskCompleted())).body, { accepted: true });
  github.state.checks = github.state.checks.map(c => c.name === "Bugspray / registered suites" ? { ...c, conclusion: "failure" } : c);
  assert.deepEqual((await autoMerge()).body, { error: "auto_merge_suites_not_passed" });
  github.state.checks = github.state.checks.map(c => c.name === "Bugspray / registered suites" ? { ...c, conclusion: "success" } : c);
  // The head moved after the check was published.
  github.state.pr.head.sha = "b".repeat(40);
  assert.deepEqual((await autoMerge()).body, { error: "auto_merge_head_moved" });
  github.state.pr.head.sha = candidate;
  assert.deepEqual(github.mutations(), [], "no refusal enabled or merged anything");

  // Published eligible in enforce mode, suites green, head current: native auto-merge, once.
  assert.deepEqual(await autoMerge(), { status: 200, body: { status: "enabled", mechanism: "auto_merge" } });
  assert.deepEqual(await autoMerge(), { status: 200, body: { status: "already_enabled", mechanism: "none" } }, "never twice");
  assert.deepEqual(github.mutations(), ["enable"]);
  const writeTokens = github.state.tokens.filter(t => (t.permissions as Record<string, string>).contents);
  assert.equal(writeTokens.length, 6, "one contents-write token per auto-merge request, and none for publishing");
  assert.ok(writeTokens.every(t => JSON.stringify(t.permissions) === JSON.stringify({ contents: "write", pull_requests: "write", checks: "read" })));
  assert.ok(github.state.tokens.filter(t => !(t.permissions as Record<string, string>).contents).length > 0, "the publish route keeps its own narrower tokens");
  // The outcome is published back on the same check.
  assert.deepEqual((await call("merge-risk", { ...mergeRiskCompleted(), autoMerge: { status: "enabled" } })).body, { accepted: true });
  assert.match(github.state.checks.at(-1)!.output!.title, /· auto-merge enabled$/);
  // A "merged" outcome needs a merged pull request.
  assert.equal((await call("merge-risk", { ...mergeRiskCompleted(), autoMerge: { status: "merged" } })).body.error, "merge_risk_pr_not_current");
  // ...and an outcome is refused on a shadow or ineligible check.
  assert.equal((await call("merge-risk", { ...mergeRiskCompleted({ mode: "shadow" }), autoMerge: { status: "enabled" } })).body.error, "merge_risk_eligibility_inconsistent");

  // Disable only touches what this App enabled.
  assert.deepEqual((await call("merge-risk/auto-merge", { kind: "auto-merge-disable", pr: 42 })).body, { status: "disabled" });

  // Already merged: a no-op, never a second merge.
  github.state.pr.state = "closed"; github.state.pr.merged = true;
  assert.deepEqual((await autoMerge()).body, { status: "already_merged", mechanism: "none" });
  assert.deepEqual((await call("merge-risk", { ...mergeRiskCompleted(), autoMerge: { status: "already_merged" } })).body, { accepted: true }, "the outcome lands on a merged pull request");
  github.state.pr.state = "open"; github.state.pr.merged = false;

  // Missing contents: write reaches the tenant as the stable code, audited as refused.
  github.state.tokenStatus = 422;
  assert.deepEqual(await autoMerge(), { status: 500, body: { error: AUTO_MERGE_PERMISSION_MISSING } });
  github.state.tokenStatus = 201;

  // Every attempt is audited as MERGE_PULL_REQUEST with the head; the override read has its own action.
  assert.deepEqual((await call("merge-risk/auto-merge", { kind: "override", pr: 42, candidate })).body, { login: null });
  const target = `${MERGE_RISK_REPOSITORY.fullName}#42@${candidate}`;
  assert.deepEqual(audits(), [
    `MERGE_PULL_REQUEST|${target}|409`, `MERGE_PULL_REQUEST|${target}|409`, `MERGE_PULL_REQUEST|${target}|409`, `MERGE_PULL_REQUEST|${target}|409`,
    `MERGE_PULL_REQUEST|${target}|200`, `MERGE_PULL_REQUEST|${target}|200`,
    `DISABLE_AUTO_MERGE|${MERGE_RISK_REPOSITORY.fullName}#42|200`,
    `MERGE_PULL_REQUEST|${target}|200`, `MERGE_PULL_REQUEST|${target}|403`,
    `READ_MERGE_RISK_OVERRIDE|${target}|200`
  ]);
} finally { restore(); console.error = error; database.close(); }
console.log("Merge risk auto-merge broker self-check passed: allow-list and strict schema, refusal unless this App published the head eligible (enforce) and suites-green, head-bound auto-merge once, merged no-op, permission code, audited");
