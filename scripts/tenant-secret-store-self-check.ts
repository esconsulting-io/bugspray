import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  accessVerificationEnvironment,
  readTenantSecretBundle,
  tenantSecretBundleFile,
  tenantSecretBundleSchema,
  writeTenantSecretBundle
} from "./tenant-secret-store.js";

const previousDirectory = process.env.BUGSPRAY_TENANT_SECRETS_DIR;
const previousClientId = process.env.CF_ACCESS_CLIENT_ID;
const previousClientSecret = process.env.CF_ACCESS_CLIENT_SECRET;
const directory = mkdtempSync(path.join(os.tmpdir(), "bugspray-tenant-secrets-"));
process.env.BUGSPRAY_TENANT_SECRETS_DIR = directory;
process.env.CF_ACCESS_CLIENT_ID = "legacy-client-id";
process.env.CF_ACCESS_CLIENT_SECRET = "legacy-client-secret";

try {
  const file = tenantSecretBundleFile("abccorp");
  const bundle = tenantSecretBundleSchema.parse({
    version: 1,
    tenantId: "abccorp",
    createdAt: "2026-07-16T12:00:00.000Z",
    updatedAt: "2026-07-16T12:00:00.000Z",
    accessServiceTokenId: "service-token-id",
    secrets: {
      BUGSPRAY_DATA_KEY: "A".repeat(43),
      QA_SUITE_TOKEN: "B".repeat(32),
      BUGSPRAY_BOOTSTRAP_OWNER_EMAIL: "owner@abccorp.com",
      CF_ACCESS_CLIENT_ID: "client-id",
      CF_ACCESS_CLIENT_SECRET: "client-secret"
    }
  });
  writeTenantSecretBundle(file, bundle);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(readTenantSecretBundle(file, "abccorp", "owner@abccorp.com"), bundle);
  assert.deepEqual(accessVerificationEnvironment("abccorp", "service-token-id"), {
    CF_ACCESS_CLIENT_ID: "client-id",
    CF_ACCESS_CLIENT_SECRET: "client-secret"
  });
  assert.throws(
    () => accessVerificationEnvironment("missing", "service-token-id"),
    /recovery bundle .* is missing/
  );
  assert.deepEqual(accessVerificationEnvironment("legacy"), {
    CF_ACCESS_CLIENT_ID: "legacy-client-id",
    CF_ACCESS_CLIENT_SECRET: "legacy-client-secret"
  });
  assert.throws(() => readTenantSecretBundle(file, "abccorp", "other@abccorp.com"), /--owner/);
  assert.doesNotMatch(readFileSync(file, "utf8"), /api-token/);

  const updated = {
    ...bundle,
    updatedAt: "2026-07-16T13:00:00.000Z",
    secrets: { ...bundle.secrets, CF_ACCESS_CLIENT_SECRET: "rotated-secret" }
  };
  writeTenantSecretBundle(file, updated);
  assert.equal(readTenantSecretBundle(file, "abccorp")?.secrets.CF_ACCESS_CLIENT_SECRET, "rotated-secret");
  assert.throws(() => tenantSecretBundleFile("../escape"), /slug/);
} finally {
  if (previousDirectory === undefined) delete process.env.BUGSPRAY_TENANT_SECRETS_DIR;
  else process.env.BUGSPRAY_TENANT_SECRETS_DIR = previousDirectory;
  if (previousClientId === undefined) delete process.env.CF_ACCESS_CLIENT_ID;
  else process.env.CF_ACCESS_CLIENT_ID = previousClientId;
  if (previousClientSecret === undefined) delete process.env.CF_ACCESS_CLIENT_SECRET;
  else process.env.CF_ACCESS_CLIENT_SECRET = previousClientSecret;
  rmSync(directory, { recursive: true, force: true });
}

console.log("tenant secret store self-check passed");
