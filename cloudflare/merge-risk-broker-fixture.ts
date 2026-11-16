import { DatabaseSync } from "node:sqlite";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { exportJWK, generateKeyPair } from "jose";
import broker from "./integration-broker.js";
import { hashToken } from "../apps/server/src/cloudflare-storage.js";
import { createSqliteD1 } from "../apps/server/src/sqlite-d1-self-check.js";
import { MERGE_RISK_API, MERGE_RISK_INSTALLATION, MERGE_RISK_REPOSITORY, mergeRiskAppConfig } from "../apps/server/src/merge-risk-fixture.js";

// A broker with an in-memory control database for the merge-risk route self-checks: three tenants
// (esconsulting with the approved installation and a second one, syncly, other) and the given allow-list.

export const MERGE_RISK_BROKER_TOKENS = { esconsulting: "esconsulting-broker-token-at-least-32-characters", syncly: "syncly-broker-token-that-is-at-least-32-characters", other: "other-broker-token-that-is-at-least-32-characters" };
export type MergeRiskBrokerTenant = keyof typeof MERGE_RISK_BROKER_TOKENS;
/** esconsulting's registered-suites allow-list entry for the fixture repository. */
export const MERGE_RISK_REGISTERED_ENTRY = { tenantId: "esconsulting", mode: "registered-suites", installationId: MERGE_RISK_INSTALLATION, repositoryId: MERGE_RISK_REPOSITORY.id,
  repository: MERGE_RISK_REPOSITORY.fullName, workflow: ".github/workflows/bugspray.yml", ref: "refs/heads/main" };
export const MERGE_RISK_BROKER_TARGET = { installationId: MERGE_RISK_INSTALLATION, repositoryId: MERGE_RISK_REPOSITORY.id, repository: MERGE_RISK_REPOSITORY.fullName };

export async function mergeRiskBroker(allowList: unknown[]) {
  const root = path.resolve(import.meta.dirname, "..");
  const database = new DatabaseSync(":memory:");
  database.exec("PRAGMA foreign_keys = ON");
  for (const name of ["0001_initial.sql", "0002_linear_oauth.sql", "0003_universal_mcp.sql"]) database.exec(await readFile(path.join(root, "broker-migrations", name), "utf8"));
  const now = new Date().toISOString();
  for (const [id, token] of Object.entries(MERGE_RISK_BROKER_TOKENS)) {
    database.prepare("INSERT INTO broker_tenants (id, public_origin, token_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run(id, `https://${id}.bugspray.io`, await hashToken(token), now, now);
  }
  const installations: [number, string][] = [[MERGE_RISK_INSTALLATION, "esconsulting"], [555, "esconsulting"], [777, "syncly"], [888, "other"]];
  for (const [installation, tenant] of installations) {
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
    BUGSPRAY_AUTOMATIC_PR_TENANTS: JSON.stringify(allowList)
  };
  /** POSTs one operation to /internal/github/<route> as `tenant`. */
  async function call(route: string, operation: unknown, tenant: MergeRiskBrokerTenant = "esconsulting", extra: Record<string, unknown> = {}, bindings: Record<string, unknown> = env) {
    const response = await broker.fetch!(new Request(`https://integrations.bugspray.io/internal/github/${route}`, { method: "POST", body: JSON.stringify({ ...MERGE_RISK_BROKER_TARGET, ...extra, operation }),
      headers: { Authorization: `Bearer ${MERGE_RISK_BROKER_TOKENS[tenant]}`, "Content-Type": "application/json", "X-Bugspray-Tenant": tenant } }), bindings as never, {} as never);
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  }
  return { database, env, config, call };
}
