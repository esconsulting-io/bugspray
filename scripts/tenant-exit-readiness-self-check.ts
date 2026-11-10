import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  DIRECT_PROVIDER_SECRETS,
  LEGACY_DRAIN_WINDOW_SECONDS,
  assertReadOnlySelect,
  decideDirectIntegrations,
  decideLegacyRunnerCallbacks,
  decidePasswordAuth,
  evaluateExitReadiness,
  formatExitReadiness,
  integrationConnectionsSql,
  integrationProvenanceSql,
  parseArguments,
  parseD1Results,
  parseSecretNames,
  passwordAuthSql,
  renderTenantConfig,
  runnerExposureSql,
  wranglerEvidenceSource,
  type EvidenceSource,
  type Exec
} from "./tenant-exit-readiness.js";

const root = path.resolve(import.meta.dirname, "..");
const now = "2026-11-10T12:00:00.000Z";
const later = (minutes: number) => new Date(Date.parse(now) + minutes * 60_000).toISOString();
const earlier = (minutes: number) => later(-minutes);

// The drain window mirrors constants the Worker owns; fail here if they move without this tool.
assert.ok(readFileSync(path.join(root, "apps/server/src/worker-app.ts"), "utf8").includes("const DISCOVERY_HARD_TTL_MS = 2 * 60 * 60 * 1000;"));
assert.ok(readFileSync(path.join(root, "scripts/tenant.ts"), "utf8").includes('triggers: { crons: ["*/5 * * * *"] }'));
assert.equal(LEGACY_DRAIN_WINDOW_SECONDS, 2 * 60 * 60 + 5 * 60);

// Only a single SELECT may reach wrangler; `;` would let wrangler run a second statement.
for (const sql of [
  "UPDATE settings SET slack_access_token = NULL", "SELECT 1; DELETE FROM runner_jobs", "SELECT 1;",
  "WITH x AS (SELECT 1) SELECT * FROM x", "  select 1 union all select 1; drop table settings", "SELECT 1 FROM pragma_table_info('x') WHERE 1 AND PRAGMA",
  "SELECT * FROM settings WHERE id = 1 AND (DELETE)", "EXPLAIN SELECT 1"
]) {
  assert.throws(() => assertReadOnlySelect(sql), /single read-only SELECT/, sql);
}
assert.doesNotThrow(() => assertReadOnlySelect("SELECT 'a;b' AS literal, created_at, updated_at FROM settings"));
assert.throws(() => runnerExposureSql("2026-11-10 12:00:00"), /UTC ISO/);
assert.throws(() => runnerExposureSql("2026-11-10T12:00:00.000Z' OR '1"), /UTC ISO/);

// Every query runs against the real migrated schema, so table and column names are proven offline.
const database = new DatabaseSync(":memory:", { enableForeignKeyConstraints: false });
for (const file of readdirSync(path.join(root, "migrations")).filter((name) => name.endsWith(".sql")).sort()) {
  database.exec(readFileSync(path.join(root, "migrations", file), "utf8"));
}
const insert = (sql: string, ...values: (string | number | null)[]) => database.prepare(sql).run(...values);
const reset = () => {
  for (const table of ["runner_jobs", "discovery_sessions", "audit_events", "mcp_oauth_access_tokens", "mcp_oauth_refresh_tokens"]) {
    database.exec(`DELETE FROM ${table}`);
  }
  database.exec("UPDATE settings SET github_installation_id = NULL, slack_access_token = NULL, linear_oauth_tokens = NULL WHERE id = 1");
};
const job = (id: string, status: string, createdAt: string, tokenExpiresAt: string) => insert(
  "INSERT INTO runner_jobs (id, kind, auth_profile_id, status, token_hash, token_expires_at, created_at) VALUES (?, 'validate_auth', 'profile', ?, 'hash', ?, ?)",
  id, status, tokenExpiresAt, createdAt
);
const discovery = (id: string, status: string, createdAt: string, tokenExpiresAt: string) => insert(
  `INSERT INTO discovery_sessions (id, auth_profile_id, status, token_hash, token_expires_at, created_at, last_active_at, idle_expires_at, hard_expires_at)
   VALUES (?, 'profile', ?, 'hash', ?, ?, ?, ?, ?)`,
  id, status, tokenExpiresAt, createdAt, createdAt, later(15), later(120)
);
const audit = (actor: string, action: string, createdAt: string, status = 200) => insert(
  "INSERT INTO audit_events (id, actor, action, target, status, created_at) VALUES (?, ?, ?, '/api/integrations', ?, ?)",
  `${action}-${createdAt}-${actor}`, actor, action, status, createdAt
);
assert.equal(database.prepare("SELECT COUNT(*) AS count FROM settings WHERE id = 1").get()?.count, 1);

let secrets: string[] = [];
const sqliteSource: EvidenceSource = {
  select: (sql) => database.prepare(assertReadOnlySelect(sql)).all() as Record<string, unknown>[],
  secretNames: () => secrets
};
const legacy = (cutover?: string) => decideLegacyRunnerCallbacks(sqliteSource.select(runnerExposureSql(now)), secrets, now, cutover);
const verdicts = (findings: { verdict: string }[]) => findings.map((finding) => finding.verdict);

// legacyRunnerCallbacks
reset();
job("runner_old", "finished", earlier(600), earlier(580));
discovery("discovery_old", "finished", earlier(600), earlier(500));
assert.deepEqual(verdicts(legacy().findings), ["PASS"]);
job("runner_finished_live_token", "finished", earlier(10), later(5));
assert.deepEqual(verdicts(legacy().findings), ["UNKNOWN"], "a finished job's unexpired token still authenticates callbacks");
reset();
job("runner_queued_expired", "queued", earlier(60), earlier(30));
assert.match(legacy().findings[0].evidence, /runner_jobs runner_queued_expired/);
assert.deepEqual(verdicts(legacy(earlier(30)).findings), ["FAIL"], "pre-cutover unfinished work may still use the legacy message");
reset();
discovery("discovery_running", "running", earlier(10), later(10));
assert.deepEqual(verdicts(legacy(earlier(60)).findings), ["UNKNOWN"], "the drain window has not elapsed since the cutover");
assert.deepEqual(verdicts(legacy(earlier(600)).findings), ["PASS"]);
assert.match(legacy(earlier(600)).notProven[0], /--legacy-cutover value/);
secrets = ["BUGSPRAY_ACCEPT_LEGACY_RUNNER_CALLBACKS"];
reset();
assert.deepEqual(verdicts(legacy().findings), ["FAIL", "PASS"]);
secrets = [];

// directIntegrations
const tenant = { id: "fixture", integrationBrokerMode: "broker", humanAccessMode: "cloudflare-access", brokerWebhook: { tenantId: "fixture", installationId: 42 } };
const direct = (facts = tenant) => decideDirectIntegrations(
  facts, secrets, sqliteSource.select(integrationConnectionsSql())[0], sqliteSource.select(integrationProvenanceSql())
);
reset();
secrets = ["BUGSPRAY_BROKER_TOKEN", "BUGSPRAY_GITHUB_WEBHOOK_SECRET", "BUGSPRAY_DATA_KEY"];
assert.deepEqual(verdicts(direct().findings), ["PASS", "PASS", "PASS", "PASS", "PASS"]);
assert.deepEqual(verdicts(direct({ ...tenant, integrationBrokerMode: "direct" }).findings).slice(0, 1), ["FAIL"]);
for (const name of DIRECT_PROVIDER_SECRETS) {
  const result = decideDirectIntegrations(tenant, [...secrets, name], undefined, []);
  assert.equal(result.findings[0].verdict, "FAIL", name);
  assert.match(result.findings[0].evidence, new RegExp(name));
}
assert.equal(decideDirectIntegrations(tenant, [], undefined, []).findings[1].verdict, "FAIL", "the broker token is required");
assert.equal(decideDirectIntegrations(tenant, secrets, undefined, []).findings.at(-1)?.verdict, "UNKNOWN");
database.exec("UPDATE settings SET github_installation_id = 42, slack_access_token = 'ciphertext', linear_oauth_tokens = 'ciphertext' WHERE id = 1");
audit("slack:T123", "CONNECT_SLACK", earlier(300));
audit("owner@example.com", "CONNECT_SLACK", earlier(200));
audit("linear:app-user", "CONNECT_LINEAR", earlier(100));
audit("integration-broker", "CONNECT_LINEAR", earlier(50), 500);
let findings = direct().findings;
assert.deepEqual(verdicts(findings).slice(2), ["PASS", "PASS", "FAIL"]);
assert.match(findings[2].evidence, /installation 42 .*broker manifest routes/);
assert.match(findings[3].evidence, /Slack was last connected through the broker/);
assert.match(findings[4].evidence, /Linear was last connected through the direct OAuth callback/);
assert.ok(sqliteSource.select(integrationProvenanceSql()).every((row) => !("actor" in row)), "actors are classified inside D1, never returned");
audit("owner@example.com", "DISCONNECT_SLACK", earlier(10));
findings = direct({ ...tenant, brokerWebhook: { tenantId: "other", installationId: 42 } }).findings;
assert.deepEqual(verdicts(findings).slice(2), ["UNKNOWN", "UNKNOWN", "FAIL"], "connections without a later connect audit have unknown provenance");
audit("github:synclyus", "CONNECT_GITHUB", earlier(5));
assert.equal(direct().findings[2].verdict, "FAIL", "a direct GitHub connect overrides webhook routing evidence");
secrets = [];

// passwordAuth
const password = (facts = tenant) => evaluateExitReadiness(
  { id: "fixture", migrationExceptions: { passwordAuth: true, directIntegrations: false }, acceptLegacyRunnerCallbacks: false,
    humanAccess: { mode: facts.humanAccessMode }, integrationBroker: { mode: "broker" } },
  sqliteSource,
  { now }
);
reset();
insert("INSERT INTO tenant_memberships (email, role, created_at, updated_at) VALUES ('owner@example.com', 'owner', ?, ?)", now, now);
let [report] = password();
assert.equal(report.exception, "passwordAuth");
assert.equal(report.verdict, "PASS");
secrets = ["BUGSPRAY_ADMIN_PASSWORD"];
assert.equal(password().at(0)?.verdict, "FAIL");
secrets = [];
assert.equal(password({ ...tenant, humanAccessMode: "password" }).at(0)?.verdict, "FAIL");
insert("INSERT INTO mcp_oauth_clients (client_id, client_name, redirect_uris, grant_types, response_types, created_at, last_used_at) VALUES ('client', 'Fixture', '[]', '[]', '[]', ?, ?)", now, now);
const token = (table: string, hash: string, actor: string, expiresAt: string, revokedAt: string | null = null) => table === "mcp_oauth_access_tokens"
  ? insert(`INSERT INTO ${table} (token_hash, grant_hash, client_id, actor_id, actor_name, resource, scope, expires_at, revoked_at, created_at)
    VALUES (?, ?, 'client', ?, 'Admin', 'r', 's', ?, ?, ?)`, hash, `grant-${hash}`, actor, expiresAt, revokedAt, now)
  : insert(`INSERT INTO ${table} (token_hash, access_token_hash, client_id, actor_id, actor_name, resource, scope, expires_at, created_at)
    VALUES (?, 'access', 'client', ?, 'Admin', 'r', 's', ?, ?)`, hash, actor, expiresAt, now);
token("mcp_oauth_access_tokens", "expired", "password-admin:abc", earlier(1));
token("mcp_oauth_access_tokens", "revoked", "password-admin:abc", later(60), earlier(1));
token("mcp_oauth_access_tokens", "member", "user:owner", later(60));
assert.equal(password().at(0)?.verdict, "PASS");
token("mcp_oauth_refresh_tokens", "refresh", "password-admin:abc", later(600));
[report] = password();
assert.equal(report.verdict, "FAIL");
assert.match(report.findings.at(-1)?.evidence || "", /1 unexpired MCP OAuth tokens/);
// Migrations forbid deleting the last owner, so the zero-owner decision is checked directly.
assert.equal(decidePasswordAuth(tenant, [], { owners: 0, password_access_tokens: 0, password_refresh_tokens: 0 }).findings[2].verdict, "FAIL");
assert.equal(decidePasswordAuth(tenant, [], undefined).findings[2].verdict, "UNKNOWN");

// Only active exceptions are evaluated, using the release policy's definition of active.
reset();
const syncly = {
  id: "fixture", migrationExceptions: { passwordAuth: false, directIntegrations: true }, acceptLegacyRunnerCallbacks: true,
  humanAccess: { mode: "cloudflare-access" }, integrationBroker: { mode: "broker" }
};
secrets = ["BUGSPRAY_BROKER_TOKEN"];
const reports = evaluateExitReadiness(syncly, sqliteSource, { now });
assert.deepEqual(reports.map((item) => [item.exception, item.verdict]), [["directIntegrations", "PASS"], ["legacyRunnerCallbacks", "PASS"]]);
assert.match(formatExitReadiness("fixture", now, reports), /Overall: PASS\..*not a release approval/);
assert.deepEqual(evaluateExitReadiness({ ...syncly, migrationExceptions: { passwordAuth: false, directIntegrations: false }, acceptLegacyRunnerCallbacks: false }, sqliteSource, { now }), []);
assert.match(formatExitReadiness("fixture", now, []), /No migration exception is active/);
const broken = evaluateExitReadiness(syncly, { ...sqliteSource, select: () => { throw new Error("D1 read failed."); } }, { now });
assert.deepEqual(broken.map((item) => item.verdict), ["UNKNOWN", "UNKNOWN"]);
assert.match(formatExitReadiness("fixture", now, broken), /Overall: NOT READY \(directIntegrations UNKNOWN, legacyRunnerCallbacks UNKNOWN\)/);
assert.throws(() => evaluateExitReadiness(syncly, sqliteSource, { now, legacyCutover: "yesterday" }), /UTC ISO/);
secrets = [];

// The remote runner only issues remote SELECTs and the names-only secret listing.
const calls: string[][] = [];
const fake: Exec = (command, args) => {
  calls.push([command, ...args]);
  if (args.includes("secret")) return { status: 0, stdout: JSON.stringify([{ name: "BUGSPRAY_BROKER_TOKEN", type: "secret_text" }]), stderr: "" };
  if (args.includes("d1")) return { status: 0, stdout: JSON.stringify([{ results: [], success: true, meta: {} }]), stderr: "" };
  return { status: 0, stdout: `${path.join(root, ".wrangler", "tenants", "fixture.json")}\n`, stderr: "" };
};
const config = renderTenantConfig("fixture", fake);
const remote = wranglerEvidenceSource(config, fake);
evaluateExitReadiness(syncly, remote, { now });
assert.throws(() => remote.select("DELETE FROM runner_jobs"), /single read-only SELECT/);
assert.deepEqual(calls[0], ["pnpm", "exec", "tsx", "scripts/tenant.ts", "config", "fixture"]);
for (const call of calls.slice(1)) {
  if (call.includes("secret")) {
    assert.deepEqual(call, ["pnpm", "exec", "wrangler", "secret", "list", "--format", "json", "--config", config]);
  } else {
    assert.deepEqual(call.slice(0, 8), ["pnpm", "exec", "wrangler", "d1", "execute", "DB", "--remote", "--json"]);
    assert.equal(call[8], "--command");
    assert.doesNotThrow(() => assertReadOnlySelect(call[9]));
    assert.deepEqual(call.slice(10), ["--config", config]);
  }
}
assert.equal(calls.filter((call) => call.includes("secret")).length, 1, "secret names are listed once per run");
assert.equal(calls.length, 1 + 1 + 3);
assert.throws(() => renderTenantConfig("fixture", () => ({ status: 0, stdout: "/elsewhere.json\n", stderr: "" })), /did not produce/);
assert.throws(() => wranglerEvidenceSource(config, () => ({ status: 1, stdout: "", stderr: "Authentication error" })).secretNames(), /secret-name listing failed: Authentication error/);

// Output parsers accept only the documented wrangler JSON shapes.
assert.deepEqual(parseD1Results(JSON.stringify([{ results: [{ x: 1 }], success: true, meta: {} }])), [{ x: 1 }]);
for (const stdout of ["not json", "[]", JSON.stringify([{ results: [], success: false }]), JSON.stringify([{ results: [1], success: true }]),
  JSON.stringify([{ results: [], success: true }, { results: [], success: true }])]) {
  assert.throws(() => parseD1Results(stdout), /D1/);
}
assert.deepEqual(parseSecretNames(JSON.stringify([{ name: "A", type: "secret_text" }, { type: "x" }])), ["A"]);
assert.throws(() => parseSecretNames("{}"), /secret-list shape/);

assert.deepEqual(parseArguments(["--", "syncly"]), { id: "syncly", legacyCutover: undefined });
assert.deepEqual(parseArguments(["syncly", "--legacy-cutover", now]), { id: "syncly", legacyCutover: now });
assert.throws(() => parseArguments(["syncly", "--remote"]), /Unrecognized argument/);
assert.throws(() => parseArguments(["../syncly"]), /Usage/);

database.close();
console.log("Tenant exit-readiness self-check passed.");
