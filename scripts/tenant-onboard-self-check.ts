import assert from "node:assert/strict";
import {
  buildHumanPolicy,
  buildMcpPublicAccessApplications,
  buildMcpPublicAccessPolicy,
  buildServicePolicy,
  ensureAccessApplicationForDomain,
  missingSecrets,
  nextDeployCommand,
  parseOnboardArgs,
  provisioningSecretNames,
  upsertPolicy
} from "./tenant-onboard.js";

assert.deepEqual(
  parseOnboardArgs([
    "abccorp",
    "ABC Corp",
    "abccorp.bugspray.io",
    "--owner",
    "Owner@ABCcorp.com",
    "--allow-domain",
    "abccorp.com",
    "--allow-email",
    "qa@abccorp.com",
    "--allow-email",
    "owner@abccorp.com"
  ]),
  {
    mode: "prepare",
    id: "abccorp",
    name: "ABC Corp",
    hostname: "abccorp.bugspray.io",
    tier: "production",
    ownerEmail: "owner@abccorp.com",
    allowedEmails: ["qa@abccorp.com"],
    allowedDomains: ["abccorp.com"]
  }
);
assert.equal(
  parseOnboardArgs(["canary", "Bugspray Canary", "canary.bugspray.io", "canary", "--owner", "qa@example.com"]).mode,
  "prepare"
);
assert.deepEqual(
  parseOnboardArgs(["abccorp", "--deploy", "--backup-dir", "/secure/backups", "--canary", "canary"]),
  {
    mode: "deploy",
    id: "abccorp",
    backupDir: "/secure/backups",
    canaryId: "canary",
    releaseArgs: ["abccorp", "--deploy", "--backup-dir", "/secure/backups", "--canary", "canary"]
  }
);
assert.throws(() => parseOnboardArgs(["abccorp", "--deploy"]), /--backup-dir/);
assert.throws(
  () => parseOnboardArgs(["abccorp", "--deploy", "--backup-dir", "/secure/backups", "--unknown"]),
  /Unknown/
);
assert.throws(() => parseOnboardArgs(["abccorp", "ABC Corp"]), /tenant:onboard/);
assert.throws(
  () => parseOnboardArgs(["abccorp", "ABC Corp", "abccorp.bugspray.io"]),
  /--owner/
);
assert.throws(() => parseOnboardArgs(["../abc", "ABC Corp", "abc.example.com", "--owner", "a@example.com"]), /slug/);
assert.throws(
  () => parseOnboardArgs(["abccorp", "ABC Corp", "abccorp.bugspray.io", "--owner", "invalid"]),
  /Invalid owner email/
);
assert.throws(
  () => parseOnboardArgs([
    "abccorp",
    "ABC Corp",
    "abccorp.bugspray.io",
    "--owner",
    "owner@example.com",
    "--allow-domain",
    "*.example.com"
  ]),
  /Invalid allowed email domain/
);
assert.deepEqual(
  missingSecrets(["BUGSPRAY_DATA_KEY", "QA_SUITE_TOKEN"], new Set(["QA_SUITE_TOKEN"])),
  ["BUGSPRAY_DATA_KEY"]
);
const listedSecrets = new Set(["QA_SUITE_TOKEN"]);
assert.equal(provisioningSecretNames(listedSecrets), listedSecrets);
assert.deepEqual([...provisioningSecretNames(null)], []);
assert.deepEqual(
  buildHumanPolicy({
    id: "abccorp",
    ownerEmail: "owner@abccorp.com",
    allowedEmails: ["qa@abccorp.com"],
    allowedDomains: ["abccorp.com"]
  }),
  {
    name: "Bugspray abccorp people",
    decision: "allow",
    precedence: 1,
    include: [
      { email: { email: "owner@abccorp.com" } },
      { email: { email: "qa@abccorp.com" } },
      { email_domain: { domain: "abccorp.com" } }
    ]
  }
);
assert.deepEqual(buildServicePolicy("abccorp", "token-id", "broker-token-id"), {
  name: "Bugspray abccorp services",
  decision: "non_identity",
  precedence: 2,
  include: [
    { service_token: { token_id: "token-id" } },
    { service_token: { token_id: "broker-token-id" } }
  ]
});
assert.deepEqual(buildMcpPublicAccessApplications("abccorp", "abccorp.bugspray.io"), [
  {
    key: "metadata",
    name: "Bugspray abccorp MCP metadata",
    domain: "abccorp.bugspray.io/.well-known/*"
  },
  {
    key: "registration",
    name: "Bugspray abccorp MCP registration",
    domain: "abccorp.bugspray.io/oauth/register"
  },
  {
    key: "token",
    name: "Bugspray abccorp MCP token",
    domain: "abccorp.bugspray.io/oauth/token"
  },
  {
    key: "transport",
    name: "Bugspray abccorp MCP transport",
    domain: "abccorp.bugspray.io/mcp"
  }
]);
assert.deepEqual(buildMcpPublicAccessPolicy("abccorp", "token"), {
  name: "Bugspray abccorp MCP token public",
  decision: "bypass",
  precedence: 1,
  include: [{ everyone: {} }]
});
assert.equal(
  nextDeployCommand("abccorp", "production"),
  "pnpm tenant:onboard -- abccorp --deploy --backup-dir /secure/bugspray-backups --canary canary"
);
assert.equal(
  nextDeployCommand("canary", "canary"),
  "pnpm tenant:onboard -- canary --deploy --backup-dir /secure/bugspray-backups"
);

const adoptedPolicy = {
  id: "orphaned-policy",
  name: "Bugspray abccorp people"
};
assert.equal(await upsertPolicy({
  async getPolicy() {
    return null;
  },
  async listPolicies() {
    return [adoptedPolicy];
  },
  async createPolicy() {
    throw new Error("must not create a duplicate policy");
  },
  async updatePolicy(_applicationId, policyId) {
    return { id: policyId, name: adoptedPolicy.name };
  }
}, "app-id", undefined, { name: adoptedPolicy.name }), adoptedPolicy.id);
await assert.rejects(() => upsertPolicy({
  async getPolicy() {
    return null;
  },
  async listPolicies() {
    return [adoptedPolicy, { ...adoptedPolicy, id: "duplicate-policy" }];
  },
  async createPolicy() {
    throw new Error("must not create a third policy");
  },
  async updatePolicy() {
    throw new Error("must not choose between duplicate policies");
  }
}, "app-id", undefined, { name: adoptedPolicy.name }), /Multiple unclaimed Access policies/);

const resumableApplication = {
  id: "resumed-app",
  name: "Bugspray abccorp MCP token",
  audience: "resumed-audience",
  domain: "abccorp.bugspray.io/oauth/token",
  type: "self_hosted"
};
let pendingClaimPersisted = false;
assert.deepEqual(await ensureAccessApplicationForDomain({
  async getApplication() { return null; },
  async listApplications() { return []; },
  async createApplication() {
    assert.equal(pendingClaimPersisted, true);
    return resumableApplication;
  }
}, undefined, resumableApplication.name, resumableApplication.domain, undefined, () => {
  pendingClaimPersisted = true;
}), resumableApplication);
assert.deepEqual(await ensureAccessApplicationForDomain({
  async getApplication() { return null; },
  async listApplications() { return [resumableApplication]; },
  async createApplication() { throw new Error("must adopt the pending application"); }
}, undefined, resumableApplication.name, resumableApplication.domain, {
  pendingName: resumableApplication.name,
  pendingDomain: resumableApplication.domain
}), resumableApplication);
await assert.rejects(() => ensureAccessApplicationForDomain({
  async getApplication() { return null; },
  async listApplications() { return [resumableApplication]; },
  async createApplication() { throw new Error("must not create over a collision"); }
}, undefined, resumableApplication.name, resumableApplication.domain), /not claimed/);

console.log("tenant onboard self-check passed");
