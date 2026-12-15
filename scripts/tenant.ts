import { reportCommandFailure } from "./command-line.js";
import { assertTenantReleaseEligible, releasePolicySchema, migrationReviewsSchema } from "./tenant-policy.js";
import { tenantManifestPath } from "./operations-paths.js";
import { registryPath } from "../apps/shared/suite-registry.js";
import { uiReviewProjectsSchema } from "../apps/shared/ui-review.js";
import { suitePlanningPolicySchema } from "../apps/shared/suite-planning.js";
import { registeredSuitesPolicySchema, suiteRepositoriesSchema } from "../apps/shared/registered-suites.js";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { RUNNER_ACTIVE_LIMIT, RUNNER_TOKEN_TTL_SECONDS } from "../apps/shared/types.js";
import { decryptBackupBytes, encryptBackupBytes, parseBackupKey } from "./backup-crypto.js";
import type { TenantAccessResources } from "./cloudflare-access.js";
import { cleanSensitiveEnvironment as cleanTenantEnvironment } from "./sensitive-environment.js";
import { renderedContainerImage } from "./release-image.js";
import { putWranglerSecret } from "./wrangler-secret.js";
import { currentReleaseSha } from "./release-checkout.js";
import { slackAgentCallbackUrl } from "../apps/shared/slack-agent.js";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const slugPattern = /^[a-z][a-z0-9-]{1,38}[a-z0-9]$/;
const resourcePattern = /^[a-z][a-z0-9-]{1,62}$/;
const accountPattern = /^[a-f0-9]{32}$/;
const uuidPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const cloudflareResourceIdPattern = /^[a-z0-9-]{1,64}$/i;
const mcpPublicAccessClaimSchema = z.object({
  applicationId: z.string().regex(cloudflareResourceIdPattern).optional(),
  policyId: z.string().regex(cloudflareResourceIdPattern).optional(),
  pendingName: z.string().trim().min(1).max(200).optional(),
  pendingDomain: z.string().trim().min(1).max(512).optional()
}).strict();
const mcpPublicAccessSchema = z.object({
  metadata: mcpPublicAccessClaimSchema.optional(),
  registration: mcpPublicAccessClaimSchema.optional(),
  token: mcpPublicAccessClaimSchema.optional(),
  transport: mcpPublicAccessClaimSchema.optional()
}).strict();

const manifestSchema = z.object({
  id: z.string().regex(slugPattern),
  name: z.string().trim().min(1).max(100),
  accountId: z.string().regex(accountPattern),
  publicUrl: z.string().url().refine((value) => {
    const url = new URL(value);
    return url.protocol === "https:" && url.origin === value && !url.username && !url.password && !url.port;
  }, "publicUrl must be an HTTPS origin without a path or custom port"),
  workerName: z.string().regex(resourcePattern),
  databaseName: z.string().regex(resourcePattern),
  databaseId: z.string().regex(uuidPattern).nullable(),
  artifactsBucket: z.string().regex(resourcePattern),
  reproQueue: z.string().regex(resourcePattern),
  slackQueue: z.string().regex(resourcePattern),
  slackAgentEventsUrl: z.string().max(2048).superRefine((value, context) => {
    try { if (!slackAgentCallbackUrl(value)) throw new Error(); }
    catch { context.addIssue({ code: "custom", message: "Use an HTTPS AgentFlow tenant events URL with one bot_id." }); }
  }).optional(),
  deploymentTier: z.enum(["canary", "production"]),
  resourceClaims: z.object({
    artifactsBucket: z.boolean(),
    reproQueue: z.boolean(),
    slackQueue: z.boolean()
  }).strict(),
  releasePolicy: releasePolicySchema.optional(),
  migrationReviews: migrationReviewsSchema.optional(),
  migrationExceptions: z.object({
    directIntegrations: z.boolean(),
    passwordAuth: z.boolean()
  }).strict(),
  acceptLegacyRunnerCallbacks: z.boolean().default(false),
  surfaceCoverageEnabled: z.boolean().default(true),
  mcpActivityEnabled: z.boolean().optional(),
  draftRecoveryBlocksDiscovery: z.boolean().default(true),
  fixAgent: z.object({ provider: z.literal("cursor"), repository: z.string().url().refine(value => {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash && url.pathname !== "/";
  }, "repository must be an HTTPS repository URL without credentials"), baseBranch: z.string().trim().min(1).max(255).default("main") }).strict().optional(),
  uiReviewProjects: uiReviewProjectsSchema.optional(),
  suiteInventory: z.object({ productId: z.uuid(), manifestPath: registryPath.default(".bugspray/suites.json"), planningPolicy: suitePlanningPolicySchema.optional(), automaticPrEnabled: z.boolean().default(false),
    automaticPrPolicy: registeredSuitesPolicySchema.optional(), recordsPilotEnabled: z.boolean().optional(), hostedAiEnabled: z.boolean().default(false),
    // Further repositories on the same GitHub installation, each with its own product, manifest and policies.
    repositories: suiteRepositoriesSchema.optional() }).strict().optional(),
  integrationBroker: z.discriminatedUnion("mode", [
    z.object({ mode: z.literal("direct") }).strict(),
    z.object({
      mode: z.literal("broker"),
      serviceName: z.string().regex(resourcePattern),
      publicUrl: z.string(),
      publicJwk: z.string()
    }).strict()
  ]),
  humanAccess: z.discriminatedUnion("mode", [
    z.object({ mode: z.literal("password") }).strict(),
    z.object({
      mode: z.literal("cloudflare-access"),
      teamDomain: z.string(),
      audience: z.string(),
      applicationId: z.string().regex(cloudflareResourceIdPattern).optional(),
      humanPolicyId: z.string().regex(cloudflareResourceIdPattern).optional(),
      serviceTokenId: z.string().regex(cloudflareResourceIdPattern).optional(),
      servicePolicyId: z.string().regex(cloudflareResourceIdPattern).optional(),
      releaseVerification: z.object({ serviceTokenId: z.string().regex(cloudflareResourceIdPattern), servicePolicyId: z.string().regex(cloudflareResourceIdPattern) }).strict().optional(),
      mcpPublicAccess: mcpPublicAccessSchema.optional()
    }).strict()
  ])
}).strict();

type TenantManifest = z.infer<typeof manifestSchema>;

const [command, ...rawArgs] = process.argv.slice(2);
const args = rawArgs[0] === "--" ? rawArgs.slice(1) : rawArgs;

try {
  switch (command) {
    case "create":
      createTenant(args);
      break;
    case "provision":
      provisionTenant(requiredArg(args, 0, "tenant id"));
      break;
    case "access":
      configureAccess(
        requiredArg(args, 0, "tenant id"),
        requiredArg(args, 1, "Cloudflare Access team domain"),
        requiredArg(args, 2, "Cloudflare Access audience"),
        {
          applicationId: optionalArg(args, 3),
          humanPolicyId: optionalArg(args, 4),
          serviceTokenId: optionalArg(args, 5),
          servicePolicyId: optionalArg(args, 6),
          mcpPublicAccess: parseMcpPublicAccess(optionalArg(args, 7))
        }
      );
      break;
    case "broker":
      configureBroker(
        requiredArg(args, 0, "tenant id"),
        requiredArg(args, 1, "broker manifest")
      );
      break;
    case "release-check": {
      const manifest = readManifest(requiredArg(args, 0, "tenant id"), true);
      assertTenantReleaseEligible(manifest, args.includes("--migration-only"));
      console.log(`${manifest.id} passed ${args.includes("--migration-only") ? "migration" : "ordinary"} release policy checks; live acceptance is separate.`);
      break;
    }
    case "config":
      console.log(renderConfig(readManifest(requiredArg(args, 0, "tenant id"), true)));
      break;
    case "secrets":
      configureSecrets(requiredArg(args, 0, "tenant id"));
      break;
    case "migrate":
      migrateTenant(requiredArg(args, 0, "tenant id"));
      break;
    case "check":
      checkTenant(requiredArg(args, 0, "tenant id"));
      break;
    case "verify":
      await verifyTenant(requiredArg(args, 0, "tenant id"));
      break;
    case "backup":
      backupTenant(requiredArg(args, 0, "tenant id"), requiredArg(args, 1, "backup directory"));
      break;
    case "decrypt-backup":
      decryptBackup(requiredArg(args, 0, "encrypted backup"), requiredArg(args, 1, "output SQL file"));
      break;
    case "suspend":
      setTenantSuspension(requiredArg(args, 0, "tenant id"), true);
      break;
    case "resume":
      setTenantSuspension(requiredArg(args, 0, "tenant id"), false);
      break;
    default:
      usage();
      process.exitCode = 1;
  }
} catch (error) {
  reportCommandFailure(error);
}

function usage() {
  console.error(`Usage:
  pnpm exec tsx scripts/tenant.ts release-check <id> [--migration-only]
  pnpm tenant:create -- <id> <name> <hostname> <cloudflare-account-id> [canary|production]
  pnpm tenant:provision -- <id>
  pnpm tenant:access -- <id> <https://team.cloudflareaccess.com> <audience> [application-id] [human-policy-id] [service-token-id] [service-policy-id]
  pnpm tenant:broker -- <id> <broker-manifest>
  pnpm tenant:config -- <id>
  pnpm tenant:secrets -- <id>
  pnpm tenant:migrate -- <id>
  pnpm tenant:check -- <id>
  pnpm tenant:verify -- <id>
  pnpm tenant:backup -- <id> <backup-directory>
  pnpm tenant:decrypt-backup -- <encrypted-backup> <output-sql>
  pnpm tenant:suspend -- <id>
  pnpm tenant:resume -- <id>`);
}

function createTenant(values: string[]) {
  const id = requiredArg(values, 0, "tenant id");
  const name = requiredArg(values, 1, "tenant name");
  const hostname = requiredArg(values, 2, "tenant hostname").toLowerCase();
  const accountId = requiredArg(values, 3, "Cloudflare account id");
  const deploymentTier = values[4]?.trim() || "production";
  if (!(deploymentTier === "canary" || deploymentTier === "production")) {
    throw new Error("Tenant deployment tier must be canary or production.");
  }
  const file = manifestPath(id);
  let manifest: TenantManifest;
  try {
    manifest = readManifest(id, false);
    if (
      manifest.name !== name || new URL(manifest.publicUrl).hostname !== hostname || manifest.accountId !== accountId ||
      manifest.deploymentTier !== deploymentTier
    ) {
      throw new Error(`Tenant ${id} already exists with different identity values.`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    manifest = parseManifest({
      id,
      name,
      accountId,
      publicUrl: `https://${hostname}`,
      workerName: `bugspray-${id}`,
      databaseName: `bugspray-${id}`,
      databaseId: null,
      artifactsBucket: `bugspray-${id}-artifacts`,
      reproQueue: `bugspray-${id}-repro`,
      slackQueue: `bugspray-${id}-slack`,
      deploymentTier,
      resourceClaims: { artifactsBucket: false, reproQueue: false, slackQueue: false },
      migrationExceptions: { directIntegrations: false, passwordAuth: false },
      acceptLegacyRunnerCallbacks: false,
      integrationBroker: {
        mode: "broker",
        serviceName: "bugspray-integrations",
        publicUrl: "https://integrations.example.invalid",
        publicJwk: ""
      },
      humanAccess: { mode: "cloudflare-access", teamDomain: "", audience: "" }
    }, false);
    writeJson(file, manifest);
    console.log(`Created ${path.relative(rootDir, file)}.`);
  }
  provisionTenant(manifest.id);
  console.log(`Next: configure Cloudflare Access for ${manifest.publicUrl}, then run tenant:access and tenant:broker.`);
}

function configureBroker(id: string, brokerManifestFile: string) {
  const manifest = readManifest(id, false);
  let brokerManifest: { accountId?: unknown; publicJwk?: unknown; publicUrl?: unknown; workerName?: unknown };
  try {
    brokerManifest = JSON.parse(readFileSync(path.resolve(brokerManifestFile), "utf8")) as typeof brokerManifest;
  } catch {
    throw new Error("The broker manifest must contain valid JSON.");
  }
  if (
    typeof brokerManifest.accountId !== "string" || typeof brokerManifest.workerName !== "string" || typeof brokerManifest.publicUrl !== "string" ||
    typeof brokerManifest.publicJwk !== "string"
  ) {
    throw new Error("The broker manifest must contain accountId, workerName, publicUrl, and publicJwk values.");
  }
  if (brokerManifest.accountId !== manifest.accountId) {
    throw new Error("Tenant and integration broker Workers must use the same Cloudflare account for the service binding.");
  }
  manifest.integrationBroker = {
    mode: "broker",
    serviceName: brokerManifest.workerName,
    publicUrl: brokerManifest.publicUrl,
    publicJwk: brokerManifest.publicJwk
  };
  const validated = parseManifest(manifest, false);
  writeJson(manifestPath(id), validated);
  console.log(`Integration broker metadata saved for ${id}.`);
  if (validated.databaseId && accessReady(validated) && brokerReady(validated)) console.log(renderConfig(validated));
}

function configureAccess(
  id: string,
  teamDomain: string,
  audience: string,
  resources: TenantAccessResources
) {
  const manifest = readManifest(id, false);
  const existing = manifest.humanAccess.mode === "cloudflare-access" ? manifest.humanAccess : undefined;
  manifest.humanAccess = {
    mode: "cloudflare-access",
    teamDomain,
    audience,
    applicationId: resources.applicationId || existing?.applicationId,
    humanPolicyId: resources.humanPolicyId || existing?.humanPolicyId,
    serviceTokenId: resources.serviceTokenId || existing?.serviceTokenId,
    servicePolicyId: resources.servicePolicyId || existing?.servicePolicyId,
    mcpPublicAccess: {
      ...existing?.mcpPublicAccess,
      ...resources.mcpPublicAccess
    }
  };
  const validated = parseManifest(manifest, false);
  writeJson(manifestPath(id), validated);
  console.log(`Cloudflare Access metadata saved for ${id}.`);
  if (validated.databaseId && accessReady(validated) && brokerReady(validated)) console.log(renderConfig(validated));
}

function provisionTenant(id: string) {
  const manifest = readManifest(id, false);
  const bootstrapConfig = writeBootstrapConfig(manifest);
  const database = wranglerJson(
    ["d1", "info", manifest.databaseName, "--json", "--config", bootstrapConfig],
    true
  );
  if (database && !manifest.databaseId) {
    throw new Error(`D1 database ${manifest.databaseName} already exists but is not claimed by this tenant manifest.`);
  }
  if (!database && manifest.databaseId) {
    throw new Error(`Claimed D1 database ${manifest.databaseName} could not be found; refusing to create a replacement.`);
  }
  if (!database) {
    wrangler(["d1", "create", manifest.databaseName, "--config", bootstrapConfig]);
  }
  const resolvedDatabase = database || wranglerJson([
    "d1", "info", manifest.databaseName, "--json", "--config", bootstrapConfig
  ]);
  if (!resolvedDatabase) throw new Error(`D1 database ${manifest.databaseName} could not be resolved after creation.`);
  const databaseId = String(resolvedDatabase.uuid || "");
  if (!uuidPattern.test(databaseId)) throw new Error(`Wrangler returned an invalid D1 ID for ${manifest.databaseName}.`);
  if (manifest.databaseId && manifest.databaseId !== databaseId) {
    throw new Error(`Manifest D1 ID ${manifest.databaseId} does not match Cloudflare D1 ${databaseId}.`);
  }
  manifest.databaseId = databaseId;
  writeJson(manifestPath(id), manifest);

  const bucketExists = wranglerOk(["r2", "bucket", "info", manifest.artifactsBucket, "--json", "--config", bootstrapConfig]);
  if (bucketExists && !manifest.resourceClaims.artifactsBucket) {
    throw new Error(`R2 bucket ${manifest.artifactsBucket} already exists but is not claimed by this tenant manifest.`);
  }
  if (!bucketExists && manifest.resourceClaims.artifactsBucket) {
    throw new Error(`Claimed R2 bucket ${manifest.artifactsBucket} could not be found; refusing to create a replacement.`);
  }
  if (!bucketExists) {
    wrangler(["r2", "bucket", "create", manifest.artifactsBucket, "--config", bootstrapConfig]);
    manifest.resourceClaims.artifactsBucket = true;
    writeJson(manifestPath(id), manifest);
  }
  for (const resource of ["reproQueue", "slackQueue"] as const) {
    const queue = manifest[resource];
    const queueExists = wranglerOk(["queues", "info", queue, "--config", bootstrapConfig]);
    if (queueExists && !manifest.resourceClaims[resource]) {
      throw new Error(`Queue ${queue} already exists but is not claimed by this tenant manifest.`);
    }
    if (!queueExists && manifest.resourceClaims[resource]) {
      throw new Error(`Claimed Queue ${queue} could not be found; refusing to create a replacement.`);
    }
    if (!queueExists) {
      wrangler(["queues", "create", queue, "--config", bootstrapConfig]);
      manifest.resourceClaims[resource] = true;
      writeJson(manifestPath(id), manifest);
    }
  }

  writeJson(manifestPath(id), manifest);
  console.log(`Verified or provisioned the isolated D1, R2, and Queue resources for ${id}. No existing resource was deleted.`);
  if (accessReady(manifest) && brokerReady(manifest)) console.log(renderConfig(parseManifest(manifest, true)));
}

function configureSecrets(id: string) {
  const manifest = readManifest(id, true);
  const config = renderConfig(manifest);
  const names = ["BUGSPRAY_DATA_KEY", "QA_SUITE_TOKEN"];
  if (manifest.humanAccess.mode === "password") names.push("BUGSPRAY_ADMIN_PASSWORD");
  else names.push("BUGSPRAY_BOOTSTRAP_OWNER_EMAIL", "CF_ACCESS_CLIENT_ID", "CF_ACCESS_CLIENT_SECRET");
  for (const name of names) {
    console.log(`Enter the unique ${name} value for ${id} in Wrangler's secure prompt.`);
    wrangler(["secret", "put", name, "--config", config]);
  }
}

function migrateTenant(id: string) {
  const config = renderConfig(readManifest(id, true));
  wrangler(["d1", "migrations", "apply", "DB", "--remote", "--config", config]);
}

function checkTenant(id: string) {
  const config = renderConfig(readManifest(id, true));
  pnpm(["build"]);
  wrangler(["deploy", "--dry-run", "--config", config]);
}

async function verifyTenant(id: string) {
  const manifest = readManifest(id, true);
  const expectedRelease = currentReleaseSha();
  const accessClientId = process.env.CF_ACCESS_CLIENT_ID?.trim() || "";
  const accessClientSecret = process.env.CF_ACCESS_CLIENT_SECRET?.trim() || "";
  if (Boolean(accessClientId) !== Boolean(accessClientSecret)) {
    throw new Error("CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET must be provided together for verification.");
  }
  const response = await fetch(`${manifest.publicUrl}/api/health`, {
    headers: accessClientId ? {
      "User-Agent": "Bugspray-CI/1.0",
      "Accept": "application/json",
      "CF-Access-Client-Id": accessClientId,
      "CF-Access-Client-Secret": accessClientSecret
    } : undefined,
    redirect: "manual",
    signal: AbortSignal.timeout(15_000)
  });
  const body = await response.json().catch(() => null) as { ok?: unknown; releaseSha?: unknown; tenantId?: unknown } | null;
  if (
    !response.ok || !body || body.ok !== true || body.tenantId !== id || body.releaseSha !== expectedRelease ||
    response.headers.get("x-bugspray-tenant") !== id
  ) {
    throw new Error(`Tenant verification failed for ${id}: ${response.status} ${JSON.stringify(body)}`);
  }
  console.log(`${id} is healthy at ${manifest.publicUrl}, returned the expected tenant identity, and is running ${expectedRelease}.`);
}

function backupTenant(id: string, destination: string) {
  const manifest = readManifest(id, true);
  const backupKey = readBackupKey();
  const timestamp = new Date().toISOString().replaceAll(":", "-");
  const backupRoot = path.resolve(destination);
  const relativeToRepository = path.relative(rootDir, backupRoot);
  if (!relativeToRepository.startsWith("..") && !path.isAbsolute(relativeToRepository)) {
    throw new Error("Backups must be written outside the repository to dedicated encrypted storage.");
  }
  const directory = path.join(backupRoot, id, timestamp);
  if (existsSync(directory)) throw new Error(`Backup destination already exists: ${directory}`);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
  const databaseFile = path.join(directory, "d1.sql");
  const encryptedFile = `${databaseFile}.enc`;
  const config = renderConfig(manifest);
  try {
    wrangler(["d1", "export", "DB", "--remote", "--skip-confirmation", "--output", databaseFile, "--config", config]);
    chmodSync(databaseFile, 0o600);
    writeFileSync(encryptedFile, encryptBackupBytes(readFileSync(databaseFile), backupKey), { flag: "wx", mode: 0o600 });
  } finally {
    if (existsSync(databaseFile)) unlinkSync(databaseFile);
  }
  writeJson(path.join(directory, "backup.json"), {
    algorithm: "AES-256-GCM",
    artifactsBucket: manifest.artifactsBucket,
    createdAt: new Date().toISOString(),
    databaseId: manifest.databaseId,
    databaseName: manifest.databaseName,
    file: path.basename(encryptedFile),
    releaseSha: currentReleaseSha(),
    tenantId: manifest.id,
    warning: "Preserve BUGSPRAY_BACKUP_KEY and the tenant data key in separate managed secret storage. Back up the private R2 bucket through the configured provider policy."
  });
  chmodSync(path.join(directory, "backup.json"), 0o600);
  console.log(`Saved an authenticated encrypted D1 export for ${id} under ${directory}.`);
}

function decryptBackup(source: string, output: string) {
  const destination = path.resolve(output);
  if (existsSync(destination)) throw new Error(`Refusing to overwrite ${destination}.`);
  const plaintext = decryptBackupBytes(readFileSync(path.resolve(source)), readBackupKey());
  writeFileSync(destination, plaintext, { flag: "wx", mode: 0o600 });
  console.log(`Decrypted the D1 export to ${destination}. Restore it only into a newly provisioned non-production database.`);
}

function setTenantSuspension(id: string, suspended: boolean) {
  const manifest = readManifest(id, true);
  const config = renderConfig(manifest);
  if (!suspended && manifest.integrationBroker.mode === "broker") setBrokerTenantActive(id, true);
  putWranglerSecret(rootDir, childEnvironment(), config, "BUGSPRAY_SUSPENDED", suspended ? "1" : "0");
  if (suspended && manifest.integrationBroker.mode === "broker") setBrokerTenantActive(id, false);
  console.log(`${id} is ${suspended ? "suspended" : "active"}. No tenant data or encryption key was deleted.`);
}

function setBrokerTenantActive(id: string, active: boolean) {
  run("pnpm", ["exec", "tsx", "scripts/broker.ts", active ? "resume-tenant" : "suspend-tenant", id]);
}

function renderConfig(manifest: TenantManifest) {
  if (!manifest.databaseId) throw new Error(`Provision ${manifest.id} before rendering its Wrangler config.`);
  const config = {
    $schema: "../../node_modules/wrangler/config-schema.json",
    name: manifest.workerName,
    account_id: manifest.accountId,
    main: "../../cloudflare/worker.ts",
    compatibility_date: "2026-07-13",
    compatibility_flags: ["nodejs_compat", "enable_nodejs_http_server_modules"],
    workers_dev: false,
    preview_urls: false,
    observability: {
      enabled: true,
      logs: {
        enabled: true,
        head_sampling_rate: 1,
        invocation_logs: false
      },
      traces: {
        enabled: false
      }
    },
    routes: [{ pattern: new URL(manifest.publicUrl).hostname, custom_domain: true }],
    assets: {
      directory: "../../dist/web",
      binding: "ASSETS",
      not_found_handling: "single-page-application",
      run_worker_first: true
    },
    containers: [{
      class_name: "BugsprayContainer",
      // BUGSPRAY_CONTAINER_IMAGE selects a prebuilt per-SHA registry image (scripts/release-image.ts).
      image: renderedContainerImage(manifest.accountId, currentReleaseSha()),
      instance_type: { vcpu: 2, memory_mib: 6144, disk_mb: 12_000 },
      rollout_active_grace_period: RUNNER_TOKEN_TTL_SECONDS,
      max_instances: RUNNER_ACTIVE_LIMIT + 1
    }],
    durable_objects: { bindings: [{ name: "REPRO_CONTAINER", class_name: "BugsprayContainer" }] },
    ...(manifest.integrationBroker.mode === "broker" ? {
      services: [{ binding: "INTEGRATION_BROKER", service: manifest.integrationBroker.serviceName }]
    } : {}),
    d1_databases: [{
      binding: "DB",
      database_name: manifest.databaseName,
      database_id: manifest.databaseId,
      migrations_dir: "../../migrations"
    }],
    r2_buckets: [{ binding: "ARTIFACTS", bucket_name: manifest.artifactsBucket }],
    // Workers AI serves suite planning (hostedAiEnabled) and the "Bugspray / AI review" of every automatic-PR
    // tenant. The binding alone runs nothing: suite planning still needs its own opt-in var, and the review
    // its repository's merge risk settings. Pre-PR UI review uses it for configured Clef rules and for any project whose rules come from a manifest (which may hold judge rules).
    ...(manifest.suiteInventory?.hostedAiEnabled || manifest.suiteInventory?.automaticPrEnabled ||
      manifest.uiReviewProjects?.some(project => project.manifests || project.rules?.some(rule => rule.method === "judge"))
      ? { ai: { binding: "AI" } } : {}),
    queues: {
      producers: [{ binding: "REPRO_QUEUE", queue: manifest.reproQueue }, { binding: "SLACK_ACTION_QUEUE", queue: manifest.slackQueue }],
      consumers: [{
        queue: manifest.reproQueue,
        max_batch_size: 5,
        max_batch_timeout: 5,
        max_retries: 2,
        // One consumer invocation per slot the pool can admit. Sized to RUNNER_ACTIVE_LIMIT
        // rather than to max_instances: the extra instance is rollout headroom, not a work slot,
        // and an invocation beyond the admission limit could only ever defer its batch.
        max_concurrency: RUNNER_ACTIVE_LIMIT
      }, {
        queue: manifest.slackQueue,
        max_batch_size: 1,
        max_batch_timeout: 1,
        max_retries: 2,
        max_concurrency: 4
      }]
    },
    triggers: { crons: ["*/5 * * * *"] },
    migrations: [{ tag: "v1", new_sqlite_classes: ["BugsprayContainer"] }],
    vars: {
      BUGSPRAY_ENFORCE_PUBLIC_ORIGIN: "1",
      BUGSPRAY_ENABLE_SURFACE_COVERAGE: manifest.surfaceCoverageEnabled ? "1" : "0",
      ...(manifest.mcpActivityEnabled ? { BUGSPRAY_ENABLE_MCP_ACTIVITY: "1" } : {}),
      BUGSPRAY_DRAFT_RECOVERY_BLOCKS_DISCOVERY: manifest.draftRecoveryBlocksDiscovery ? "1" : "0",
      BUGSPRAY_HUMAN_AUTH_MODE: manifest.humanAccess.mode,
      BUGSPRAY_RELEASE_SHA: currentReleaseSha(),
      ...(manifest.uiReviewProjects ? { BUGSPRAY_UI_REVIEW_PROJECTS: JSON.stringify(manifest.uiReviewProjects) } : {}),
      ...(manifest.fixAgent ? { BUGSPRAY_FIX_AGENT: manifest.fixAgent.provider,
        BUGSPRAY_FIX_REPOSITORY: manifest.fixAgent.repository, BUGSPRAY_FIX_BASE_BRANCH: manifest.fixAgent.baseBranch } : {}),
      ...(manifest.slackAgentEventsUrl ? { BUGSPRAY_SLACK_AGENT_EVENTS_URL: manifest.slackAgentEventsUrl } : {}),
      ...(manifest.suiteInventory ? { BUGSPRAY_SUITE_PRODUCT_ID: manifest.suiteInventory.productId, BUGSPRAY_SUITE_MANIFEST_PATH: manifest.suiteInventory.manifestPath } : {}),
      ...(manifest.suiteInventory?.planningPolicy ? { BUGSPRAY_SUITE_PLANNING_POLICY: JSON.stringify(manifest.suiteInventory.planningPolicy) } : {}),
      ...(manifest.suiteInventory?.automaticPrEnabled ? { BUGSPRAY_AUTOMATIC_PR_ENABLED: "1" } : {}),
      ...(manifest.suiteInventory?.automaticPrPolicy ? { BUGSPRAY_AUTOMATIC_PR_POLICY: JSON.stringify(manifest.suiteInventory.automaticPrPolicy) } : {}),
      ...(manifest.suiteInventory?.recordsPilotEnabled ? { BUGSPRAY_ENABLE_RECORDS_PILOT: "1" } : {}),
      ...(manifest.suiteInventory?.repositories?.length ? { BUGSPRAY_SUITE_REPOSITORIES: JSON.stringify(manifest.suiteInventory.repositories) } : {}),
      ...(manifest.suiteInventory?.hostedAiEnabled ? { BUGSPRAY_SUITE_HOSTED_AI_ENABLED: "1" } : {}),
      ...(manifest.acceptLegacyRunnerCallbacks ? { BUGSPRAY_ACCEPT_LEGACY_RUNNER_CALLBACKS: "1" } : {}),
      BUGSPRAY_TENANT_ID: manifest.id,
      BUGSPRAY_TENANT_NAME: manifest.name,
      QA_SUITE_PUBLIC_URL: manifest.publicUrl,
      ...(manifest.integrationBroker.mode === "broker" ? {
        BUGSPRAY_BROKER_PUBLIC_JWK: manifest.integrationBroker.publicJwk,
        BUGSPRAY_BROKER_PUBLIC_URL: manifest.integrationBroker.publicUrl
      } : {}),
      ...(manifest.humanAccess.mode === "cloudflare-access" ? {
        BUGSPRAY_ACCESS_TEAM_DOMAIN: manifest.humanAccess.teamDomain,
        BUGSPRAY_ACCESS_AUD: manifest.humanAccess.audience
      } : {})
    }
  };
  const output = generatedConfigPath(manifest.id);
  writeJson(output, config);
  return output;
}

function writeBootstrapConfig(manifest: TenantManifest) {
  const output = path.join(rootDir, ".wrangler", "tenants", `${manifest.id}.bootstrap.json`);
  writeJson(output, {
    name: manifest.workerName,
    account_id: manifest.accountId,
    main: "../../cloudflare/worker.ts",
    compatibility_date: "2026-07-13"
  });
  return output;
}

function readManifest(id: string, deployable: boolean) {
  if (!slugPattern.test(id)) throw new Error("Tenant id must be a lowercase slug between 3 and 40 characters.");
  return parseManifest(JSON.parse(readFileSync(manifestPath(id), "utf8")), deployable);
}

function parseManifest(value: unknown, deployable: boolean) {
  const parsed = manifestSchema.safeParse(value);
  if (!parsed.success) {
    throw new Error(parsed.error.issues.map((issue) => `${issue.path.join(".") || "manifest"}: ${issue.message}`).join("\n"));
  }
  const planning = parsed.data.suiteInventory?.planningPolicy;
  if (parsed.data.slackQueue === parsed.data.reproQueue) throw new Error("Slack actions require a distinct queue from runner and PR work.");
  if (planning && (planning.scope.workspaceId !== parsed.data.id || planning.scope.productId !== parsed.data.suiteInventory!.productId || Buffer.byteLength(JSON.stringify(planning)) > 16 * 1024)) {
    throw new Error("Planning policy must match this tenant/product and fit the 16 KiB planning-policy budget.");
  }
  const automatic = parsed.data.suiteInventory?.automaticPrPolicy;
  if (automatic && (automatic.scope.workspaceId !== parsed.data.id || automatic.scope.productId !== parsed.data.suiteInventory!.productId || Buffer.byteLength(JSON.stringify(automatic)) > 8 * 1024 ||
      (planning && planning.scope.repository !== automatic.scope.repository))) {
    throw new Error("Automatic PR policy must match this tenant/product/planning repository and fit the 8 KiB policy budget.");
  }
  const repositories = parsed.data.suiteInventory?.repositories ?? [];
  const primary = automatic?.repositoryId, primaryRepository = automatic?.scope.repository ?? planning?.scope.repository;
  for (const [index, repository] of repositories.entries()) {
    if (repository.automaticPrPolicy.scope.workspaceId !== parsed.data.id || repository.automaticPrPolicy.repositoryId === primary || repository.automaticPrPolicy.scope.repository === primaryRepository) {
      throw new Error(`suiteInventory.repositories.${index} must belong to this tenant and differ from the Settings repository.`);
    }
  }
  // One Worker variable carries the whole list; Cloudflare caps a variable at 5 KB.
  if (Buffer.byteLength(JSON.stringify(repositories)) > 5 * 1024) throw new Error("suiteInventory.repositories must fit the 5 KiB variable budget.");
  if (repositories.length && !parsed.data.suiteInventory!.automaticPrEnabled) throw new Error("suiteInventory.repositories needs automaticPrEnabled.");
  if (deployable && !parsed.data.databaseId) throw new Error(`Provision ${parsed.data.id} before deploying it.`);
  if (deployable && (!parsed.data.resourceClaims.artifactsBucket || !parsed.data.resourceClaims.reproQueue || !parsed.data.resourceClaims.slackQueue)) {
    throw new Error(`Provision and claim every isolated resource for ${parsed.data.id} before deploying it.`);
  }
  if (deployable && !accessReady(parsed.data)) {
    throw new Error(`Configure Cloudflare Access metadata for ${parsed.data.id} before deploying it.`);
  }
  if (deployable && !brokerReady(parsed.data)) {
    throw new Error(`Configure integration broker metadata for ${parsed.data.id} before deploying it.`);
  }
  if (deployable && parsed.data.humanAccess.mode === "password" && !parsed.data.migrationExceptions.passwordAuth) {
    throw new Error(`Password authentication is allowed only as an explicitly reviewed migration exception for ${parsed.data.id}.`);
  }
  if (deployable && parsed.data.integrationBroker.mode === "direct" && !parsed.data.migrationExceptions.directIntegrations) {
    throw new Error(`Direct provider credentials are allowed only as an explicitly reviewed migration exception for ${parsed.data.id}.`);
  }
  return parsed.data;
}

function accessReady(manifest: TenantManifest) {
  if (manifest.humanAccess.mode === "password") return true;
  try {
    const team = new URL(manifest.humanAccess.teamDomain);
    return team.protocol === "https:" && team.origin === manifest.humanAccess.teamDomain && !team.port &&
      team.hostname.endsWith(".cloudflareaccess.com") && Boolean(manifest.humanAccess.audience.trim()) &&
      ["metadata", "registration", "token", "transport"].every((key) => {
        const claim = manifest.humanAccess.mode === "cloudflare-access"
          ? manifest.humanAccess.mcpPublicAccess?.[key as keyof typeof manifest.humanAccess.mcpPublicAccess]
          : undefined;
        return Boolean(claim?.applicationId && claim.policyId);
      });
  } catch {
    return false;
  }
}

function brokerReady(manifest: TenantManifest) {
  if (manifest.integrationBroker.mode === "direct") return true;
  try {
    const url = new URL(manifest.integrationBroker.publicUrl);
    const jwk = JSON.parse(manifest.integrationBroker.publicJwk) as Record<string, unknown>;
    return url.protocol === "https:" && url.origin === manifest.integrationBroker.publicUrl && !url.port &&
      jwk.kty === "EC" && jwk.crv === "P-256" && typeof jwk.x === "string" && typeof jwk.y === "string" && !jwk.d;
  } catch {
    return false;
  }
}

function manifestPath(id: string) {
  if (!slugPattern.test(id)) throw new Error("Tenant id must be a lowercase slug between 3 and 40 characters.");
  return tenantManifestPath(id);
}

function generatedConfigPath(id: string) {
  return path.join(rootDir, ".wrangler", "tenants", `${id}.json`);
}

function writeJson(file: string, value: unknown) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { flag: "w" });
}

function requiredArg(values: string[], index: number, name: string) {
  const value = values[index]?.trim();
  if (!value) throw new Error(`Missing ${name}.`);
  return value;
}

function optionalArg(values: string[], index: number) {
  return values[index]?.trim() || undefined;
}

function parseMcpPublicAccess(value: string | undefined) {
  if (!value) return undefined;
  try {
    return mcpPublicAccessSchema.parse(JSON.parse(value));
  } catch (error) {
    throw new Error(`MCP public Access claims must be valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function readBackupKey() {
  return parseBackupKey(process.env.BUGSPRAY_BACKUP_KEY?.trim() || "");
}

function wrangler(args: string[]) {
  run("pnpm", ["exec", "wrangler", ...args]);
}

function wranglerOk(args: string[]) {
  return run("pnpm", ["exec", "wrangler", ...args], true).status === 0;
}

function wranglerJson(args: string[], optional = false): Record<string, unknown> | null {
  const result = run("pnpm", ["exec", "wrangler", ...args], optional, true);
  if (result.status !== 0) return null;
  try {
    return JSON.parse(result.stdout || "") as Record<string, unknown>;
  } catch {
    throw new Error(`Wrangler did not return valid JSON for ${args.slice(0, 3).join(" ")}.`);
  }
}

function pnpm(args: string[]) {
  run("pnpm", args);
}

function run(command: string, args: string[], allowFailure = false, capture = false) {
  const executable = process.platform === "win32" ? `${command}.cmd` : command;
  const result = spawnSync(executable, args, {
    cwd: rootDir,
    encoding: "utf8",
    env: childEnvironment(),
    stdio: capture ? "pipe" : allowFailure ? "ignore" : "inherit"
  });
  if (result.error) throw result.error;
  if (!allowFailure && result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed with exit code ${result.status}.`);
  return result;
}

function childEnvironment() {
  return cleanTenantEnvironment();
}
