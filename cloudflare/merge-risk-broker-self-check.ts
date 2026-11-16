import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { exportJWK, generateKeyPair } from "jose";
import broker from "./integration-broker.js";
import { hashToken } from "../apps/server/src/cloudflare-storage.js";
import { createSqliteD1 } from "../apps/server/src/sqlite-d1-self-check.js";
import { computeMergeRisk, mergeRiskEligibility } from "../apps/server/src/merge-risk.js";
import { mergeRiskResultForCheck } from "../apps/server/src/merge-risk-github.js";
import { MERGE_RISK_API, MERGE_RISK_CANDIDATE as candidate, MERGE_RISK_INSTALLATION, MERGE_RISK_REPOSITORY, fakeMergeRiskGitHub, mergeRiskAppConfig } from "../apps/server/src/merge-risk-fixture.js";
import { RECORDS_REPOSITORY_ID } from "../apps/shared/records-pilot.js";

// The broker's merge-risk route adds no repository of its own: only a repository the automatic PR
// allow-list already approves for the tenant, a strict structured operation, and the current PR head.
const root = path.resolve(import.meta.dirname, "..");
const database = new DatabaseSync(":memory:");
database.exec("PRAGMA foreign_keys = ON");
for (const name of ["0001_initial.sql", "0002_linear_oauth.sql", "0003_universal_mcp.sql"]) database.exec(await readFile(path.join(root, "broker-migrations", name), "utf8"));
const now = new Date().toISOString();
const tokens = { esconsulting: "esconsulting-broker-token-at-least-32-characters", syncly: "syncly-broker-token-that-is-at-least-32-characters", other: "other-broker-token-that-is-at-least-32-characters" };
for (const [id, token] of Object.entries(tokens)) database.prepare("INSERT INTO broker_tenants (id, public_origin, token_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run(id, `https://${id}.bugspray.io`, await hashToken(token), now, now);
const installations: [number, string][] = [[MERGE_RISK_INSTALLATION, "esconsulting"], [555, "esconsulting"], [777, "syncly"], [888, "other"]];
for (const [installation, tenant] of installations) database.prepare("INSERT INTO broker_github_installations (installation_id, tenant_id, account, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run(installation, tenant, tenant, now, now);

const config = mergeRiskAppConfig();
const { publicKey, privateKey } = await generateKeyPair("ES256", { extractable: true });
const allowList = [{ tenantId: "syncly", mode: "records-pilot" },
  { tenantId: "esconsulting", mode: "registered-suites", installationId: MERGE_RISK_INSTALLATION, repositoryId: MERGE_RISK_REPOSITORY.id, repository: MERGE_RISK_REPOSITORY.fullName, workflow: ".github/workflows/bugspray.yml", ref: "refs/heads/main" }];
const env = {
  CONTROL_DB: createSqliteD1(database),
  BUGSPRAY_BROKER_PUBLIC_JWK: JSON.stringify({ ...await exportJWK(publicKey), alg: "ES256", use: "sig" }),
  BUGSPRAY_BROKER_SIGNING_JWK: JSON.stringify({ ...await exportJWK(privateKey), alg: "ES256", use: "sig" }),
  BUGSPRAY_BROKER_PUBLIC_URL: "https://integrations.bugspray.io", BUGSPRAY_MCP_PUBLIC_URL: "https://mcp.bugspray.io", BUGSPRAY_PORTAL_PUBLIC_URL: "https://bugspray.io",
  BUGSPRAY_GITHUB_APP_ID: config.appId, BUGSPRAY_GITHUB_APP_SLUG: "bugspray", BUGSPRAY_GITHUB_APP_PRIVATE_KEY: config.privateKey, GITHUB_API_URL: MERGE_RISK_API,
  BUGSPRAY_LINEAR_CLIENT_ID: "linear-client", BUGSPRAY_LINEAR_CLIENT_SECRET: "linear-secret", BUGSPRAY_SLACK_CLIENT_ID: "slack-client", BUGSPRAY_SLACK_CLIENT_SECRET: "slack-secret",
  BUGSPRAY_AUTOMATIC_PR_TENANTS: JSON.stringify(allowList)
};
const target = { installationId: MERGE_RISK_INSTALLATION, repositoryId: MERGE_RISK_REPOSITORY.id, repository: MERGE_RISK_REPOSITORY.fullName };
async function mergeRisk(operation: unknown, tenant: keyof typeof tokens = "esconsulting", extra: Record<string, unknown> = {}, bindings: Record<string, unknown> = env) {
  const response = await broker.fetch!(new Request("https://integrations.bugspray.io/internal/github/merge-risk", { method: "POST", body: JSON.stringify({ ...target, ...extra, operation }),
    headers: { Authorization: `Bearer ${tokens[tenant]}`, "Content-Type": "application/json", "X-Bugspray-Tenant": tenant } }), bindings as never, {} as never);
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

const records = { id: RECORDS_REPOSITORY_ID, fullName: "SynclyUS/snc-spa" };
const github = fakeMergeRiskGitHub([MERGE_RISK_REPOSITORY.fullName, records.fullName]), restore = github.install();
try {
  // Who may use the route, and for which repository.
  const read = { kind: "pr", pr: 42 };
  assert.deepEqual(await mergeRisk(read, "other", { installationId: 888 }), { status: 400, body: { error: "merge_risk_not_enabled" } }, "a tenant outside the allow-list is refused");
  const { BUGSPRAY_AUTOMATIC_PR_TENANTS: _, ...noManifest } = env;
  assert.equal((await mergeRisk(read, "esconsulting", {}, noManifest)).body.error, "merge_risk_not_enabled", "without a manifest only the Syncly pilot is listed");
  assert.equal((await mergeRisk(read, "esconsulting", { repositoryId: 1 })).status, 403, "only the allow-listed repository id");
  assert.equal((await mergeRisk(read, "esconsulting", { repository: "esconsulting-io/other" })).status, 403, "only the allow-listed repository name");
  assert.deepEqual(await mergeRisk(read, "esconsulting", { installationId: 555 }), { status: 403, body: { error: "merge_risk_repository_not_approved" } }, "the tenant's other installation is not the approved one");
  assert.equal((await mergeRisk(read, "esconsulting", { installationId: 888 })).status, 403, "another tenant's installation is refused");
  assert.equal((await mergeRisk(read, "esconsulting", { repositoryId: records.id, repository: records.fullName })).status, 403, "a registered-suites tenant cannot reach the Records repository");
  assert.equal((await mergeRisk(read, "syncly", { installationId: 777 })).status, 403, "the records-pilot tenant reaches only the Records repository");
  assert.equal((await mergeRisk(read, "syncly", { installationId: 777, repositoryId: 1, repository: records.fullName })).status, 403, "a Records name with another id is refused");
  assert.equal(github.state.calls.length, 0, "nothing reached GitHub for a refused request");
  assert.equal((await mergeRisk(read, "syncly", { installationId: 777, repositoryId: records.id, repository: records.fullName })).status, 200, "the records-pilot tenant reads the Records repository");
  const pr = await mergeRisk(read);
  assert.equal(pr.status, 200); assert.equal((pr.body.head as { sha: string }).sha, candidate);

  // The strict schema refuses anything but structured, bounded data -- before GitHub is reached.
  github.state.calls.length = 0;
  const result = mergeRiskResultForCheck(computeMergeRisk({ files: [{ path: "apps/web/src/export.tsx", status: "modified", additions: 4, deletions: 1 }], suites: { state: "passed" } }));
  const ticket = { status: "valid", key: "ES-123", url: "https://linear.app/esconsulting/issue/ES-123/add-export", stateName: "In Progress", source: "title" } as const;
  const completed = { kind: "merge-risk-check", pr: 42, candidate, state: "completed", mode: "shadow", threshold: 30, suites: "passed", result,
    eligibility: mergeRiskEligibility({ score: result.score, threshold: 30, suites: { state: "passed" }, ticket, override: false }), ticket, files: { scored: 1, truncated: false } };
  for (const [label, operation] of [
    ["an unexpected markdown field", { ...completed, text: "<img src=x onerror=alert(1)>" }],
    ["an unexpected ticket field", { ...completed, ticket: { ...ticket, issueTitle: "Private roadmap item" } }],
    ["a conclusion", { kind: "merge-risk-check", pr: 42, candidate, state: "pending", conclusion: "failure" }],
    ["an unknown kind", { kind: "dispatch-registered", pr: 42 }],
    ["a page past GitHub's cap", { kind: "pr-files", pr: 42, page: 31 }],
    ["a coverage read naming its own artifact", { kind: "coverage", pr: 42, candidate, artifact: "secrets" }],
    ["a coverage read naming a run", { kind: "coverage", pr: 42, candidate, runId: 1 }],
    ["a coverage read without a full head", { kind: "coverage", pr: 42, candidate: "abc" }],
    ["test sources with free text", { ...completed, tests: { routeImpact: { status: "used", reached: 1, sourceFiles: 1, note: "**owned**" }, coverage: { status: "missing" } } }],
    ["test sources reaching more files than exist", { ...completed, tests: { routeImpact: { status: "used", reached: 2, sourceFiles: 1 }, coverage: { status: "missing" } } }],
    ["test sources covering more lines than changed", { ...completed, tests: { routeImpact: { status: "missing" }, coverage: { status: "used", files: 1, changedLines: 1, coveredChangedLines: 2, patchless: 0 } } }],
    ["an unknown coverage status", { ...completed, tests: { routeImpact: { status: "missing" }, coverage: { status: "great" } } }]
  ] as const) {
    assert.deepEqual(await mergeRisk(operation), { status: 400, body: { error: "merge_risk_operation_invalid" } }, `${label} is refused by the strict schema`);
  }
  assert.equal(github.state.calls.length, 0);

  // A stale candidate is refused: the broker re-reads the PR before publishing.
  github.state.pr.head.sha = "f".repeat(40);
  assert.deepEqual(await mergeRisk({ kind: "merge-risk-check", pr: 42, candidate, state: "pending" }), { status: 500, body: { error: "merge_risk_pr_not_current" } });
  assert.deepEqual(await mergeRisk(completed), { status: 500, body: { error: "merge_risk_pr_not_current" } });
  assert.equal(github.writes().length, 0, "nothing was published for a stale head");
  github.state.pr.head.sha = candidate;

  // The coverage read returns counts only, with an actions-read token for the approved repository.
  github.state.files = [{ filename: "apps/web/src/export.tsx", status: "modified", additions: 1, deletions: 0, patch: "@@ -1 +1,2 @@\n a\n+b" }];
  github.state.pr.changed_files = 1;
  github.state.runs.push({ id: 10, head_sha: candidate, status: "completed", conclusion: "success" });
  github.state.artifacts.push({ id: 60, runId: 10, name: "bugspray-coverage", file: "lcov.info", text: "SF:/ci/apps/web/src/export.tsx\nDA:2,3\nend_of_record\n" });
  github.state.tokens.length = 0;
  assert.deepEqual(await mergeRisk({ kind: "coverage", pr: 42, candidate }), { status: 200, body: { status: "found", runId: 10, patchless: 0,
    files: [{ path: "apps/web/src/export.tsx", changedLines: 1, coveredChangedLines: 1 }] } });
  assert.deepEqual(github.state.tokens.map(t => t.permissions), [{ actions: "read", pull_requests: "read" }]);

  // The current head publishes one neutral check, rendered by the broker.
  assert.deepEqual((await mergeRisk({ kind: "merge-risk-check", pr: 42, candidate, state: "pending" })).body, { accepted: true });
  const tests = { routeImpact: { status: "used", reached: 1, sourceFiles: 1 }, coverage: { status: "used", files: 1, changedLines: 1, coveredChangedLines: 1, patchless: 0 } };
  assert.deepEqual((await mergeRisk({ ...completed, tests })).body, { accepted: true });
  assert.deepEqual(github.state.checks.map(c => `${c.name}|${c.status}|${c.conclusion}`), ["Bugspray / merge risk|completed|neutral"]);
  assert.match(github.state.checks[0].output!.summary, /Planned in ES-123/);
  assert.match(github.state.checks[0].output!.summary, /\*\*Test confidence from:\*\* route impact: 1 of 1 source files reached; coverage: 100% of changed lines/);
  assert.deepEqual([...new Set(database.prepare("SELECT action FROM broker_audit_events WHERE tenant_id='esconsulting'").all().map(r => String(r.action)))].sort(),
    ["PUBLISH_MERGE_RISK_CHECK", "READ_MERGE_RISK"]);
  assert.ok(database.prepare("SELECT target FROM broker_audit_events WHERE action='PUBLISH_MERGE_RISK_CHECK'").all().every(r => r.target === `${MERGE_RISK_REPOSITORY.fullName}#42`));
} finally { restore(); database.close(); }
console.log("Merge risk broker self-check passed: allow-listed tenant, repository and installation only; strict structured operations; stale heads refused; neutral check published and audited");
