import assert from "node:assert/strict";
import {
  buildHumanPolicy,
  buildServicePolicy,
  missingSecrets,
  nextDeployCommand,
  parseOnboardArgs,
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

console.log("tenant onboard self-check passed");
