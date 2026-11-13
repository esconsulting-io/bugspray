import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { exportJWK, generateKeyPair } from "jose";
import { brokerManifestPath, brokerPrivateKeyPath, operationsRoot, repositoryRoot, tenantManifestPath } from "./operations-paths.js";
import { exportOperations } from "./operations-export.js";

const temporary = realpathSync(mkdtempSync(path.join(os.tmpdir(), "bugspray-operations-")));
const priorDirectory = process.env.BUGSPRAY_OPERATIONS_DIR;
const id = "private-test";
const generated = path.join(repositoryRoot, ".wrangler", "tenants", `${id}.json`);
const run = (file: string, args: string[] = []) => spawnSync(process.execPath, ["--import", "tsx", `scripts/${file}.ts`, ...args], {
  cwd: repositoryRoot, encoding: "utf8", env: process.env
});
try {
  delete process.env.BUGSPRAY_OPERATIONS_DIR;
  assert.throws(operationsRoot, /BUGSPRAY_OPERATIONS_DIR is required/);
  assert.throws(() => tenantManifestPath(id), /BUGSPRAY_OPERATIONS_DIR is required/);
  assert.throws(brokerManifestPath, /BUGSPRAY_OPERATIONS_DIR is required/);
  assert.throws(brokerPrivateKeyPath, /BUGSPRAY_OPERATIONS_DIR is required/);
  const blockedCreate = run("tenant", ["create", "unset-store-test", "Unset test", "tenant.example.invalid", "11111111111111111111111111111111"]);
  assert.notEqual(blockedCreate.status, 0);
  assert.match(blockedCreate.stderr, /BUGSPRAY_OPERATIONS_DIR is required/);
  assert.equal(existsSync(path.join(repositoryRoot, "tenants", "unset-store-test.json")), false);
  // Run the legacy transition command in a synthetic checkout, never against customer fixtures.
  const legacyRoot = path.join(temporary, "legacy-checkout");
  for (const directory of ["scripts", "tenants", "broker"]) mkdirSync(path.join(legacyRoot, directory), { recursive: true });
  writeFileSync(path.join(legacyRoot, "package.json"), '{"type":"module"}');
  for (const script of ["operations-export.ts", "operations-paths.ts", "command-line.ts"]) {
    copyFileSync(path.join(repositoryRoot, "scripts", script), path.join(legacyRoot, "scripts", script));
  }
  writeFileSync(path.join(legacyRoot, "tenants", "legacy-test.json"), '{"id":"legacy-test"}');
  writeFileSync(path.join(legacyRoot, "broker", "manifest.json"), '{"workerName":"synthetic-legacy-broker"}');
  writeFileSync(path.join(legacyRoot, "wrangler.jsonc"), '{"name":"synthetic-legacy-worker"}');
  const legacyDestination = path.join(temporary, "legacy-export");
  const legacyExport = spawnSync(process.execPath, ["--import", "tsx", path.join(legacyRoot, "scripts", "operations-export.ts"), legacyDestination], {
    cwd: repositoryRoot, encoding: "utf8", env: process.env
  });
  assert.equal(legacyExport.status, 0, legacyExport.stderr);
  assert.equal(readFileSync(path.join(legacyDestination, "tenants", "legacy-test.json"), "utf8"), '{"id":"legacy-test"}');
  assert.equal(readFileSync(path.join(legacyRoot, "tenants", "legacy-test.json"), "utf8"), '{"id":"legacy-test"}');
  process.env.BUGSPRAY_OPERATIONS_DIR = "";
  assert.throws(operationsRoot, /absolute directory/);
  process.env.BUGSPRAY_OPERATIONS_DIR = "relative";
  assert.throws(operationsRoot, /absolute directory/);
  process.env.BUGSPRAY_OPERATIONS_DIR = repositoryRoot;
  assert.throws(operationsRoot, /outside/);
  symlinkSync(repositoryRoot, path.join(temporary, "checkout-link"));
  process.env.BUGSPRAY_OPERATIONS_DIR = path.join(temporary, "checkout-link");
  assert.throws(operationsRoot, /outside/);
  const source = path.join(temporary, "source");
  mkdirSync(path.join(source, "tenants"), { recursive: true });
  mkdirSync(path.join(source, "broker"));
  process.env.BUGSPRAY_OPERATIONS_DIR = source;
  assert.equal(tenantManifestPath(id), path.join(source, "tenants", `${id}.json`));
  assert.throws(() => tenantManifestPath("../escape"), /slug/);
  assert.equal(brokerPrivateKeyPath(), path.join(source, "broker", "signing-private.jwk"));
  // A new private operator store starts from a generic, deliberately unconfigured template.
  const brokerTemplate = JSON.parse(readFileSync(path.join(repositoryRoot, "examples", "operations", "broker", "manifest.example.json"), "utf8"));
  assert.equal(brokerTemplate.accountId, "replace-me");
  for (const key of ["publicUrl", "mcpPublicUrl", "portalPublicUrl"]) {
    assert.ok(new URL(brokerTemplate[key]).hostname.endsWith(".example.invalid"));
  }
  assert.equal(brokerTemplate.databaseId, null);
  assert.equal(brokerTemplate.accessServiceTokenId, null);
  assert.equal(brokerTemplate.publicJwk, "");
  writeFileSync(brokerManifestPath(), JSON.stringify(brokerTemplate), { mode: 0o600 });
  assert.notEqual(run("broker", ["keygen"]).status, 0, "Unreplaced account placeholder must fail validation");
  assert.throws(() => readFileSync(brokerPrivateKeyPath()), /ENOENT/);
  brokerTemplate.accountId = "11111111111111111111111111111111";
  writeFileSync(brokerManifestPath(), JSON.stringify(brokerTemplate));
  const keygen = run("broker", ["keygen"]);
  assert.equal(keygen.status, 0, keygen.stderr);
  const privateKeyBytes = readFileSync(brokerPrivateKeyPath());
  const privateKey = JSON.parse(privateKeyBytes.toString());
  const keyedBroker = JSON.parse(readFileSync(brokerManifestPath(), "utf8"));
  const keyedPublic = JSON.parse(keyedBroker.publicJwk);
  assert.equal(keyedPublic.d, undefined);
  assert.equal(keyedPublic.x, privateKey.x);
  assert.equal(keyedPublic.y, privateKey.y);
  assert.equal(statSync(brokerPrivateKeyPath()).mode & 0o777, 0o600);
  assert.equal(keyedBroker.databaseId, null, "Local keygen must not provision a database");
  assert.equal(keyedBroker.accessServiceTokenId, null);
  const repeatKeygen = run("broker", ["keygen"]);
  assert.notEqual(repeatKeygen.status, 0);
  assert.match(repeatKeygen.stderr, /Refusing to overwrite/);
  assert.ok(privateKeyBytes.equals(readFileSync(brokerPrivateKeyPath())));
  assert.notEqual(run("broker", ["config"]).status, 0, "Unprovisioned template must not render deployable config");

  // Stop before all Wrangler operations while inspecting createTenant's initial manifest.
  const stubBin = path.join(temporary, "bin");
  mkdirSync(stubBin);
  writeFileSync(path.join(stubBin, "pnpm"), "#!/bin/sh\nexit 91\n", { mode: 0o700 });
  const createdId = "unconfigured-test";
  const created = spawnSync(process.execPath, ["--import", "tsx", "scripts/tenant.ts", "create", createdId,
    "Unconfigured test", "tenant.example.invalid", brokerTemplate.accountId, "canary"], {
    cwd: repositoryRoot, encoding: "utf8", env: { ...process.env, PATH: `${stubBin}${path.delimiter}${process.env.PATH || ""}` }
  });
  assert.notEqual(created.status, 0);
  assert.match(created.stderr, /exit code 91/);
  const createdManifest = JSON.parse(readFileSync(tenantManifestPath(createdId), "utf8"));
  assert.equal(createdManifest.integrationBroker.publicUrl, "https://integrations.example.invalid");
  assert.equal(createdManifest.integrationBroker.publicJwk, "");
  assert.equal(createdManifest.integrationBroker.mode, "broker");
  assert.equal(createdManifest.humanAccess.mode, "cloudflare-access");
  assert.equal(createdManifest.databaseId, null);
  assert.notEqual(run("tenant", ["config", createdId]).status, 0);
  const { publicKey } = await generateKeyPair("ES256", { extractable: true });
  const publicJwk = JSON.stringify(await exportJWK(publicKey));
  const manifest = {
    id, name: "Private test", accountId: "11111111111111111111111111111111",
    workerName: "bugspray-private-test", publicUrl: "https://private.example.com",
    databaseName: "bugspray-private-test", databaseId: "12345678-1234-4234-8234-123456789abc",
    artifactsBucket: "private-test-artifacts", reproQueue: "private-test-repro", slackQueue: "private-test-slack", deploymentTier: "canary",
    resourceClaims: { artifactsBucket: true, reproQueue: true, slackQueue: true },
    migrationExceptions: { directIntegrations: false, passwordAuth: false }, acceptLegacyRunnerCallbacks: false,
    humanAccess: {
      mode: "cloudflare-access", teamDomain: "https://example.cloudflareaccess.com", audience: "private-audience",
      mcpPublicAccess: Object.fromEntries(["metadata", "registration", "token", "transport"].map((key) => [key, { applicationId: `${key}-app`, policyId: `${key}-policy` }]))
    },
    integrationBroker: { mode: "broker", serviceName: "private-broker", publicUrl: "https://broker.example.com", publicJwk }
  };
  writeFileSync(tenantManifestPath(id), JSON.stringify(manifest));
  writeFileSync(brokerManifestPath(), JSON.stringify({
    accountId: manifest.accountId, workerName: "private-broker", publicUrl: "https://broker.example.com",
    mcpPublicUrl: "https://mcp.example.com", portalPublicUrl: "https://portal.example.com",
    databaseName: "private-broker", databaseId: manifest.databaseId, publicJwk, accessServiceTokenId: null
  }));
  const rendered = run("tenant", ["config", id]);
  assert.equal(rendered.status, 0, rendered.stderr);
  const config = JSON.parse(readFileSync(generated, "utf8"));
  assert.equal(config.account_id, manifest.accountId);
  assert.equal(config.vars.BUGSPRAY_ACCESS_AUD, "private-audience");
  assert.equal(config.vars.BUGSPRAY_HUMAN_AUTH_MODE, "cloudflare-access");
  assert.equal(config.vars.BUGSPRAY_BROKER_PUBLIC_JWK, publicJwk);
  assert.equal(config.vars.BUGSPRAY_ACCEPT_LEGACY_RUNNER_CALLBACKS, undefined);
  assert.deepEqual(config.services, [{ binding: "INTEGRATION_BROKER", service: "private-broker" }]);
  assert.equal(config.d1_databases[0].database_id, manifest.databaseId);
  assert.equal(config.routes[0].pattern, "private.example.com");
  if (process.argv.includes("--wrangler-dry-run")) {
    const dryRun = spawnSync("pnpm", ["exec", "wrangler", "deploy", "--dry-run", "--containers-rollout=none", "--config", generated], {
      cwd: repositoryRoot, encoding: "utf8", env: process.env
    });
    assert.equal(dryRun.status, 0, dryRun.stderr);
    assert.match(dryRun.stdout, /private-broker/);
    assert.match(dryRun.stdout, /cloudflare-access/);
    console.log("External tenant Worker dry run passed (Container image build excluded).");
  }
  const broker = run("broker", ["config"]);
  assert.equal(broker.status, 0, broker.stderr);
  const brokerConfig = JSON.parse(readFileSync(path.join(repositoryRoot, ".wrangler", "broker.json"), "utf8"));
  assert.equal(brokerConfig.account_id, manifest.accountId);
  assert.equal(brokerConfig.name, "private-broker");
  assert.deepEqual(brokerConfig.routes.map((route: { pattern: string }) => route.pattern),
    ["broker.example.com", "mcp.example.com", "portal.example.com", "www.portal.example.com"]);
  const brokerManifest = JSON.parse(readFileSync(brokerManifestPath(), "utf8"));
  writeFileSync(brokerManifestPath(), JSON.stringify({ ...brokerManifest, managePortalDomains: false }));
  const externalPortal = run("broker", ["config"]);
  assert.equal(externalPortal.status, 0, externalPortal.stderr);
  const externalConfig = JSON.parse(readFileSync(path.join(repositoryRoot, ".wrangler", "broker.json"), "utf8"));
  assert.deepEqual(externalConfig.routes.map((route: { pattern: string }) => route.pattern),
    ["broker.example.com", "mcp.example.com"]);
  assert.equal(externalConfig.vars.BUGSPRAY_PORTAL_PUBLIC_URL, "https://portal.example.com");
  assert.deepEqual(externalConfig.d1_databases, brokerConfig.d1_databases);
  writeFileSync(brokerManifestPath(), JSON.stringify({ ...brokerManifest, managePortalDomains: "false" }));
  assert.notEqual(run("broker", ["config"]).status, 0, "Domain management requires an actual boolean");
  writeFileSync(brokerManifestPath(), JSON.stringify(brokerManifest));
  writeFileSync(brokerManifestPath(), JSON.stringify({ ...brokerManifest, githubWebhook: {
    tenantId: "example", installationId: 123, serviceName: "private-tenant"
  } }));
  assert.equal(run("broker", ["config"]).status, 0);
  const webhookConfig = JSON.parse(readFileSync(path.join(repositoryRoot, ".wrangler", "broker.json"), "utf8"));
  assert.deepEqual(webhookConfig.services, [{ binding: "GITHUB_WEBHOOK_TENANT", service: "private-tenant" }]);
  assert.equal(webhookConfig.vars.BUGSPRAY_GITHUB_WEBHOOK_INSTALLATION_ID, "123");
  assert.equal(webhookConfig.vars.BUGSPRAY_GITHUB_WEBHOOK_TENANT_ID, "example");
  assert.equal(webhookConfig.vars.BUGSPRAY_GITHUB_WEBHOOK_ROUTES, undefined, "The single-route form renders unchanged");
  const githubWebhooks = [
    { tenantId: "example", installationId: 123, serviceName: "private-tenant" },
    { tenantId: "second-tenant", installationId: 456, serviceName: "second-worker" }
  ];
  writeFileSync(brokerManifestPath(), JSON.stringify({ ...brokerManifest, githubWebhooks }));
  assert.equal(run("broker", ["config"]).status, 0);
  const routesConfig = JSON.parse(readFileSync(path.join(repositoryRoot, ".wrangler", "broker.json"), "utf8"));
  assert.deepEqual(routesConfig.services, [
    { binding: "GITHUB_WEBHOOK_TENANT_EXAMPLE", service: "private-tenant" },
    { binding: "GITHUB_WEBHOOK_TENANT_SECOND_TENANT", service: "second-worker" }
  ]);
  assert.deepEqual(JSON.parse(routesConfig.vars.BUGSPRAY_GITHUB_WEBHOOK_ROUTES), [
    { tenantId: "example", installationId: "123", binding: "GITHUB_WEBHOOK_TENANT_EXAMPLE" },
    { tenantId: "second-tenant", installationId: "456", binding: "GITHUB_WEBHOOK_TENANT_SECOND_TENANT" }
  ]);
  assert.equal(routesConfig.vars.BUGSPRAY_GITHUB_WEBHOOK_INSTALLATION_ID, undefined);
  for (const invalid of [
    { githubWebhook: githubWebhooks[0], githubWebhooks },
    { githubWebhooks: [githubWebhooks[0], { ...githubWebhooks[1], installationId: 123 }] },
    { githubWebhooks: [githubWebhooks[0], { ...githubWebhooks[1], tenantId: "example" }] },
    { githubWebhooks: [] }
  ]) {
    writeFileSync(brokerManifestPath(), JSON.stringify({ ...brokerManifest, ...invalid }));
    assert.notEqual(run("broker", ["config"]).status, 0, "Ambiguous or empty webhook routing is rejected");
  }
  writeFileSync(brokerManifestPath(), JSON.stringify(brokerManifest));
  assert.equal(webhookConfig.vars.BUGSPRAY_AUTOMATIC_PR_TENANTS, undefined, "No allow-list keeps the broker's Syncly-only default");
  const automaticPr = [{ tenantId: "syncly", mode: "records-pilot" },
    { tenantId: "example", mode: "registered-suites", installationId: 123, repositoryId: 456, repository: "example/app", workflow: ".github/workflows/stack-e2e.yml" }];
  writeFileSync(brokerManifestPath(), JSON.stringify({ ...brokerManifest, automaticPr }));
  assert.equal(run("broker", ["config"]).status, 0);
  assert.deepEqual(JSON.parse(JSON.parse(readFileSync(path.join(repositoryRoot, ".wrangler", "broker.json"), "utf8")).vars.BUGSPRAY_AUTOMATIC_PR_TENANTS),
    [automaticPr[0], { ...automaticPr[1], ref: "refs/heads/main" }], "The allow-list renders with the default runner ref");
  for (const invalid of [[automaticPr[1], { ...automaticPr[1] }], [{ ...automaticPr[1], workflow: "scripts/run.sh" }], [{ ...automaticPr[1], ref: "main" }], [{ tenantId: "example", mode: "anything" }]]) {
    writeFileSync(brokerManifestPath(), JSON.stringify({ ...brokerManifest, automaticPr: invalid }));
    assert.notEqual(run("broker", ["config"]).status, 0, "Duplicate tenants, non-workflow files, bare refs and unknown modes are rejected");
  }
  writeFileSync(brokerManifestPath(), JSON.stringify({ ...brokerManifest, automaticPr: [...automaticPr, { ...automaticPr[1], repositoryId: 789, repository: "example/other" }] }));
  assert.equal(run("broker", ["config"]).status, 0, "One registered-suites tenant may gate several repositories");
  writeFileSync(brokerManifestPath(), JSON.stringify(brokerManifest));
  // Selecting a private store must never resurrect a tracked tenant absent from that store.
  const missing = run("tenant", ["config", "syncly"]);
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /ENOENT/);
  const destination = path.join(temporary, "exported");
  assert.equal(exportOperations(destination), destination);
  assert.equal(statSync(destination).mode & 0o777, 0o700);
  const receipt = JSON.parse(readFileSync(path.join(destination, "export-receipt.json"), "utf8"));
  assert.equal(receipt.brokerSigningKeyCopied, true);
  for (const [name, hash] of Object.entries(receipt.hashes)) {
    assert.equal(createHash("sha256").update(readFileSync(path.join(destination, name))).digest("hex"), hash);
    assert.equal(statSync(path.join(destination, name)).mode & 0o777, 0o600);
  }
  assert.throws(() => exportOperations(destination), /already exists/);
  assert.throws(() => exportOperations(path.join(repositoryRoot, "unsafe-export")), /outside/);
  assert.equal(JSON.parse(readFileSync(tenantManifestPath(id), "utf8")).id, id);

  const rootConfig = JSON.parse(readFileSync(path.join(repositoryRoot, "wrangler.jsonc"), "utf8"));
  assert.equal(rootConfig.account_id, undefined);
  assert.deepEqual(rootConfig.routes, []);
  assert.equal(rootConfig.d1_databases[0].database_id, "00000000-0000-0000-0000-000000000000");
  assert.equal(rootConfig.d1_databases[0].remote, false);
  assert.equal(rootConfig.r2_buckets[0].remote, false);
  assert.equal(rootConfig.vars.BUGSPRAY_ACCEPT_LEGACY_RUNNER_CALLBACKS, undefined);
  assert.equal(rootConfig.vars.QA_SUITE_PUBLIC_URL, "http://localhost:8787");
  const scripts = JSON.parse(readFileSync(path.join(repositoryRoot, "package.json"), "utf8")).scripts;
  assert.equal(scripts["cloudflare:migrate"], "tsx scripts/cloudflare-migrate.ts");
  const migrationShortcut = run("cloudflare-migrate", [id]);
  assert.notEqual(migrationShortcut.status, 0);
  assert.match(migrationShortcut.stderr, /reviewed release path/);
  assert.match(scripts["cloudflare:migrate:local"], /DB --local --config wrangler.jsonc$/);
  assert.notEqual(run("tenant", ["migrate"]).status, 0);
  for (const args of [[], ["--config", "wrangler.jsonc"], ["--config=wrangler.jsonc"], ["-c", "wrangler.jsonc"]]) {
    const rejected = run("cloudflare-deploy", args);
    assert.notEqual(rejected.status, 0);
    assert.match(rejected.stderr, /Select tenant IDs/);
  }
  const gate = run("cloudflare-deploy", [id]);
  assert.notEqual(gate.status, 0);
  assert.match(gate.stderr, /require --backup-dir/);
  const compose = readFileSync(path.join(repositoryRoot, "compose.yaml"), "utf8");
  assert.match(compose, /QA_SUITE_PUBLIC_URL:\s*\$\{QA_SUITE_PUBLIC_URL:\?/);
  for (const file of ["wrangler.jsonc", "compose.yaml", ".env.production.example"]) {
    assert.doesNotMatch(readFileSync(path.join(repositoryRoot, file), "utf8"), /syncly|db61949d|6d32b6e7|esconsultingteam/);
  }
  console.log("Operations paths, export, explicit release selection and generic defaults self-check passed");
} finally {
  if (priorDirectory === undefined) delete process.env.BUGSPRAY_OPERATIONS_DIR;
  else process.env.BUGSPRAY_OPERATIONS_DIR = priorDirectory;
  rmSync(temporary, { recursive: true, force: true });
  rmSync(generated, { force: true });
  rmSync(path.join(repositoryRoot, ".wrangler", "tenants", "unconfigured-test.bootstrap.json"), { force: true });
}
