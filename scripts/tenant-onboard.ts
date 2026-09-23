import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  CloudflareAccessApi,
  mcpPublicAccessApplications,
  mcpPublicAccessPolicy,
  type AccessApplication,
  type McpPublicAccessClaim,
  type McpPublicAccessKey,
  type TenantAccessResources,
  type ServiceTokenCredentials
} from "./cloudflare-access.js";
import {
  readTenantSecretBundle,
  tenantSecretBundleFile,
  tenantSecretBundleSchema,
  type TenantSecretBundle,
  writeTenantSecretBundle
} from "./tenant-secret-store.js";

const root = path.resolve(import.meta.dirname, "..");
const brokerManifestFile = path.join(root, "broker", "manifest.json");
const sensitiveEnvironment = [
  "BUGSPRAY_ADMIN_PASSWORD",
  "BUGSPRAY_BACKUP_KEY",
  "BUGSPRAY_BROKER_SIGNING_JWK",
  "BUGSPRAY_BROKER_TOKEN",
  "BUGSPRAY_DATA_KEY",
  "BUGSPRAY_CURSOR_API_KEY",
  "BUGSPRAY_GITHUB_APP_PRIVATE_KEY",
  "BUGSPRAY_GITHUB_WEBHOOK_SECRET",
  "BUGSPRAY_SLACK_CLIENT_SECRET",
  "CF_ACCESS_CLIENT_ID",
  "CF_ACCESS_CLIENT_SECRET",
  "QA_SUITE_TOKEN"
];
const workerSecretNames = [
  "BUGSPRAY_DATA_KEY",
  "QA_SUITE_TOKEN",
  "BUGSPRAY_BOOTSTRAP_OWNER_EMAIL",
  "CF_ACCESS_CLIENT_ID",
  "CF_ACCESS_CLIENT_SECRET"
] as const;
const slugPattern = /^[a-z][a-z0-9-]{1,38}[a-z0-9]$/;
const domainPattern = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

type PrepareArgs = {
  mode: "prepare";
  id: string;
  name: string;
  hostname: string;
  tier: "canary" | "production";
  ownerEmail: string;
  allowedEmails: string[];
  allowedDomains: string[];
};

type DeployArgs = {
  mode: "deploy";
  id: string;
  backupDir: string;
  canaryId?: string;
  releaseArgs: string[];
};

type TenantManifest = {
  deploymentTier: "canary" | "production";
  humanAccess: {
    mode: "cloudflare-access" | "password";
    teamDomain?: string;
    audience?: string;
  } & TenantAccessResources;
};

export function parseOnboardArgs(processArgs: string[]): PrepareArgs | DeployArgs {
  const args = processArgs[0] === "--" ? processArgs.slice(1) : processArgs;
  const id = args[0]?.trim();
  if (!id || id.startsWith("--")) throw new Error("A tenant id is required.");
  if (!slugPattern.test(id)) throw new Error("Tenant id must be a lowercase slug between 3 and 40 characters.");
  if (args.includes("--deploy")) {
    let backupDir = "";
    let canaryId: string | undefined;
    for (let index = 1; index < args.length; index += 1) {
      const value = args[index];
      if (value === "--deploy") continue;
      if (value === "--backup-dir" || value === "--canary") {
        const option = args[index + 1]?.trim();
        if (!option || option.startsWith("--")) throw new Error(`${value} requires a value.`);
        if (value === "--backup-dir") {
          if (backupDir) throw new Error("--backup-dir may be provided only once.");
          backupDir = option;
        } else {
          if (canaryId) throw new Error("--canary may be provided only once.");
          canaryId = option;
        }
        index += 1;
        continue;
      }
      throw new Error(`Unknown tenant:onboard deploy option: ${value}`);
    }
    if (!backupDir) throw new Error("Tenant deployment requires --backup-dir.");
    return { mode: "deploy", id, backupDir, canaryId, releaseArgs: args };
  }

  const name = args[1]?.trim();
  const hostname = args[2]?.trim().toLowerCase();
  if (!name || !hostname) throw new Error(prepareUsage());
  let tier: "canary" | "production" = "production";
  let tierProvided = false;
  let ownerEmail = "";
  const allowedEmails: string[] = [];
  const allowedDomains: string[] = [];
  for (let index = 3; index < args.length; index += 1) {
    const value = args[index];
    if (value === "canary" || value === "production") {
      if (tierProvided) throw new Error("Tenant deployment tier may be provided only once.");
      tier = value;
      tierProvided = true;
      continue;
    }
    if (value === "--owner" || value === "--allow-email" || value === "--allow-domain") {
      const option = args[index + 1]?.trim();
      if (!option || option.startsWith("--")) throw new Error(`${value} requires a value.`);
      if (value === "--owner") {
        if (ownerEmail) throw new Error("--owner may be provided only once.");
        ownerEmail = normalizeEmail(option, "owner email");
      } else if (value === "--allow-email") {
        allowedEmails.push(normalizeEmail(option, "allowed email"));
      } else {
        allowedDomains.push(normalizeDomain(option));
      }
      index += 1;
      continue;
    }
    throw new Error(`Unknown tenant:onboard prepare option: ${value}. ${prepareUsage()}`);
  }
  if (!ownerEmail) throw new Error(`Tenant onboarding requires --owner. ${prepareUsage()}`);
  return {
    mode: "prepare",
    id,
    name,
    hostname,
    tier,
    ownerEmail,
    allowedEmails: unique(allowedEmails.filter((email) => email !== ownerEmail)),
    allowedDomains: unique(allowedDomains)
  };
}

export function missingSecrets(required: readonly string[], existing: Set<string>) {
  return required.filter((name) => !existing.has(name));
}

export function provisioningSecretNames(existing: Set<string> | null) {
  return existing || new Set<string>();
}

export function nextDeployCommand(id: string, tier: "canary" | "production") {
  const canary = tier === "production" ? " --canary canary" : "";
  return `pnpm tenant:onboard -- ${id} --deploy --backup-dir /secure/bugspray-backups${canary}`;
}

export function buildHumanPolicy(args: Pick<PrepareArgs, "id" | "ownerEmail" | "allowedEmails" | "allowedDomains">) {
  return {
    name: `Bugspray ${args.id} people`,
    decision: "allow",
    precedence: 1,
    include: [
      { email: { email: args.ownerEmail } },
      ...args.allowedEmails.map((email) => ({ email: { email } })),
      ...args.allowedDomains.map((domain) => ({ email_domain: { domain } }))
    ]
  };
}

export function buildServicePolicy(id: string, serviceTokenId: string, brokerServiceTokenId: string) {
  return {
    name: `Bugspray ${id} services`,
    decision: "non_identity",
    precedence: 2,
    include: [
      { service_token: { token_id: serviceTokenId } },
      { service_token: { token_id: brokerServiceTokenId } }
    ]
  };
}

export function buildMcpPublicAccessApplications(id: string, hostname: string) {
  return mcpPublicAccessApplications(id, hostname);
}

export function buildMcpPublicAccessPolicy(id: string, key: McpPublicAccessKey) {
  return mcpPublicAccessPolicy(id, key);
}

async function main() {
  const args = parseOnboardArgs(process.argv.slice(2));
  if (args.mode === "deploy") {
    await deployTenant(args);
    return;
  }

  const apiToken = requiredEnvironment("CLOUDFLARE_API_TOKEN");
  const secretBundleFile = tenantSecretBundleFile(args.id);
  let secretBundle = readTenantSecretBundle(secretBundleFile, args.id, args.ownerEmail);
  const broker = JSON.parse(readFileSync(brokerManifestFile, "utf8")) as {
    accountId?: unknown;
    accessServiceTokenId?: unknown;
  };
  if (typeof broker.accountId !== "string") throw new Error("broker/manifest.json has no Cloudflare account id.");
  if (typeof broker.accessServiceTokenId !== "string" || !broker.accessServiceTokenId.trim()) {
    throw new Error("broker/manifest.json has no Cloudflare Access service-token id.");
  }

  run("pnpm", ["tenant:create", "--", args.id, args.name, args.hostname, broker.accountId, args.tier]);

  const manifestFile = path.join(root, "tenants", `${args.id}.json`);
  let manifest = readTenantManifest(manifestFile);
  const accessApi = new CloudflareAccessApi(broker.accountId, apiToken);
  const teamDomain = normalizeTeamDomain(await accessApi.organizationAuthDomain());
  const application = await ensureAccessApplication(accessApi, args, manifest);
  saveAccess(args.id, teamDomain, application.audience, {
    ...accessResources(manifest),
    applicationId: application.id
  });

  manifest = readTenantManifest(manifestFile);
  const humanPolicyId = await upsertPolicy(
    accessApi,
    application.id,
    manifest.humanAccess.humanPolicyId,
    buildHumanPolicy(args)
  );
  saveAccess(args.id, teamDomain, application.audience, {
    ...accessResources(manifest),
    applicationId: application.id,
    humanPolicyId
  });

  for (const publicAccess of buildMcpPublicAccessApplications(args.id, args.hostname)) {
    manifest = readTenantManifest(manifestFile);
    const currentResources = accessResources(manifest);
    const currentClaim = currentResources.mcpPublicAccess?.[publicAccess.key] || {};
    const publicApplication = await ensureAccessApplicationForDomain(
      accessApi,
      currentClaim.applicationId,
      publicAccess.name,
      publicAccess.domain,
      currentClaim,
      () => saveAccess(args.id, teamDomain, application.audience, withMcpPublicAccessClaim(
        currentResources,
        publicAccess.key,
        { pendingName: publicAccess.name, pendingDomain: publicAccess.domain }
      ))
    );
    saveAccess(args.id, teamDomain, application.audience, withMcpPublicAccessClaim(
      currentResources,
      publicAccess.key,
      {
        applicationId: publicApplication.id,
        pendingName: undefined,
        pendingDomain: undefined
      }
    ));

    manifest = readTenantManifest(manifestFile);
    const claimedResources = accessResources(manifest);
    const publicPolicyId = await upsertPolicy(
      accessApi,
      publicApplication.id,
      claimedResources.mcpPublicAccess?.[publicAccess.key]?.policyId,
      buildMcpPublicAccessPolicy(args.id, publicAccess.key)
    );
    saveAccess(args.id, teamDomain, application.audience, withMcpPublicAccessClaim(
      claimedResources,
      publicAccess.key,
      { applicationId: publicApplication.id, policyId: publicPolicyId }
    ));
  }

  run("pnpm", ["tenant:broker", "--", args.id, brokerManifestFile]);
  run("pnpm", ["tenant:migrate", "--", args.id]);
  run("pnpm", ["tenant:check", "--", args.id]);

  const config = capture("pnpm", ["--silent", "tenant:config", "--", args.id]).split("\n").filter(Boolean).at(-1);
  if (!config) throw new Error(`Could not render the Wrangler configuration for ${args.id}.`);
  const listedSecrets = listSecrets(config);
  if (!listedSecrets) {
    console.log(`The first secret upload will initialize the undeployed Worker service for ${args.id}.`);
  }
  const existingSecrets = provisioningSecretNames(listedSecrets);
  if (!secretBundle && existingSecrets.has("BUGSPRAY_DATA_KEY")) {
    throw new Error(
      `Worker ${args.id} already has BUGSPRAY_DATA_KEY but ${secretBundleFile} is missing. ` +
      "Restore its recovery bundle instead of generating a replacement key."
    );
  }

  manifest = readTenantManifest(manifestFile);
  const serviceToken = await ensureServiceToken(
    accessApi,
    args.id,
    manifest.humanAccess.serviceTokenId,
    secretBundle
  );
  if (serviceToken.claimChanged) {
    saveAccess(args.id, teamDomain, application.audience, {
      ...accessResources(manifest),
      applicationId: application.id,
      humanPolicyId,
      serviceTokenId: serviceToken.credentials.id
    });
  }

  if (!secretBundle) {
    secretBundle = createTenantSecretBundle(args, serviceToken.credentials);
    writeTenantSecretBundle(secretBundleFile, secretBundle);
  } else if (
    secretBundle.accessServiceTokenId !== serviceToken.credentials.id ||
    serviceToken.credentialsChanged
  ) {
    secretBundle = {
      ...secretBundle,
      updatedAt: new Date().toISOString(),
      accessServiceTokenId: serviceToken.credentials.id,
      secrets: {
        ...secretBundle.secrets,
        CF_ACCESS_CLIENT_ID: serviceToken.credentials.clientId,
        CF_ACCESS_CLIENT_SECRET: serviceToken.credentials.clientSecret
      }
    };
    writeTenantSecretBundle(secretBundleFile, secretBundle);
  }

  const secretsToUpload: Record<string, string> = {};
  for (const name of missingSecrets(workerSecretNames.slice(0, 3), existingSecrets)) {
    secretsToUpload[name] = secretBundle.secrets[name as keyof typeof secretBundle.secrets];
  }
  if (
    serviceToken.credentialsChanged ||
    !existingSecrets.has("CF_ACCESS_CLIENT_ID") ||
    !existingSecrets.has("CF_ACCESS_CLIENT_SECRET")
  ) {
    secretsToUpload.CF_ACCESS_CLIENT_ID = secretBundle.secrets.CF_ACCESS_CLIENT_ID;
    secretsToUpload.CF_ACCESS_CLIENT_SECRET = secretBundle.secrets.CF_ACCESS_CLIENT_SECRET;
  }
  if (Object.keys(secretsToUpload).length) bulkSecrets(config, secretsToUpload);

  const configuredSecrets = listSecrets(config);
  if (!configuredSecrets || missingSecrets(workerSecretNames, configuredSecrets).length) {
    throw new Error(`Worker secret configuration did not complete for ${args.id}.`);
  }

  manifest = readTenantManifest(manifestFile);
  const servicePolicyId = await upsertPolicy(
    accessApi,
    application.id,
    manifest.humanAccess.servicePolicyId,
    buildServicePolicy(args.id, serviceToken.credentials.id, broker.accessServiceTokenId)
  );
  saveAccess(args.id, teamDomain, application.audience, {
    ...accessResources(manifest),
    applicationId: application.id,
    humanPolicyId,
    serviceTokenId: serviceToken.credentials.id,
    servicePolicyId
  });

  run("pnpm", ["broker:register-tenant", "--", args.id]);

  console.log(`Tenant ${args.id} is provisioned, migrated, configured, and ready for manifest review.`);
  console.log(`The recovery bundle is stored at ${secretBundleFile}; its values were not printed.`);
  console.log(`After merging tenants/${args.id}.json, resume from clean main with:`);
  console.log(nextDeployCommand(args.id, manifest.deploymentTier));
}

async function deployTenant(args: DeployArgs) {
  const manifest = readTenantManifest(path.join(root, "tenants", `${args.id}.json`));
  const allowedSecrets = ["BUGSPRAY_BACKUP_KEY"];
  if (manifest.deploymentTier === "production") {
    if (!args.canaryId) throw new Error("Production tenant deployment requires --canary.");
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      throw new Error("Production tenant:onboard deployment requires an interactive canary approval.");
    }
    run("pnpm", [
      "release:tenants",
      "--",
      args.canaryId,
      "--deploy",
      "--backup-dir",
      args.backupDir
    ], allowedSecrets);
    await confirmCanary(args.canaryId);
  }
  run("pnpm", ["release:tenants", "--", ...args.releaseArgs], allowedSecrets);
}

async function confirmCanary(canaryId: string) {
  const manifest = JSON.parse(readFileSync(path.join(root, "tenants", `${canaryId}.json`), "utf8")) as {
    publicUrl?: unknown;
  };
  console.log(`Canary ${canaryId} is deployed at ${String(manifest.publicUrl || "its configured URL")}.`);
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const confirmation = (await prompt.question('Complete the canary smoke checks, then type "deploy" to continue: ')).trim();
    if (confirmation !== "deploy") throw new Error("Production deployment cancelled after the canary release.");
  } finally {
    prompt.close();
  }
}

async function ensureAccessApplication(
  api: CloudflareAccessApi,
  args: PrepareArgs,
  manifest: TenantManifest
): Promise<AccessApplication> {
  return ensureAccessApplicationForDomain(
    api,
    manifest.humanAccess.applicationId,
    `Bugspray ${args.name}`,
    args.hostname
  );
}

export async function ensureAccessApplicationForDomain(
  api: Pick<CloudflareAccessApi, "getApplication" | "listApplications" | "createApplication">,
  claimedId: string | undefined,
  name: string,
  domain: string,
  pendingClaim?: McpPublicAccessClaim,
  persistPendingClaim?: () => void
): Promise<AccessApplication> {
  if (claimedId) {
    const application = await api.getApplication(claimedId);
    if (!application) {
      throw new Error(`Claimed Cloudflare Access application ${claimedId} could not be found; refusing to replace it.`);
    }
    assertAccessApplication(application, name, domain);
    return application;
  }
  const collision = (await api.listApplications(domain)).find((application) => application.domain === domain);
  if (collision) {
    if (pendingClaim?.pendingName === name && pendingClaim.pendingDomain === domain && collision.name === name) {
      return collision;
    }
    throw new Error(
      `Cloudflare Access application ${collision.id} already protects ${domain} but is not claimed by this tenant manifest.`
    );
  }
  if (pendingClaim?.pendingName !== name || pendingClaim.pendingDomain !== domain) persistPendingClaim?.();
  const application = await api.createApplication(name, domain);
  assertAccessApplication(application, name, domain);
  return application;
}

function assertAccessApplication(application: AccessApplication, name: string, hostname: string) {
  if (application.type !== "self_hosted" || application.name !== name || application.domain !== hostname) {
    throw new Error(`Cloudflare Access application ${application.id} does not exclusively protect ${hostname} as ${name}.`);
  }
}

export async function upsertPolicy(
  api: Pick<CloudflareAccessApi, "createPolicy" | "getPolicy" | "listPolicies" | "updatePolicy">,
  applicationId: string,
  policyId: string | undefined,
  body: Record<string, unknown>
) {
  const name = body.name;
  if (typeof name !== "string" || !name) throw new Error("Access policies require a deterministic name.");
  if (policyId) {
    const existing = await api.getPolicy(applicationId, policyId);
    if (existing) {
      if (existing.name !== name) {
        throw new Error(`Claimed Access policy ${policyId} has unexpected name ${existing.name}.`);
      }
      return (await api.updatePolicy(applicationId, policyId, body)).id;
    }
  }
  const matches = (await api.listPolicies(applicationId)).filter((policy) => policy.name === name);
  if (matches.length > 1) {
    throw new Error(`Multiple unclaimed Access policies are named ${name}; remove the duplicates before retrying.`);
  }
  if (matches[0]) return (await api.updatePolicy(applicationId, matches[0].id, body)).id;
  return (await api.createPolicy(applicationId, body)).id;
}

async function ensureServiceToken(
  api: CloudflareAccessApi,
  id: string,
  claimedId: string | undefined,
  bundle: TenantSecretBundle | null
): Promise<{ credentials: ServiceTokenCredentials; claimChanged: boolean; credentialsChanged: boolean }> {
  const name = `Bugspray ${id} runner`;
  if (claimedId) {
    const remote = await api.getServiceToken(claimedId);
    if (remote) {
      if (remote.name !== name) throw new Error(`Claimed Access service token ${claimedId} has unexpected name ${remote.name}.`);
      if (bundle) {
        if (bundle.accessServiceTokenId !== claimedId) {
          throw new Error(`Recovery bundle service-token claim does not match tenants/${id}.json.`);
        }
        return {
          credentials: {
            id: claimedId,
            name,
            clientId: bundle.secrets.CF_ACCESS_CLIENT_ID,
            clientSecret: bundle.secrets.CF_ACCESS_CLIENT_SECRET
          },
          claimChanged: false,
          credentialsChanged: false
        };
      }
      return {
        credentials: await api.rotateServiceToken(claimedId),
        claimChanged: false,
        credentialsChanged: true
      };
    }
  }
  const collision = (await api.listServiceTokens(name)).find((token) => token.name === name);
  if (collision) {
    throw new Error(`Access service token ${collision.id} is named ${name} but is not claimed by this tenant manifest.`);
  }
  return {
    credentials: await api.createServiceToken(name),
    claimChanged: true,
    credentialsChanged: true
  };
}

function createTenantSecretBundle(args: PrepareArgs, serviceToken: ServiceTokenCredentials): TenantSecretBundle {
  const now = new Date().toISOString();
  return tenantSecretBundleSchema.parse({
    version: 1,
    tenantId: args.id,
    createdAt: now,
    updatedAt: now,
    accessServiceTokenId: serviceToken.id,
    secrets: {
      BUGSPRAY_DATA_KEY: randomBytes(32).toString("base64url"),
      QA_SUITE_TOKEN: `bugspray_${args.id}_${randomBytes(32).toString("base64url")}`,
      BUGSPRAY_BOOTSTRAP_OWNER_EMAIL: args.ownerEmail,
      CF_ACCESS_CLIENT_ID: serviceToken.clientId,
      CF_ACCESS_CLIENT_SECRET: serviceToken.clientSecret
    }
  });
}

function saveAccess(id: string, teamDomain: string, audience: string, resources: AccessResources) {
  run("pnpm", [
    "tenant:access",
    "--",
    id,
    teamDomain,
    audience,
    resources.applicationId || "",
    resources.humanPolicyId || "",
    resources.serviceTokenId || "",
    resources.servicePolicyId || "",
    JSON.stringify(resources.mcpPublicAccess || {})
  ]);
}

function accessResources(manifest: TenantManifest): TenantAccessResources {
  return manifest.humanAccess.mode === "cloudflare-access"
    ? {
        applicationId: manifest.humanAccess.applicationId,
        humanPolicyId: manifest.humanAccess.humanPolicyId,
        serviceTokenId: manifest.humanAccess.serviceTokenId,
        servicePolicyId: manifest.humanAccess.servicePolicyId,
        mcpPublicAccess: manifest.humanAccess.mcpPublicAccess
      }
    : {};
}

function withMcpPublicAccessClaim(
  resources: TenantAccessResources,
  key: McpPublicAccessKey,
  claim: McpPublicAccessClaim
): TenantAccessResources {
  return {
    ...resources,
    mcpPublicAccess: {
      ...resources.mcpPublicAccess,
      [key]: { ...resources.mcpPublicAccess?.[key], ...claim }
    }
  };
}

function readTenantManifest(file: string) {
  return JSON.parse(readFileSync(file, "utf8")) as TenantManifest;
}

function listSecrets(config: string): Set<string> | null {
  const result = spawnSync(
    "pnpm",
    ["exec", "wrangler", "secret", "list", "--format", "json", "--config", config],
    { cwd: root, encoding: "utf8", env: childEnvironment() }
  );
  if (result.status !== 0) {
    if (/Worker ".+" not found/.test(result.stderr)) return null;
    throw new Error(result.stderr || "Could not list Worker secrets.");
  }
  const values = JSON.parse(result.stdout) as Array<{ name?: unknown }>;
  return new Set(values.flatMap((value) => typeof value.name === "string" ? [value.name] : []));
}

function bulkSecrets(config: string, secrets: Record<string, string>) {
  const result = spawnSync(
    "pnpm",
    ["exec", "wrangler", "secret", "bulk", "--config", config],
    {
      cwd: root,
      encoding: "utf8",
      env: childEnvironment(),
      input: JSON.stringify(secrets)
    }
  );
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.status !== 0) throw new Error("Could not configure the tenant Worker secrets.");
}

function capture(command: string, args: string[]) {
  const result = spawnSync(command, args, { cwd: root, encoding: "utf8", env: childEnvironment() });
  if (result.status !== 0) throw new Error(result.stderr || `${command} ${args.join(" ")} failed.`);
  return result.stdout.trim();
}

function run(
  command: string,
  args: string[],
  allowedSecrets: string[] = []
) {
  const result = spawnSync(command, args, {
    cwd: root,
    env: childEnvironment(allowedSecrets),
    stdio: "inherit"
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed with exit code ${result.status}.`);
}

function childEnvironment(allowedSecrets: string[] = []) {
  const environment = { ...process.env };
  for (const name of sensitiveEnvironment) {
    if (!allowedSecrets.includes(name)) delete environment[name];
  }
  return environment;
}

function normalizeEmail(value: string, name: string) {
  const email = value.trim().toLowerCase();
  if (!z.string().email().safeParse(email).success) throw new Error(`Invalid ${name}: ${value}`);
  return email;
}

function normalizeDomain(value: string) {
  const domain = value.trim().toLowerCase();
  if (!domainPattern.test(domain)) throw new Error(`Invalid allowed email domain: ${value}`);
  return domain;
}

function normalizeTeamDomain(value: string) {
  const domain = value.trim().toLowerCase();
  const url = new URL(domain.startsWith("https://") ? domain : `https://${domain}`);
  if (
    url.protocol !== "https:" ||
    url.pathname !== "/" ||
    url.search ||
    url.hash ||
    url.username ||
    url.password ||
    url.port ||
    !url.hostname.endsWith(".cloudflareaccess.com")
  ) {
    throw new Error("Cloudflare returned an invalid Zero Trust organization auth domain.");
  }
  return url.origin;
}

function requiredEnvironment(name: string) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} must be configured for tenant onboarding.`);
  return value;
}

function unique(values: string[]) {
  return [...new Set(values)];
}

function prepareUsage() {
  return "Use tenant:onboard with <id> <name> <hostname> [canary|production] --owner <email> " +
    "[--allow-email <email>] [--allow-domain <domain>].";
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  await main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
