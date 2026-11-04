import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { exportJWK, generateKeyPair } from "jose";
import { uploadBuildVersion } from "./cloudflare-build.js";
import { repositoryRoot } from "./operations-paths.js";
import { syntheticTenantManifest } from "./tenant-test-fixture.js";

const id = `build-check-${randomUUID().slice(0, 8)}`;
const { publicKey } = await generateKeyPair("ES256", { extractable: true });
const manifest = syntheticTenantManifest(id, JSON.stringify(await exportJWK(publicKey)), "11111111-1111-4111-8111-111111111111");
const raw = JSON.stringify(manifest);
const generated = path.join(repositoryRoot, ".wrangler", "tenants", `${id}.json`);
const commands: string[][] = [];
let privateDirectory = "";
const environment = { BUGSPRAY_BUILD_TENANT_MANIFEST: raw, BUGSPRAY_OPERATIONS_DIR: "/unselected/store", CLOUDFLARE_API_TOKEN: "synthetic-build-token" };
try {
  const execute = (args: string[], env: NodeJS.ProcessEnv) => {
    commands.push(args);
    privateDirectory = env.BUGSPRAY_OPERATIONS_DIR!;
    assert.equal(env.BUGSPRAY_BUILD_TENANT_MANIFEST, undefined);
    assert.equal(env.CLOUDFLARE_API_TOKEN, environment.CLOUDFLARE_API_TOKEN);
    assert.notEqual(privateDirectory, environment.BUGSPRAY_OPERATIONS_DIR);
    assert.equal(statSync(privateDirectory).mode & 0o777, 0o700);
    const saved = path.join(privateDirectory, "tenants", `${id}.json`);
    assert.equal(statSync(saved).mode & 0o777, 0o600);
    assert.equal(readFileSync(saved, "utf8"), raw);
    if (commands.length === 1) {
      assert.deepEqual(args, ["exec", "tsx", "scripts/tenant.ts", "config", id]);
      execFileSync("pnpm", args, { cwd: repositoryRoot, env: { ...process.env, ...env }, stdio: "pipe" });
    } else {
      assert.deepEqual(args, ["exec", "wrangler", "versions", "upload", "--config", generated]);
      const config = JSON.parse(readFileSync(generated, "utf8"));
      assert.equal(config.name, id);
      assert.equal(config.vars.BUGSPRAY_HUMAN_AUTH_MODE, "cloudflare-access");
      assert.equal(config.services[0].service, manifest.integrationBroker.serviceName);
    }
  };
  uploadBuildVersion(raw, id, id, execute, environment);
  assert.equal(commands.length, 2);
  assert.equal(existsSync(privateDirectory), false);
  assert.equal(environment.BUGSPRAY_BUILD_TENANT_MANIFEST, raw);
  let called = false;
  const rejectCommand = () => { called = true; };
  for (const invalid of ["", "invalid JSON", "[]", "x".repeat(65 * 1024), JSON.stringify({ ...manifest, id: "another-tenant" }), JSON.stringify({ ...manifest, workerName: "another-worker" })]) {
    assert.throws(() => uploadBuildVersion(invalid, id, id, rejectCommand, environment));
  }
  assert.throws(() => uploadBuildVersion(raw, "../escape", id, rejectCommand, environment));
  assert.equal(called, false);

  commands.length = 0;
  assert.throws(() => uploadBuildVersion(raw, id, id, (args, env) => {
    execute(args, env);
    throw new Error("Synthetic command failure");
  }, environment), /Synthetic command failure/);
  assert.equal(existsSync(privateDirectory), false);

  let uploaded = false;
  assert.throws(() => uploadBuildVersion(raw, id, id, (args, env) => {
    privateDirectory = env.BUGSPRAY_OPERATIONS_DIR!;
    if (args.includes("upload")) uploaded = true;
    else writeFileSync(generated, JSON.stringify({ name: "wrong-worker", account_id: manifest.accountId, workers_dev: false, preview_urls: false }));
  }, environment), /does not preserve/);
  assert.equal(uploaded, false);
  assert.equal(existsSync(privateDirectory), false);
  console.log("Private Workers build metadata, target checks, version-only upload and failure cleanup passed");
} finally {
  rmSync(generated, { force: true });
}
