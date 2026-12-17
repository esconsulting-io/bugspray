import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { once } from "node:events";
import { createWorkerApp } from "../apps/server/src/worker-app.js";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { exportJWK, generateKeyPair } from "jose";
import broker, { automaticPrTenants } from "./integration-broker.js";
import { hashToken } from "../apps/server/src/cloudflare-storage.js";
import { createSqliteD1 } from "../apps/server/src/sqlite-d1-self-check.js";
import { installFakeFetch, FIXTURE_INSTALLATION, FIXTURE_REPOSITORY, fakeGitHub, registeredSuitesFixture, FIXTURE_API } from "../apps/server/src/registered-suites-fixture.js";
import { createRegisteredSuitesProvider, directRegisteredSuiteActions, registeredSuiteTarget } from "../apps/server/src/registered-suites.js";
import { suiteCiRequestId } from "../apps/server/src/suite-ci.js";
import { planningDigest } from "../apps/server/src/suite-planning.js";
import type { SuiteCiRequest } from "../apps/shared/suite-ci.js";

// The allow-list: absent keeps the original Syncly-only pilot, malformed allows nobody.
assert.deepEqual(automaticPrTenants({}), [{ tenantId: "syncly", mode: "records-pilot" }]);
assert.deepEqual(automaticPrTenants({ BUGSPRAY_AUTOMATIC_PR_TENANTS: "not json" }), []);
assert.deepEqual(automaticPrTenants({ BUGSPRAY_AUTOMATIC_PR_TENANTS: JSON.stringify([{ tenantId: "esconsulting", mode: "registered-suites", installationId: 1, repositoryId: 2, repository: "a/b", workflow: "../x.yml" }]) }), [],
  "An entry naming a non-workflow path fails closed");

const root = path.resolve(import.meta.dirname, "..");
const database = new DatabaseSync(":memory:");
database.exec("PRAGMA foreign_keys = ON");
for (const name of ["0001_initial.sql", "0002_linear_oauth.sql", "0003_universal_mcp.sql"]) database.exec(await readFile(path.join(root, "broker-migrations", name), "utf8"));
const now = new Date().toISOString(), tokens = { esconsulting: "esconsulting-broker-token-at-least-32-characters", syncly: "syncly-broker-token-that-is-at-least-32-characters", other: "other-broker-token-that-is-at-least-32-characters" };
for (const [id, token] of Object.entries(tokens)) database.prepare("INSERT INTO broker_tenants (id, public_origin, token_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run(id, `https://${id}.bugspray.io`, await hashToken(token), now, now);
database.prepare("INSERT INTO broker_github_installations (installation_id, tenant_id, account, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run(FIXTURE_INSTALLATION, "esconsulting", "esconsulting-io", now, now);
database.prepare("INSERT INTO broker_github_installations (installation_id, tenant_id, account, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run(555, "other", "other-org", now, now);

const f = await registeredSuitesFixture();
const { publicKey, privateKey } = await generateKeyPair("ES256", { extractable: true });
const allowList = [{ tenantId: "syncly", mode: "records-pilot" },
  { tenantId: "esconsulting", mode: "registered-suites", installationId: FIXTURE_INSTALLATION, repositoryId: FIXTURE_REPOSITORY.id, repository: FIXTURE_REPOSITORY.fullName, workflow: f.policy.runner.workflow, ref: f.policy.runner.ref }];
const baseEnv = {
  CONTROL_DB: createSqliteD1(database),
  BUGSPRAY_BROKER_PUBLIC_JWK: JSON.stringify({ ...await exportJWK(publicKey), alg: "ES256", use: "sig" }),
  BUGSPRAY_BROKER_SIGNING_JWK: JSON.stringify({ ...await exportJWK(privateKey), alg: "ES256", use: "sig" }),
  BUGSPRAY_BROKER_PUBLIC_URL: "https://integrations.bugspray.io", BUGSPRAY_MCP_PUBLIC_URL: "https://mcp.bugspray.io", BUGSPRAY_PORTAL_PUBLIC_URL: "https://bugspray.io",
  BUGSPRAY_GITHUB_APP_ID: f.config.appId, BUGSPRAY_GITHUB_APP_SLUG: "bugspray", BUGSPRAY_GITHUB_APP_PRIVATE_KEY: f.config.privateKey, GITHUB_API_URL: FIXTURE_API,
  BUGSPRAY_LINEAR_CLIENT_ID: "linear-client", BUGSPRAY_LINEAR_CLIENT_SECRET: "linear-secret", BUGSPRAY_SLACK_CLIENT_ID: "slack-client", BUGSPRAY_SLACK_CLIENT_SECRET: "slack-secret"
};
const env = { ...baseEnv, BUGSPRAY_AUTOMATIC_PR_TENANTS: JSON.stringify(allowList) };
async function call(pathname: string, tenant: keyof typeof tokens, body: Record<string, unknown>, bindings: Record<string, unknown> = env) {
  const response = await broker.fetch!(new Request(`https://integrations.bugspray.io${pathname}`, { method: "POST", body: JSON.stringify(body),
    headers: { Authorization: `Bearer ${tokens[tenant]}`, "Content-Type": "application/json", "X-Bugspray-Tenant": tenant } }), bindings as never, {} as never);
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}
const target = { installationId: FIXTURE_INSTALLATION, repositoryId: FIXTURE_REPOSITORY.id, repository: FIXTURE_REPOSITORY.fullName };
const suite = (operation: unknown, tenant: keyof typeof tokens = "esconsulting", extra: Record<string, unknown> = {}, bindings?: Record<string, unknown>) =>
  call("/internal/github/suite-actions", tenant, { ...target, ...extra, operation }, bindings);

const github = fakeGitHub(f), restore = github.install();
try {
  // Who may use which route.
  const records = { ...target, operation: { kind: "main" } };
  assert.equal((await call("/internal/github/records-actions", "esconsulting", records, baseEnv)).body.error, "Records pilot is not enabled for this tenant.", "Without a manifest only Syncly reaches the pilot");
  assert.equal((await call("/internal/github/records-actions", "esconsulting", records)).body.error, "Records pilot is not enabled for this tenant.", "A registered-suites tenant never reaches the pilot route");
  assert.notEqual((await call("/internal/github/records-actions", "syncly", records, baseEnv)).body.error, "Records pilot is not enabled for this tenant.", "Syncly keeps the pilot route with no manifest change");
  assert.equal((await suite({ kind: "main" }, "esconsulting", {}, baseEnv)).body.error, "Registered suites are not enabled for this tenant.", "Absent manifest enables no registered suites");
  assert.equal((await suite({ kind: "main" }, "syncly")).body.error, "Registered suites are not enabled for this tenant.");
  assert.equal((await suite({ kind: "main" }, "other")).status, 400, "An unlisted tenant is refused");
  assert.equal((await suite({ kind: "main" }, "esconsulting", { repositoryId: 1 })).status, 403, "Only the allow-listed repository");
  assert.equal((await suite({ kind: "main" }, "esconsulting", { repository: "esconsulting-io/other" })).status, 403);
  assert.equal((await suite({ kind: "main" }, "esconsulting", { installationId: 555 })).status, 403, "Only the tenant's own installation");
  assert.equal(github.state.calls.length, 0, "Nothing reached GitHub for a refused request");
  // A tenant gating a second repository lists it separately; each entry admits only its own repository.
  const second = { id: 1236490571, fullName: "esconsulting-io/bugspray" };
  const multi = { ...baseEnv, BUGSPRAY_AUTOMATIC_PR_TENANTS: JSON.stringify([...allowList, { ...allowList[1], repositoryId: second.id, repository: second.fullName }]) };
  assert.equal((await suite({ kind: "main" }, "esconsulting", { repositoryId: second.id, repository: second.fullName })).status, 403, "Unlisted until its own entry exists");
  assert.notEqual((await suite({ kind: "main" }, "esconsulting", { repositoryId: second.id, repository: second.fullName }, multi)).status, 403, "The second repository's entry admits it");
  assert.equal((await suite({ kind: "main" }, "esconsulting", { repositoryId: second.id, repository: FIXTURE_REPOSITORY.fullName }, multi)).status, 403, "An entry binds id and name together");
  github.state.calls.length = 0;
  assert.deepEqual((await suite({ kind: "main" })).body, { object: { sha: f.runnerCommit, type: "commit" } }, "The allow-listed ref is read");
  assert.ok((await suite({ kind: "dispatch", request: {}, approvalRunId: 1 })).status >= 400, "Pilot dispatch kinds do not exist on this route");
  assert.ok(github.state.calls.every(c => !c.includes("/dispatches")));

  // A request the tenant built for the current PR head and runner ref.
  const provider = createRegisteredSuitesProvider({ policy: f.policy, actions: directRegisteredSuiteActions(f.config, FIXTURE_INSTALLATION, registeredSuiteTarget(f.policy)) });
  const preview = (await provider.preview(42, f.candidate, f.runnerCommit))!;
  const body = { schemaVersion: 1 as const, planId: f.plan.id, identity: f.plan.identity, pullRequestNumber: 42, trustedAdapterRevision: f.runnerCommit, deliveryPolicyDigest: await planningDigest(preview.policy),
    attempt: 1, mode: "observation" as const, suiteIds: [...f.policy.observationSuiteIds], selectedSuiteIds: f.plan.selectedSuites.map(s => s.suiteId), environment: preview.environment, canSkip: false as const, canAutoMerge: false as const };
  const request: SuiteCiRequest = { ...body, requestId: await suiteCiRequestId(body) };
  const policyDigest = await planningDigest(f.policy);
  const authorization = { kind: "registered-suites", policyId: f.policy.policyId, policyDigest };

  const key = (await suite({ kind: "registered-preflight-key", request })).body.key as Record<string, unknown>;
  assert.equal(key.mergedTreeSha, github.state.tree);
  const receipt = { id: crypto.randomUUID(), recordedAt: now, githubLogin: "local-dev", githubUserId: 42,
    mergedTreeSha: key.mergedTreeSha, manifestPath: key.manifestPath, manifestDigest: key.manifestDigest };
  const publication = { kind: "publish-registered-preflight", request, policyDigest, receipt };
  // Exercise the actual signed broker callback against the tenant's isolated ledger.
  const db = new DatabaseSync(":memory:");
  for (const file of (await readdir(path.join(root, "migrations"))).filter(n => n.endsWith(".sql")).sort())
    db.exec(await readFile(path.join(root, "migrations", file), "utf8"));
  const origin = "https://esconsulting.bugspray.io";
  const app = createWorkerApp({
    DB: createSqliteD1(db), BUGSPRAY_DATA_KEY: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    BUGSPRAY_ADMIN_PASSWORD: "local-fixture-password", QA_SUITE_TOKEN: "local-service-token-at-least-32-characters",
    BUGSPRAY_TENANT_ID: "esconsulting", BUGSPRAY_TENANT_NAME: "Fixture", QA_SUITE_PUBLIC_URL: origin,
    BUGSPRAY_BROKER_PUBLIC_URL: env.BUGSPRAY_BROKER_PUBLIC_URL, BUGSPRAY_BROKER_PUBLIC_JWK: env.BUGSPRAY_BROKER_PUBLIC_JWK,
    BUGSPRAY_BROKER_TOKEN: tokens.esconsulting, INTEGRATION_BROKER: { fetch: async () => { throw new Error("Unexpected broker request"); } }
  } as never, async () => {});
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const callback = `http://127.0.0.1:${address.port}/api/integrations/broker/suite-preflight`;
  const restoreTenant = installFakeFetch(origin, async (url, method, body) => {
    assert.equal(url.pathname, "/api/integrations/broker/suite-preflight");
    return fetch(callback, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  });
  try {
    await suite({ kind: "suite-check", pr: 42, candidate: f.candidate, policyDigest, state: "pending", request });
    assert.equal((await suite(publication)).body.error, "registered_preflight_unconfirmed");
    assert.equal((await fetch(callback, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).status, 401);
    const scope = [f.scope.workspaceId, f.scope.repository, f.scope.productId];
    db.prepare(`INSERT INTO suite_ci_deliveries(workspace_id,repository,product_id,request_id,plan_id,pull_request_number,attempt,
      request_json,created_at,delivery_status,claim_token,preflight_json) VALUES (?,?,?,?,?,42,1,?,?,'satisfied_by_receipt','fixture',?)`)
      .run(...scope, request.requestId, request.planId, JSON.stringify(request), now, JSON.stringify(receipt));
    db.prepare(`INSERT INTO automatic_pr_work(workspace_id,repository,product_id,request_id,pull_request_number,candidate_commit,
      policy_digest,state,created_at,updated_at) VALUES (?,?,?,?,42,?,?,'dispatching',?,?)`)
      .run(...scope, request.requestId, f.candidate, policyDigest, now, now);
    assert.equal((await suite({ ...publication, receipt: { ...receipt, githubLogin: "someone-else" } })).body.error, "registered_preflight_unconfirmed");
    github.state.preflight.enabled = false;
    assert.equal((await suite(publication)).body.error, "registered_preflight_changed");
    github.state.preflight.enabled = true;
    assert.deepEqual((await suite(publication)).body, { accepted: true });
    assert.ok(github.state.checks[0].output?.summary.includes(receipt.id));
    assert.equal(github.state.dispatches.length, 0);
    github.state.checks.length = 0;
  } finally { restoreTenant(); server.close(); db.close(); }

  // Dispatch is re-bound to GitHub's current PR head and runner ref, and happens at most once.
  github.state.pr.head.sha = "f".repeat(40);
  assert.equal((await suite({ kind: "dispatch-registered", request, authorization })).body.error, "standing_pr_not_current_or_eligible");
  github.state.pr.head.sha = f.candidate; github.state.main = "c".repeat(40);
  assert.equal((await suite({ kind: "dispatch-registered", request, authorization })).body.error, "standing_runner_main_changed");
  github.state.main = f.runnerCommit;
  const forged = { ...request, identity: { ...request.identity, scope: { ...request.identity.scope, repository: "esconsulting-io/other" } } };
  assert.equal((await suite({ kind: "dispatch-registered", request: forged, authorization })).body.error, "registered_request_binding");
  assert.equal(github.state.dispatches.length, 0);
  assert.deepEqual((await suite({ kind: "dispatch-registered", request, authorization })).body, { accepted: true });
  assert.equal(github.state.dispatches.length, 1); assert.equal(JSON.parse(github.state.dispatches[0].request_json).requestId, request.requestId);
  assert.equal((await suite({ kind: "dispatch-registered", request, authorization })).body.error, "registered_request_already_dispatched");
  assert.equal(github.state.dispatches.length, 1);

  // Success needs GitHub's own evidence for this request; pending and failed do not.
  const check = (state: string) => ({ kind: "suite-check", pr: 42, candidate: f.candidate, policyDigest, state, request });
  assert.deepEqual((await suite(check("pending"))).body, { accepted: true });
  assert.equal((await suite(check("passed"))).body.error, "standing_full_pass_required", "An unfinished run cannot publish success");
  const run = github.complete("success", [{ suiteId: "stack-smoke", status: "passed", tests: 2 }, { suiteId: "stack-chat", status: "failed", tests: 1 }]);
  assert.equal((await suite(check("passed"))).body.error, "standing_full_pass_required", "A failed suite in the report cannot publish success");
  github.complete("success", [{ suiteId: "stack-smoke", status: "passed", tests: 2 }, { suiteId: "stack-chat", status: "passed", tests: 1 }]);
  run.actor = { ...run.actor, login: "octocat" };
  assert.equal((await suite(check("passed"))).body.error, "standing_untrusted_run", "Only a run dispatched by the App counts");
  run.actor = run.triggering_actor;
  assert.equal((await suite({ ...check("passed"), pr: 43 })).body.error, "registered_request_binding");
  assert.deepEqual((await suite(check("passed"))).body, { accepted: true });
  assert.deepEqual(github.state.checks.map(c => `${c.name}:${c.status}:${c.conclusion}`), ["Bugspray / registered suites:completed:success"]);
  assert.ok((await suite({ ...check("failed"), detail: { runUrl: "https://github.com/SynclyUS/snc-spa/actions/runs/1" } })).status >= 400, "Only this repository's run links reach the public check");
  assert.deepEqual([...new Set(database.prepare("SELECT action FROM broker_audit_events WHERE tenant_id='esconsulting'").all().map(r => String(r.action)))].sort(),
    ["DISPATCH_REGISTERED_SUITES", "PUBLISH_REGISTERED_PREFLIGHT", "PUBLISH_REGISTERED_SUITE_CHECK", "READ_REGISTERED_SUITES"]);
} finally { restore(); database.close(); }
console.log("Registered suites broker: manifest allow-list, Syncly-only default, repository/installation binding, single re-verified dispatch and evidence-bound success passed");
