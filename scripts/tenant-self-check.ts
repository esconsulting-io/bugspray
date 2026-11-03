import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { exportJWK, generateKeyPair } from "jose";
import { RUNNER_ACTIVE_LIMIT, RUNNER_TOKEN_TTL_SECONDS } from "../apps/shared/types.js";

const root = path.resolve(import.meta.dirname, "..");
const generated = path.join(root, ".wrangler", "tenants", "syncly.json");
const result = spawnSync("pnpm", ["exec", "tsx", "scripts/tenant.ts", "config", "--", "syncly"], {
  cwd: root,
  encoding: "utf8"
});
assert.equal(result.status, 0, result.stderr);
const config = JSON.parse(readFileSync(generated, "utf8")) as Record<string, unknown>;
const releaseSha = spawnSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).stdout.trim();
assert.equal(config.name, "bugspray");
assert.equal(config.workers_dev, false);
assert.equal(config.preview_urls, false);
assert.deepEqual(config.observability, {
  enabled: true,
  logs: { enabled: true, head_sampling_rate: 1, invocation_logs: false },
  traces: { enabled: false }
});
assert.deepEqual((config.containers as Array<Record<string, unknown>>)[0]?.instance_type, {
  vcpu: 2,
  memory_mib: 6144,
  disk_mb: 12_000
});
assert.equal((config.containers as Array<Record<string, unknown>>)[0]?.max_instances, RUNNER_ACTIVE_LIMIT + 1);
assert.equal(
  (config.containers as Array<Record<string, unknown>>)[0]?.rollout_active_grace_period,
  RUNNER_TOKEN_TTL_SECONDS
);
const rootConfig = JSON.parse(readFileSync(path.join(root, "wrangler.jsonc"), "utf8")) as Record<string, unknown>;
assert.deepEqual(rootConfig.observability, config.observability);
assert.deepEqual((rootConfig.containers as Array<Record<string, unknown>>)[0]?.instance_type, {
  vcpu: 2,
  memory_mib: 6144,
  disk_mb: 12_000
});
assert.equal((rootConfig.containers as Array<Record<string, unknown>>)[0]?.max_instances, RUNNER_ACTIVE_LIMIT + 1);
assert.equal(
  (rootConfig.containers as Array<Record<string, unknown>>)[0]?.rollout_active_grace_period,
  RUNNER_TOKEN_TTL_SECONDS
);
// One consumer invocation per admissible slot. Both configs are pinned to the constant because a
// concurrency above RUNNER_ACTIVE_LIMIT buys nothing -- the extra invocation can only defer its
// batch -- and one below it leaves provisioned containers idle, which is what made a 14-replay
// gate run take 28 minutes.
assert.equal(
  ((config.queues as Record<string, Array<Record<string, unknown>>>).consumers)[0]?.max_concurrency,
  RUNNER_ACTIVE_LIMIT
);
assert.equal(
  ((rootConfig.queues as Record<string, Array<Record<string, unknown>>>).consumers)[0]?.max_concurrency,
  RUNNER_ACTIVE_LIMIT
);
assert.deepEqual(config.vars, {
  BUGSPRAY_ACCEPT_LEGACY_RUNNER_CALLBACKS: "1",
  BUGSPRAY_ACCESS_AUD: "45262dd833af82be3f15e0a1639f25f3916619fa8169a262bbb3b2fec376c758",
  BUGSPRAY_ACCESS_TEAM_DOMAIN: "https://esconsultingteam.cloudflareaccess.com",
  BUGSPRAY_ENFORCE_PUBLIC_ORIGIN: "1",
  BUGSPRAY_HUMAN_AUTH_MODE: "cloudflare-access",
  BUGSPRAY_RELEASE_SHA: releaseSha,
  BUGSPRAY_TENANT_ID: "syncly",
  BUGSPRAY_TENANT_NAME: "Syncly",
  QA_SUITE_PUBLIC_URL: "https://syncly.bugspray.io",
  BUGSPRAY_BROKER_PUBLIC_JWK: "{\"kty\":\"EC\",\"x\":\"wc6rGqB3p8ksyChceAMY8ITOwjd3OyF5NKWhvit41Bs\",\"y\":\"gbcvMd0lD2GSWfxWjCBHqzyecwHG2GmU1GdTTjnYNWw\",\"crv\":\"P-256\",\"alg\":\"ES256\",\"use\":\"sig\"}",
  BUGSPRAY_BROKER_PUBLIC_URL: "https://integrations.bugspray.io"
});
assert.equal((config.d1_databases as Array<Record<string, unknown>>)[0]?.database_id, "6d32b6e7-5c5e-4af7-8d5b-059f87561a37");
assert.equal((config.routes as Array<Record<string, unknown>>)[0]?.pattern, "syncly.bugspray.io");
rmSync(generated, { force: true });

const externalId = "tenant-cli-self-check";
const externalManifest = path.join(root, "tenants", `${externalId}.json`);
const externalConfig = path.join(root, ".wrangler", "tenants", `${externalId}.json`);
const { publicKey } = await generateKeyPair("ES256", { extractable: true });
const publicJwk = JSON.stringify({ ...await exportJWK(publicKey), alg: "ES256", use: "sig" });
try {
  const manifest = {
    id: externalId,
    name: "Tenant CLI self-check",
    suiteInventory: { productId: "11111111-1111-4111-8111-111111111111", manifestPath: ".bugspray/suites.json" },
    accountId: "db61949d6479ca4de95394f23ef6fd09",
    publicUrl: "https://tenant-cli-self-check.bugspray.io",
    workerName: "bugspray-tenant-cli-self-check",
    databaseName: "bugspray-tenant-cli-self-check",
    databaseId: "12345678-1234-4234-8234-123456789abc",
    artifactsBucket: "bugspray-tenant-cli-self-check-artifacts",
    reproQueue: "bugspray-tenant-cli-self-check-repro",
    deploymentTier: "canary",
    resourceClaims: { artifactsBucket: true, reproQueue: true },
    migrationExceptions: { directIntegrations: false, passwordAuth: false },
    acceptLegacyRunnerCallbacks: false,
    integrationBroker: {
      mode: "broker",
      serviceName: "bugspray-integrations",
      publicUrl: "https://integrations.bugspray.io",
      publicJwk
    },
    humanAccess: {
      mode: "cloudflare-access",
      teamDomain: "https://syncly.cloudflareaccess.com",
      audience: "tenant-cli-access-audience",
      signupDomains: ["DataRobot.com"],
      applicationId: "11111111-1111-4111-8111-111111111111",
      humanPolicyId: "22222222-2222-4222-8222-222222222222",
      serviceTokenId: "33333333-3333-4333-8333-333333333333",
      servicePolicyId: "44444444-4444-4444-8444-444444444444",
      mcpPublicAccess: {
        metadata: { applicationId: "mcp-metadata-app", policyId: "mcp-metadata-policy" },
        registration: { applicationId: "mcp-register-app", policyId: "mcp-register-policy" },
        token: { applicationId: "mcp-token-app", policyId: "mcp-token-policy" },
        transport: { applicationId: "mcp-transport-app", policyId: "mcp-transport-policy" }
      }
    }
  };
  writeFileSync(externalManifest, `${JSON.stringify(manifest, null, 2)}\n`);
  const rendered = spawnSync("pnpm", ["exec", "tsx", "scripts/tenant.ts", "config", "--", externalId], {
    cwd: root,
    encoding: "utf8"
  });
  assert.equal(rendered.status, 0, rendered.stderr);
  const external = JSON.parse(readFileSync(externalConfig, "utf8")) as Record<string, unknown>;
  assert.equal((external.vars as Record<string, unknown>).BUGSPRAY_SUITE_PRODUCT_ID, manifest.suiteInventory.productId);
  assert.equal((external.vars as Record<string, unknown>).BUGSPRAY_SUITE_MANIFEST_PATH, manifest.suiteInventory.manifestPath);
  assert.deepEqual(external.services, [{ binding: "INTEGRATION_BROKER", service: "bugspray-integrations" }]);
  assert.equal((external.vars as Record<string, unknown>).BUGSPRAY_HUMAN_AUTH_MODE, "cloudflare-access");
  assert.equal((external.vars as Record<string, unknown>).BUGSPRAY_SIGNUP_DOMAINS, '["datarobot.com"]');
  const refreshed = spawnSync("pnpm", ["exec", "tsx", "scripts/tenant.ts", "access", "--", externalId,
    "https://syncly.cloudflareaccess.com", "tenant-cli-access-audience"], { cwd: root, encoding: "utf8" });
  assert.equal(refreshed.status, 0, refreshed.stderr);
  assert.deepEqual(JSON.parse(readFileSync(externalManifest, "utf8")).humanAccess.signupDomains, ["datarobot.com"]);
  assert.equal((external.vars as Record<string, unknown>).BUGSPRAY_ACCEPT_LEGACY_RUNNER_CALLBACKS, undefined);
  assert.notEqual(external.name, config.name);
  assert.notEqual(
    (external.d1_databases as Array<Record<string, unknown>>)[0]?.database_id,
    (config.d1_databases as Array<Record<string, unknown>>)[0]?.database_id
  );
  assert.notEqual(
    (external.r2_buckets as Array<Record<string, unknown>>)[0]?.bucket_name,
    (config.r2_buckets as Array<Record<string, unknown>>)[0]?.bucket_name
  );
  assert.notEqual(
    ((external.queues as Record<string, Array<Record<string, unknown>>>).producers)[0]?.queue,
    ((config.queues as Record<string, Array<Record<string, unknown>>>).producers)[0]?.queue
  );
  const accessUpdate = spawnSync("pnpm", [
    "exec",
    "tsx",
    "scripts/tenant.ts",
    "access",
    "--",
    externalId,
    "https://new-team.cloudflareaccess.com",
    "new-audience",
    "",
    "",
    "",
    "",
    "{}"
  ], { cwd: root, encoding: "utf8" });
  assert.equal(accessUpdate.status, 0, accessUpdate.stderr);
  const updatedManifest = JSON.parse(readFileSync(externalManifest, "utf8")) as typeof manifest;
  assert.equal(updatedManifest.humanAccess.applicationId, manifest.humanAccess.applicationId);
  assert.equal(updatedManifest.humanAccess.humanPolicyId, manifest.humanAccess.humanPolicyId);
  assert.equal(updatedManifest.humanAccess.serviceTokenId, manifest.humanAccess.serviceTokenId);
  assert.equal(updatedManifest.humanAccess.servicePolicyId, manifest.humanAccess.servicePolicyId);
  assert.deepEqual(updatedManifest.humanAccess.mcpPublicAccess, manifest.humanAccess.mcpPublicAccess);

  writeFileSync(externalManifest, `${JSON.stringify({
    ...manifest,
    integrationBroker: { mode: "direct" },
    humanAccess: { mode: "password" }
  }, null, 2)}\n`);
  const unsafe = spawnSync("pnpm", ["exec", "tsx", "scripts/tenant.ts", "config", "--", externalId], {
    cwd: root,
    encoding: "utf8"
  });
  assert.notEqual(unsafe.status, 0);
  assert.match(unsafe.stderr, /migration exception/);
} finally {
  rmSync(externalManifest, { force: true });
  rmSync(externalConfig, { force: true });
}

console.log("tenant CLI self-check passed");
