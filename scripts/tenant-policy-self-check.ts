import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { exportJWK, generateKeyPair } from "jose";
import { assertTenantReleaseEligible, releasePolicySchema, runTenantReleaseMutations } from "./tenant-policy.js";

const now = new Date("2026-11-04T12:00:00Z");
const clean = {
  id: "fixture", releasePolicy: { status: "ready" },
  migrationExceptions: { passwordAuth: false, directIntegrations: false },
  acceptLegacyRunnerCallbacks: false, humanAccess: { mode: "cloudflare-access" }, integrationBroker: { mode: "broker" }
};
const review = {
  owner: "fixture operator", reason: "Drain fixture runner jobs", reviewedAt: "2026-11-04T11:00:00Z",
  expiresAt: "2026-11-05T11:00:00Z", exitCriteria: "Observe no legacy jobs through the token window"
};
const migrating = { ...clean, releasePolicy: { status: "migration-only", owner: review.owner, reason: review.reason, exitCriteria: review.exitCriteria }, acceptLegacyRunnerCallbacks: true };
assert.doesNotThrow(() => assertTenantReleaseEligible(clean, false, now));
assert.doesNotThrow(() => assertTenantReleaseEligible({ ...clean, releasePolicy: undefined }, false, now));
assert.throws(() => assertTenantReleaseEligible({ ...clean, releasePolicy: { status: "held", owner: "operator", reason: "Live login pending", exitCriteria: "Verify login" } }, true, now), /held/);
assert.throws(() => assertTenantReleaseEligible(migrating, false, now), /excluded/);
assert.throws(() => assertTenantReleaseEligible(migrating, true, now), /bounded migration review/);
assert.throws(() => assertTenantReleaseEligible(clean, true, now), /explicitly declare/);
for (const key of ["passwordAuth", "directIntegrations", "legacyRunnerCallbacks"] as const) {
  const candidate = {
    ...clean, releasePolicy: migrating.releasePolicy,
    migrationExceptions: { passwordAuth: key === "passwordAuth", directIntegrations: key === "directIntegrations" },
    acceptLegacyRunnerCallbacks: key === "legacyRunnerCallbacks", migrationReviews: { [key]: review }
  };
  assert.doesNotThrow(() => assertTenantReleaseEligible(candidate, true, now));
  assert.throws(() => assertTenantReleaseEligible({ ...candidate, releasePolicy: clean.releasePolicy }, false, now), /excluded/);
  for (const dates of [
    { expiresAt: "2026-11-04T12:00:00Z" }, { reviewedAt: "2026-11-05T00:00:00Z" },
    { expiresAt: "2026-12-05T11:00:00Z" }, { expiresAt: "2026-11-03T00:00:00Z" }
  ]) {
    assert.throws(() => assertTenantReleaseEligible({ ...candidate, migrationReviews: { [key]: { ...review, ...dates } } }, true, now), /current and expire/);
  }
}
for (const modes of [{ humanAccess: { mode: "password" } }, { integrationBroker: { mode: "direct" } }]) {
  assert.throws(() => assertTenantReleaseEligible({ ...clean, ...modes }, false, now), /excluded/);
  assert.throws(() => assertTenantReleaseEligible({ ...migrating, ...modes }, true, now), /bounded migration review/);
}
assert.doesNotThrow(() => assertTenantReleaseEligible({ ...migrating, migrationReviews: {
  legacyRunnerCallbacks: { ...review, reviewedAt: now.toISOString(), expiresAt: "2026-12-04T12:00:00Z" }
} }, true, now));
assert.throws(() => assertTenantReleaseEligible({ ...migrating, migrationReviews: {
  legacyRunnerCallbacks: { ...review, expiresAt: "invalid" }
} }, true, now));
assert.equal(releasePolicySchema.safeParse({ status: "held", owner: "", reason: "", exitCriteria: "" }).success, false);
const root = path.resolve(import.meta.dirname, "..");
const operations = mkdtempSync(path.join(tmpdir(), "bugspray-tenant-policy-"));
const suffix = randomUUID().slice(0, 8);
const heldId = `policy-held-${suffix}`;
const migrationId = `policy-migration-${suffix}`;
const canaryId = `policy-canary-${suffix}`;
const run = (script: string, ...args: string[]) => spawnSync("pnpm", ["exec", "tsx", script, ...args], {
  cwd: root, encoding: "utf8", env: { ...process.env, BUGSPRAY_OPERATIONS_DIR: operations }
});
try {
  mkdirSync(path.join(operations, "tenants"));
  const { publicKey } = await generateKeyPair("ES256", { extractable: true });
  const publicJwk = JSON.stringify({ ...await exportJWK(publicKey), alg: "ES256", use: "sig" });
  const fixture = (id: string) => ({
    ...clean, id, name: `Synthetic ${id}`, accountId: "b".repeat(32), publicUrl: `https://${id}.example.invalid`,
    workerName: id, databaseName: id, databaseId: "77777777-7777-4777-8777-777777777777",
    artifactsBucket: `${id}-artifacts`, reproQueue: `${id}-repro`, slackQueue: `${id}-slack`, deploymentTier: "production",
    resourceClaims: { artifactsBucket: true, reproQueue: true, slackQueue: true },
    integrationBroker: { mode: "broker", serviceName: "fixture-integrations", publicUrl: "https://broker.example.invalid", publicJwk },
    humanAccess: {
      mode: "cloudflare-access", teamDomain: "https://fixture-team.cloudflareaccess.com", audience: "fixture-policy-audience",
      mcpPublicAccess: {
        metadata: { applicationId: "fixture-metadata-app", policyId: "fixture-metadata-policy" },
        registration: { applicationId: "fixture-register-app", policyId: "fixture-register-policy" },
        token: { applicationId: "fixture-token-app", policyId: "fixture-token-policy" },
        transport: { applicationId: "fixture-transport-app", policyId: "fixture-transport-policy" }
      }
    }
  });
  const held = { ...fixture(heldId), releasePolicy: { status: "held", owner: "fixture operator", reason: "Synthetic login verification pending", exitCriteria: "Verify synthetic login" } };
  const migrationFixture = { ...fixture(migrationId), releasePolicy: migrating.releasePolicy, acceptLegacyRunnerCallbacks: true };
  for (const manifest of [held, migrationFixture, { ...fixture(canaryId), deploymentTier: "canary" }]) {
    writeFileSync(path.join(operations, "tenants", `${manifest.id}.json`), `${JSON.stringify(manifest, null, 2)}\n`);
  }
  for (const manifest of [held, migrationFixture]) {
    assert.throws(() => assertTenantReleaseEligible(manifest, false, now), /held|excluded/);
    const result = run("scripts/release.ts", manifest.id);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /held|excluded/);
    assert.doesNotMatch(result.stdout, /Building release/);
    const check = run("scripts/tenant.ts", "release-check", manifest.id);
    assert.notEqual(check.status, 0);
    assert.match(check.stderr, /held|excluded/);
  }
  const migration = run("scripts/release.ts", migrationId, "--migration-only");
  assert.notEqual(migration.status, 0);
  assert.match(migration.stderr, /bounded migration review/);
  assert.doesNotMatch(migration.stdout, /Building release/);
  const canary = run("scripts/release.ts", canaryId, "--canary", heldId);
  assert.notEqual(canary.status, 0);
  assert.match(canary.stderr, /held/);
  assert.doesNotMatch(canary.stdout, /Building release/);
  const batch = run("scripts/release.ts", migrationId, heldId, "--migration-only");
  assert.notEqual(batch.status, 0);
  assert.match(batch.stderr, /exactly one/);
  assert.doesNotMatch(batch.stdout, /Building release/);
  const ready = run("scripts/tenant.ts", "release-check", canaryId);
  assert.equal(ready.status, 0, ready.stderr);
  assert.match(ready.stdout, /passed ordinary release policy checks/);
  const reviewedAt = new Date(Date.now() - 60_000).toISOString();
  const saveReview = (expiresAt: string) => writeFileSync(path.join(operations, "tenants", `${migrationId}.json`), JSON.stringify({
    ...migrationFixture, migrationReviews: { legacyRunnerCallbacks: { ...review, reviewedAt, expiresAt } }
  }));
  saveReview(new Date(Date.now() - 30_000).toISOString());
  const expired = run("scripts/release.ts", migrationId, "--migration-only");
  assert.notEqual(expired.status, 0);
  assert.match(expired.stderr, /current and expire/);
  assert.doesNotMatch(expired.stdout, /Building release/);
  saveReview(new Date(Date.now() + 86400_000).toISOString());
  const reviewed = run("scripts/tenant.ts", "release-check", migrationId, "--migration-only");
  assert.equal(reviewed.status, 0, reviewed.stderr);
  assert.match(reviewed.stdout, /passed migration release policy checks/);
} finally {
  rmSync(operations, { recursive: true, force: true });
}
// Simulate real command durations without changing the host clock or invoking remote tools.
for (const expiresDuring of ["backup", "migrate", "none"] as const) {
  const calls: string[] = [];
  let currentTime = now;
  const candidate = { ...migrating, migrationReviews: { legacyRunnerCallbacks: review } };
  const step = (name: string) => () => {
    calls.push(name);
    if (name === expiresDuring) currentTime = new Date(review.expiresAt);
  };
  const execute = () => runTenantReleaseMutations(
    () => assertTenantReleaseEligible(candidate, true, currentTime),
    { backup: step("backup"), migrate: step("migrate"), deploy: step("deploy") }
  );
  if (expiresDuring === "none") {
    assert.doesNotThrow(execute);
    assert.deepEqual(calls, ["backup", "migrate", "deploy"]);
  } else {
    assert.throws(execute, /current and expire/);
    assert.deepEqual(calls, expiresDuring === "backup" ? ["backup"] : ["backup", "migrate"]);
  }
}
console.log("tenant migration release policy self-check passed");
