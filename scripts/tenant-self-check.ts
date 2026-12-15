import { syntheticTenantManifest } from "./tenant-test-fixture.js";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { exportJWK, generateKeyPair } from "jose";
import { RUNNER_ACTIVE_LIMIT, RUNNER_TOKEN_TTL_SECONDS } from "../apps/shared/types.js";

interface RenderedConfig {
  name: string;
  account_id: string;
  workers_dev: boolean;
  preview_urls: boolean;
  observability: unknown;
  containers: Array<{ instance_type: unknown; max_instances: number; rollout_active_grace_period: number }>;
  queues: { consumers: Array<{ queue: string; max_concurrency: number; max_batch_size: number; max_batch_timeout: number }>; producers: Array<{ binding: string; queue: string }> };
  vars: Record<string, unknown>;
  d1_databases: Array<{ database_id: string }>;
  routes: Array<{ pattern: string }>;
  r2_buckets: Array<{ bucket_name: string }>;
  services: unknown;
  ai?: { binding: string };
}
const readConfig = (filename: string) => JSON.parse(readFileSync(filename, "utf8")) as RenderedConfig;

const root = path.resolve(import.meta.dirname, "..");
const operations = mkdtempSync(path.join(tmpdir(), "bugspray-tenant-cli-"));
const suffix = randomUUID().slice(0, 8);
const primaryId = `cli-primary-${suffix}`;
const externalId = `cli-external-${suffix}`;
const generated = (id: string) => path.join(root, ".wrangler", "tenants", `${id}.json`);
const manifestPath = (id: string) => path.join(operations, "tenants", `${id}.json`);
const run = (...args: string[]) => spawnSync("pnpm", ["exec", "tsx", "scripts/tenant.ts", ...args], {
  cwd: root, encoding: "utf8", env: { ...process.env, BUGSPRAY_OPERATIONS_DIR: operations, BUGSPRAY_CONTAINER_IMAGE: undefined }
});
const save = <T extends { id: string }>(manifest: T) => writeFileSync(manifestPath(manifest.id), `${JSON.stringify(manifest, null, 2)}\n`);
try {
  mkdirSync(path.join(operations, "tenants"));
  const { publicKey } = await generateKeyPair("ES256", { extractable: true });
  const publicJwk = JSON.stringify({ ...await exportJWK(publicKey), alg: "ES256", use: "sig" });
  const fixture = (id: string, databaseId: string) => syntheticTenantManifest(id, publicJwk, databaseId);
  const primary = { ...fixture(primaryId, "11111111-1111-4111-8111-111111111111"), acceptLegacyRunnerCallbacks: true };
  save(primary);
  const slackAgentEventsUrl = "https://agent.example.com/api/v1/slack/tenants/bugspray_acme/events?bot_id=67e0a331-2631-4e19-8f09-9becf28a9fb3";
  save({ ...primary, slackAgentEventsUrl });
  assert.equal(run("config", primaryId).status, 0);
  assert.equal(readConfig(generated(primaryId)).vars.BUGSPRAY_SLACK_AGENT_EVENTS_URL, slackAgentEventsUrl);
  save({ ...primary, slackAgentEventsUrl: "https://agent.example.com/arbitrary?token=secret" });
  assert.notEqual(run("config", primaryId).status, 0);
  save(primary);
  const result = run("config", "--", primaryId);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), generated(primaryId));
  const config = readConfig(generated(primaryId));
  const releaseSha = spawnSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).stdout.trim();
  assert.equal(config.name, primary.workerName);
  assert.equal(config.account_id, primary.accountId);
  assert.equal(config.workers_dev, false);
  assert.equal(config.preview_urls, false);
  assert.equal(config.vars.BUGSPRAY_ENABLE_SURFACE_COVERAGE, "1", "existing tenants keep coverage enabled");
  assert.equal(config.vars.BUGSPRAY_ENABLE_MCP_ACTIVITY, undefined);
  save({ ...primary, mcpActivityEnabled: true });
  assert.equal(run("config", primaryId).status, 0);
  assert.equal(readConfig(generated(primaryId)).vars.BUGSPRAY_ENABLE_MCP_ACTIVITY, "1");
  save({ ...primary, mcpActivityEnabled: "true" });
  assert.match(run("config", primaryId).stderr, /mcpActivityEnabled/);
  assert.equal(config.vars.BUGSPRAY_DRAFT_RECOVERY_BLOCKS_DISCOVERY, "1", "existing tenant draft policy is retained");
  save({ ...primary, surfaceCoverageEnabled: false });
  assert.equal(run("config", primaryId).status, 0);
  assert.equal(readConfig(generated(primaryId)).vars.BUGSPRAY_ENABLE_SURFACE_COVERAGE, "0");
  save({ ...primary, surfaceCoverageEnabled: "false" });
  assert.match(run("config", primaryId).stderr, /surfaceCoverageEnabled/);
  save({ ...primary, draftRecoveryBlocksDiscovery: false });
  assert.equal(run("config", primaryId).status, 0);
  const draftPolicyConfig = readConfig(generated(primaryId));
  assert.equal(draftPolicyConfig.vars.BUGSPRAY_DRAFT_RECOVERY_BLOCKS_DISCOVERY, "0");
  assert.equal(draftPolicyConfig.vars.BUGSPRAY_ENABLE_SURFACE_COVERAGE, "1");
  save({ ...primary, draftRecoveryBlocksDiscovery: "false" });
  assert.match(run("config", primaryId).stderr, /draftRecoveryBlocksDiscovery/);
  save(primary);
  assert.deepEqual(config.observability, {
    enabled: true, logs: { enabled: true, head_sampling_rate: 1, invocation_logs: false }, traces: { enabled: false }
  });
  const rootConfig = readConfig(path.join(root, "wrangler.jsonc"));
  assert.deepEqual(rootConfig.observability, config.observability);
  for (const rendered of [config, rootConfig]) {
    assert.deepEqual(rendered.containers[0]?.instance_type, { vcpu: 2, memory_mib: 6144, disk_mb: 12_000 });
    assert.equal(rendered.containers[0]?.max_instances, RUNNER_ACTIVE_LIMIT + 1);
    assert.equal(rendered.containers[0]?.rollout_active_grace_period, RUNNER_TOKEN_TTL_SECONDS);
    assert.equal(rendered.queues.consumers[0]?.max_concurrency, RUNNER_ACTIVE_LIMIT);
    const slack = rendered.queues.producers.find(producer => producer.binding === "SLACK_ACTION_QUEUE");
    assert.ok(slack);
    assert.notEqual(slack.queue, rendered.queues.producers[0]?.queue, "Slack must not share runner/PR capacity");
    assert.equal(rendered.queues.consumers.find(consumer => consumer.queue === slack.queue)?.max_batch_size, 1);
    assert.equal(rendered.queues.consumers.find(consumer => consumer.queue === slack.queue)?.max_batch_timeout, 1);
  }
  save({ ...primary, resourceClaims: { ...primary.resourceClaims, slackQueue: false } });
  assert.match(run("config", primaryId).stderr, /Provision and claim every isolated resource/);
  save({ ...primary, slackQueue: primary.reproQueue });
  assert.match(run("config", primaryId).stderr, /Slack.*distinct/);
  save(primary);
  const bin = path.join(operations, "bin");
  const providerState = path.join(operations, "provider-state.json");
  mkdirSync(bin);
  writeFileSync(path.join(bin, "pnpm"), `#!/usr/bin/env node
const fs = require("node:fs");
const state = JSON.parse(fs.readFileSync(process.env.QUEUE_FIXTURE_STATE, "utf8"));
const args = process.argv.slice(2);
if (args[2] === "d1") console.log(JSON.stringify({uuid: state.databaseId}));
else if (args[2] === "queues" && args[4] === state.slackQueue) {
  if (args[3] === "info") process.exit(state.exists ? 0 : 1);
  if (args[3] === "create") { state.exists = true; state.creates++; fs.writeFileSync(process.env.QUEUE_FIXTURE_STATE, JSON.stringify(state)); }
}
`, { mode: 0o700 });
  const provision = () => spawnSync(process.execPath, ["--import", "tsx", "scripts/tenant.ts", "provision", primaryId], {
    cwd: root, encoding: "utf8", env: { ...process.env, BUGSPRAY_OPERATIONS_DIR: operations,
      QUEUE_FIXTURE_STATE: providerState, PATH: `${bin}${path.delimiter}${process.env.PATH}` }
  });
  const provider = (exists: boolean) => writeFileSync(providerState, JSON.stringify({ databaseId: primary.databaseId, slackQueue: primary.slackQueue, exists, creates: 0 }));
  save({ ...primary, resourceClaims: { ...primary.resourceClaims, slackQueue: false } });
  provider(false);
  const createdQueue = provision();
  assert.equal(createdQueue.status, 0, createdQueue.stderr);
  assert.equal(JSON.parse(readFileSync(manifestPath(primaryId), "utf8")).resourceClaims.slackQueue, true);
  assert.equal(provision().status, 0, "Reprovisioning must preserve the claimed queue");
  assert.equal(JSON.parse(readFileSync(providerState, "utf8")).creates, 1);
  save({ ...primary, resourceClaims: { ...primary.resourceClaims, slackQueue: false } });
  provider(true);
  assert.match(provision().stderr, /already exists but is not claimed/);
  save(primary);
  provider(false);
  assert.match(provision().stderr, /Claimed Queue.*could not be found/);
  assert.deepEqual(config.vars, {
    BUGSPRAY_ACCEPT_LEGACY_RUNNER_CALLBACKS: "1", BUGSPRAY_ACCESS_AUD: primary.humanAccess.audience,
    BUGSPRAY_ACCESS_TEAM_DOMAIN: primary.humanAccess.teamDomain, BUGSPRAY_ENFORCE_PUBLIC_ORIGIN: "1",
    BUGSPRAY_HUMAN_AUTH_MODE: "cloudflare-access", BUGSPRAY_RELEASE_SHA: releaseSha,
    BUGSPRAY_ENABLE_SURFACE_COVERAGE: "1",
    BUGSPRAY_DRAFT_RECOVERY_BLOCKS_DISCOVERY: "1",
    BUGSPRAY_TENANT_ID: primaryId, BUGSPRAY_TENANT_NAME: primary.name, QA_SUITE_PUBLIC_URL: primary.publicUrl,
    BUGSPRAY_BROKER_PUBLIC_JWK: publicJwk, BUGSPRAY_BROKER_PUBLIC_URL: primary.integrationBroker.publicUrl
  });
  assert.equal(config.d1_databases[0]?.database_id, primary.databaseId);
  assert.equal(config.routes[0]?.pattern, new URL(primary.publicUrl).hostname);

  const manifest = {
    ...fixture(externalId, "55555555-5555-4555-8555-555555555555"),
    suiteInventory: { productId: "66666666-6666-4666-8666-666666666666", manifestPath: ".bugspray/suites.json" }
  };
  save(manifest);
  const rendered = run("config", "--", externalId);
  assert.equal(rendered.status, 0, rendered.stderr);
  const external = readConfig(generated(externalId));
  assert.equal(external.vars.BUGSPRAY_SUITE_PRODUCT_ID, manifest.suiteInventory.productId);
  assert.equal(external.vars.BUGSPRAY_SUITE_MANIFEST_PATH, manifest.suiteInventory.manifestPath);
  assert.equal(external.ai, undefined);
  assert.equal(external.vars.BUGSPRAY_AUTOMATIC_PR_ENABLED, undefined);
  assert.equal(external.vars.BUGSPRAY_SUITE_HOSTED_AI_ENABLED, undefined);
  save({ ...manifest, fixAgent: { provider: "cursor", repository: "https://github.com/example/product", baseBranch: "develop" } });
  assert.equal(run("config", "--", externalId).status, 0);
  const fixConfig = readConfig(generated(externalId));
  assert.equal(fixConfig.vars.BUGSPRAY_FIX_AGENT, "cursor");
  assert.equal(fixConfig.vars.BUGSPRAY_FIX_REPOSITORY, "https://github.com/example/product");
  assert.equal(fixConfig.vars.BUGSPRAY_FIX_BASE_BRANCH, "develop");
  assert.equal(fixConfig.vars.BUGSPRAY_CURSOR_API_KEY, undefined, "Provider secrets never enter generated configuration");
  const uiReviewProjects = [{ id: "delivery-settings", rules: [{
    id: "help-copy", scope: "form", criterion: "Helper copy adds information.",
    source: { url: "https://example.test/form-guidance", revision: "guidance-v1" },
    method: "judge", requiredText: ["label", "helper"]
  }] }];
  save({ ...manifest, uiReviewProjects });
  assert.equal(run("config", "--", externalId).status, 0);
  const uiReviewConfig = readConfig(generated(externalId));
  assert.deepEqual(JSON.parse(uiReviewConfig.vars.BUGSPRAY_UI_REVIEW_PROJECTS!), uiReviewProjects);
  assert.deepEqual(uiReviewConfig.ai, { binding: "AI" });
  assert.equal(uiReviewConfig.vars.BUGSPRAY_AUTOMATIC_PR_ENABLED, undefined);
  assert.equal(uiReviewConfig.vars.BUGSPRAY_SUITE_HOSTED_AI_ENABLED, undefined);
  // A manifest-backed project carries no rule text in config but may hold judge rules, so it binds Workers AI too.
  const manifestProjects = [{ id: "acorn-app", manifests: [{ repository: "example/design", repositoryId: 7, path: "context/rules.json" }] }];
  save({ ...manifest, uiReviewProjects: manifestProjects });
  assert.equal(run("config", "--", externalId).status, 0);
  const manifestConfig = readConfig(generated(externalId));
  assert.deepEqual(JSON.parse(manifestConfig.vars.BUGSPRAY_UI_REVIEW_PROJECTS!), manifestProjects);
  assert.deepEqual(manifestConfig.ai, { binding: "AI" });

  // Automatic PRs alone bind Workers AI for the AI review, without opting suite planning into the model.
  save({ ...manifest, suiteInventory: { ...manifest.suiteInventory, automaticPrEnabled: true } });
  assert.equal(run("config", "--", externalId).status, 0);
  const reviewOnly = readConfig(generated(externalId));
  assert.deepEqual(reviewOnly.ai, { binding: "AI" });
  assert.equal(reviewOnly.vars.BUGSPRAY_SUITE_HOSTED_AI_ENABLED, undefined);
  save({ ...manifest, suiteInventory: { ...manifest.suiteInventory, automaticPrEnabled: true, hostedAiEnabled: true } });
  assert.equal(run("config", "--", externalId).status, 0);
  const automatic = readConfig(generated(externalId));
  assert.deepEqual(automatic.ai, { binding: "AI" });
  assert.equal(automatic.vars.BUGSPRAY_AUTOMATIC_PR_ENABLED, "1");
  assert.equal(automatic.vars.BUGSPRAY_SUITE_HOSTED_AI_ENABLED, "1");
  const planningPolicy = { schemaVersion: 1, version: "synthetic-policy", revision: "a".repeat(40),
    scope: { workspaceId: externalId, repository: "example/synthetic-app", productId: manifest.suiteInventory.productId },
    smokeSuiteIds: ["smoke"], dependencySuiteIds: [], fallbackSuiteIds: ["smoke"] };
  save({ ...manifest, suiteInventory: { ...manifest.suiteInventory, planningPolicy } });
  assert.equal(run("config", "--", externalId).status, 0);
  assert.deepEqual(JSON.parse(readConfig(generated(externalId)).vars.BUGSPRAY_SUITE_PLANNING_POLICY), planningPolicy);
  save({ ...manifest, suiteInventory: { ...manifest.suiteInventory, planningPolicy: { ...planningPolicy, scope: { ...planningPolicy.scope, workspaceId: "foreign" } } } });
  assert.notEqual(run("config", "--", externalId).status, 0);
  save(manifest);
  // A registered-suites policy for this tenant's own repository renders as one reviewed env value.
  const automaticPrPolicy = { ...JSON.parse(readFileSync(path.join(root, "docs", "examples", "automatic-execution-policy.registered-suites.v3.json"), "utf8")),
    policyId: `${externalId}/registered-suites/v1`, scope: planningPolicy.scope };
  save({ ...manifest, suiteInventory: { ...manifest.suiteInventory, planningPolicy, automaticPrEnabled: true, automaticPrPolicy } });
  assert.equal(run("config", "--", externalId).status, 0);
  assert.equal(JSON.parse(readConfig(generated(externalId)).vars.BUGSPRAY_AUTOMATIC_PR_POLICY).policyId, `${externalId}/registered-suites/v1`);
  for (const invalid of [{ ...automaticPrPolicy, scope: { ...automaticPrPolicy.scope, productId: "11111111-1111-4111-8111-111111111111" } },
    { ...automaticPrPolicy, scope: { ...automaticPrPolicy.scope, repository: "example/other-app" } }, { ...automaticPrPolicy, policyId: "foreign/registered-suites/v1" }]) {
    save({ ...manifest, suiteInventory: { ...manifest.suiteInventory, planningPolicy, automaticPrPolicy: invalid } });
    assert.notEqual(run("config", "--", externalId).status, 0, "A policy for another tenant, product or repository is rejected");
  }
  // A further repository brings its own product and policies and renders as one more reviewed value.
  const otherProduct = "22222222-2222-4222-8222-222222222222", otherScope = { workspaceId: externalId, repository: "example/other-app", productId: otherProduct };
  const repository = { productId: otherProduct, planningPolicy: { ...planningPolicy, scope: otherScope },
    automaticPrPolicy: { ...automaticPrPolicy, policyId: `${externalId}/registered-suites/v2`, repositoryId: automaticPrPolicy.repositoryId + 1, scope: otherScope } };
  save({ ...manifest, suiteInventory: { ...manifest.suiteInventory, planningPolicy, automaticPrEnabled: true, automaticPrPolicy, repositories: [repository] } });
  assert.equal(run("config", "--", externalId).status, 0);
  const repositoriesVar = JSON.parse(readConfig(generated(externalId)).vars.BUGSPRAY_SUITE_REPOSITORIES);
  assert.equal(repositoriesVar[0].automaticPrPolicy.scope.repository, "example/other-app"); assert.equal(repositoriesVar[0].manifestPath, ".bugspray/suites.json", "The manifest path defaults");
  for (const invalid of [{ ...repository, productId: "33333333-3333-4333-8333-333333333333" }, { ...repository, automaticPrPolicy: { ...repository.automaticPrPolicy, repositoryId: automaticPrPolicy.repositoryId } },
    { ...repository, automaticPrPolicy: { ...repository.automaticPrPolicy, policyId: "foreign/registered-suites/v1", scope: { ...otherScope, workspaceId: "foreign" } } },
    { ...repository, planningPolicy: { ...repository.planningPolicy, scope: planningPolicy.scope } }]) {
    save({ ...manifest, suiteInventory: { ...manifest.suiteInventory, planningPolicy, automaticPrEnabled: true, automaticPrPolicy, repositories: [invalid] } });
    assert.notEqual(run("config", "--", externalId).status, 0, "A repository for another product, tenant or the Settings repository is rejected");
  }
  save({ ...manifest, suiteInventory: { ...manifest.suiteInventory, planningPolicy, automaticPrEnabled: false, automaticPrPolicy, repositories: [repository] } });
  assert.notEqual(run("config", "--", externalId).status, 0, "Manifest repositories need the automatic flow switched on");
  save(manifest);
  assert.equal(run("config", "--", externalId).status, 0);
  assert.equal(readConfig(generated(externalId)).vars.BUGSPRAY_AUTOMATIC_PR_POLICY, undefined);
  assert.equal(readConfig(generated(externalId)).vars.BUGSPRAY_ENABLE_RECORDS_PILOT, undefined);
  assert.equal(readConfig(generated(externalId)).vars.BUGSPRAY_SUITE_REPOSITORIES, undefined);
  save({ ...manifest, suiteInventory: { ...manifest.suiteInventory, recordsPilotEnabled: true } });
  assert.equal(run("config", "--", externalId).status, 0);
  assert.equal(readConfig(generated(externalId)).vars.BUGSPRAY_ENABLE_RECORDS_PILOT, "1");
  save({ ...manifest, suiteInventory: { ...manifest.suiteInventory, recordsPilotEnabled: "true" } });
  assert.match(run("config", "--", externalId).stderr, /recordsPilotEnabled/);
  save(manifest);

  assert.deepEqual(external.services, [{ binding: "INTEGRATION_BROKER", service: manifest.integrationBroker.serviceName }]);
  assert.equal(external.vars.BUGSPRAY_HUMAN_AUTH_MODE, "cloudflare-access");
  assert.equal(external.vars.BUGSPRAY_ACCEPT_LEGACY_RUNNER_CALLBACKS, undefined);
  assert.notEqual(external.name, config.name);
  assert.notEqual(external.d1_databases[0]?.database_id, config.d1_databases[0]?.database_id);
  assert.notEqual(external.r2_buckets[0]?.bucket_name, config.r2_buckets[0]?.bucket_name);
  assert.notEqual(external.queues.producers[0]?.queue, config.queues.producers[0]?.queue);
  assert.notEqual(external.queues.producers[1]?.queue, config.queues.producers[1]?.queue, "Slack queues remain tenant isolated");
  const accessUpdate = run("access", "--", externalId, "https://new-fixture-team.cloudflareaccess.com", "new-fixture-audience", "", "", "", "", "{}");
  assert.equal(accessUpdate.status, 0, accessUpdate.stderr);
  const updated = JSON.parse(readFileSync(manifestPath(externalId), "utf8")) as typeof manifest;
  assert.equal(updated.humanAccess.teamDomain, "https://new-fixture-team.cloudflareaccess.com");
  assert.equal(updated.humanAccess.audience, "new-fixture-audience");
  for (const key of ["applicationId", "humanPolicyId", "serviceTokenId", "servicePolicyId", "mcpPublicAccess"] as const) {
    assert.deepEqual(updated.humanAccess[key], manifest.humanAccess[key]);
  }
  const updatedConfig = readConfig(generated(externalId));
  assert.equal(updatedConfig.vars.BUGSPRAY_ACCESS_AUD, updated.humanAccess.audience);
  assert.equal(updatedConfig.vars.BUGSPRAY_ACCESS_TEAM_DOMAIN, updated.humanAccess.teamDomain);
  save({ ...manifest, integrationBroker: { mode: "direct" }, humanAccess: { mode: "password" } });
  const unsafe = run("config", "--", externalId);
  assert.notEqual(unsafe.status, 0);
  assert.match(unsafe.stderr, /migration exception/);
  save({ ...manifest, integrationBroker: { mode: "direct" } });
  const unsafeDirect = run("config", "--", externalId);
  assert.notEqual(unsafeDirect.status, 0);
  assert.match(unsafeDirect.stderr, /Direct provider credentials.*migration exception/);
  save({ ...manifest, migrationExceptions: { passwordAuth: true, directIntegrations: true },
    integrationBroker: { mode: "direct" }, humanAccess: { mode: "password" } });
  const reviewedCompatibility = run("config", "--", externalId);
  assert.equal(reviewedCompatibility.status, 0, reviewedCompatibility.stderr);
  const compatibilityConfig = readConfig(generated(externalId));
  assert.equal(compatibilityConfig.vars.BUGSPRAY_HUMAN_AUTH_MODE, "password");
  assert.equal(compatibilityConfig.vars.BUGSPRAY_ACCESS_AUD, undefined);
  assert.equal(compatibilityConfig.vars.BUGSPRAY_BROKER_PUBLIC_JWK, undefined);
  assert.equal(compatibilityConfig.services, undefined);
} finally {
  rmSync(operations, { recursive: true, force: true });
  for (const id of [primaryId, externalId]) rmSync(generated(id), { force: true });
}
console.log("tenant CLI self-check passed");
