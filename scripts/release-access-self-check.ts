import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { releaseVerificationEnvironment } from "./release-access.js";
import { mcpPublicAccessApplications, mcpPublicAccessPolicy, type AccessApplication, type AccessPolicy } from "./cloudflare-access.js";

const directory = mkdtempSync(path.join(tmpdir(), "bugspray-ci-access-check-"));
const previous = { ...process.env };
const id = "ci-fixture";
const host = "ci-fixture.example.invalid";
const name = `Bugspray ${id} CI verification`;
const claims = Object.fromEntries(mcpPublicAccessApplications(id, host).map((a, i) => [a.key, { applicationId: `public-${i}`, policyId: `policy-${i}` }]));
const manifest = { accountId: "a".repeat(32), publicUrl: `https://${host}`, humanAccess: { mode: "cloudflare-access", applicationId: "human-app", audience: "human-audience", serviceTokenId: "old-runner", releaseVerification: { serviceTokenId: "ci-token", servicePolicyId: "ci-policy" }, mcpPublicAccess: claims } };
const applications: Record<string, AccessApplication> = Object.fromEntries(mcpPublicAccessApplications(id, host).map((a, i) => [`public-${i}`, { id: `public-${i}`, name: a.name, domain: a.domain, audience: "public-audience", type: "self_hosted" }]));
applications["human-app"] = { id: "human-app", name: "Existing human application", domain: host, audience: "human-audience", type: "self_hosted" };
const policies: Record<string, AccessPolicy> = Object.fromEntries(mcpPublicAccessApplications(id, host).map((a, i) => [`policy-${i}`, { id: `policy-${i}`, ...mcpPublicAccessPolicy(id, a.key) }]));
policies["ci-policy"] = { id: "ci-policy", name, decision: "non_identity", include: [{ service_token: { token_id: "ci-token" } }] };
const token = { id: "ci-token", name, clientId: "ci-client", enabled: true, expiresAt: "2999-01-01T00:00:00Z" };
let refreshes = 0;
const api = {
  getApplication: async (key: string) => applications[key] || null,
  getPolicy: async (_app: string, key: string) => policies[key] || null,
  getServiceToken: async () => token,
  refreshServiceToken: async () => { refreshes++; throw new Error("CI must not refresh runner credentials"); }
};
const makeApi = () => api;
function save() { writeFileSync(path.join(directory, "tenants", `${id}.json`), JSON.stringify(manifest)); }
try {
  mkdirSync(path.join(directory, "tenants"));
  const verification = path.join(directory, "verification");
  mkdirSync(verification, { mode: 0o700 });
  writeFileSync(path.join(verification, `${id}.json`), JSON.stringify({ version: 1, tenantId: id, accessServiceTokenId: "ci-token", clientId: "ci-client", clientSecret: "synthetic-ci-secret" }), { mode: 0o600 });
  process.env.BUGSPRAY_OPERATIONS_DIR = directory;
  process.env.BUGSPRAY_ACCESS_VERIFICATION_DIR = verification;
  process.env.BUGSPRAY_TENANT_SECRETS_DIR = path.join(directory, "no-recovery-bundles");
  process.env.CLOUDFLARE_API_TOKEN = "synthetic-api-token";
  save();
  assert.deepEqual(await releaseVerificationEnvironment(id, makeApi), { CF_ACCESS_CLIENT_ID: "ci-client", CF_ACCESS_CLIENT_SECRET: "synthetic-ci-secret" });
  assert.equal(refreshes, 0);

  const originalPolicy = structuredClone(policies["ci-policy"]);
  policies["ci-policy"].include = [{ everyone: {} }];
  await assert.rejects(releaseVerificationEnvironment(id, makeApi), /restricted to the selected machine/);
  policies["ci-policy"] = structuredClone(originalPolicy);
  policies["ci-policy"].decision = "bypass";
  await assert.rejects(releaseVerificationEnvironment(id, makeApi), /restricted to the selected machine/);
  policies["ci-policy"] = structuredClone(originalPolicy);
  token.clientId = "wrong-client";
  await assert.rejects(releaseVerificationEnvironment(id, makeApi), /mismatched/);
  token.clientId = "ci-client";
  token.enabled = false;
  await assert.rejects(releaseVerificationEnvironment(id, makeApi), /disabled/);
  token.enabled = true;
  token.expiresAt = "2000-01-01T00:00:00Z";
  await assert.rejects(releaseVerificationEnvironment(id, makeApi), /expired/);
  token.expiresAt = "not-a-date";
  await assert.rejects(releaseVerificationEnvironment(id, makeApi), /expired/);
  token.expiresAt = "2999-01-01T00:00:00Z";
  applications["human-app"].domain = "another.example.invalid";
  await assert.rejects(releaseVerificationEnvironment(id, makeApi), /application does not match/);
  applications["human-app"].domain = host;
  manifest.humanAccess.releaseVerification.servicePolicyId = "";
  save();
  await assert.rejects(releaseVerificationEnvironment(id, makeApi), /claims are incomplete/);
  assert.equal(refreshes, 0);
  assert.equal(readFileSync(path.join(directory, "tenants", `${id}.json`), "utf8").includes('"old-runner"'), true);
  console.log("Dedicated CI Access identity, exact policy/application binding and non-mutating verification passed");
} finally {
  for (const key of ["BUGSPRAY_OPERATIONS_DIR", "BUGSPRAY_ACCESS_VERIFICATION_DIR", "BUGSPRAY_TENANT_SECRETS_DIR", "CLOUDFLARE_API_TOKEN"]) {
    if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key];
  }
  rmSync(directory, { recursive: true, force: true });
}
