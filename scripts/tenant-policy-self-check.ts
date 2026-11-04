import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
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
for (const id of ["datarobot", "syncly"]) {
  const manifest = JSON.parse(readFileSync(new URL(`../tenants/${id}.json`, import.meta.url), "utf8"));
  assert.throws(() => assertTenantReleaseEligible(manifest, false, now), /held|excluded/);
  const result = spawnSync("pnpm", ["exec", "tsx", "scripts/release.ts", id], { encoding: "utf8" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /held|excluded/);
  assert.doesNotMatch(result.stdout, /Building release/);
  const check = spawnSync("pnpm", ["exec", "tsx", "scripts/tenant.ts", "release-check", id], { encoding: "utf8" });
  assert.notEqual(check.status, 0);
  assert.match(check.stderr, /held|excluded/);
}
const migration = spawnSync("pnpm", ["exec", "tsx", "scripts/release.ts", "syncly", "--migration-only"], { encoding: "utf8" });
assert.notEqual(migration.status, 0);
assert.match(migration.stderr, /bounded migration review/);
assert.doesNotMatch(migration.stdout, /Building release/);
const canary = spawnSync("pnpm", ["exec", "tsx", "scripts/release.ts", "canary", "--canary", "datarobot"], { encoding: "utf8" });
assert.notEqual(canary.status, 0);
assert.match(canary.stderr, /held/);
const batch = spawnSync("pnpm", ["exec", "tsx", "scripts/release.ts", "syncly", "datarobot", "--migration-only"], { encoding: "utf8" });
assert.notEqual(batch.status, 0);
assert.match(batch.stderr, /exactly one/);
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
