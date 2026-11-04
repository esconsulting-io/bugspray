import { assertTenantReleaseEligible, runTenantReleaseMutations } from "./tenant-policy.js";
import { tenantManifestPath } from "./operations-paths.js";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  CloudflareAccessApi,
  verifyMcpPublicAccessClaims,
  type McpPublicAccessClaims
} from "./cloudflare-access.js";
import { accessVerificationEnvironment } from "./tenant-secret-store.js";
import { cleanSensitiveEnvironment as cleanReleaseEnvironment } from "./sensitive-environment.js";

const root = path.resolve(import.meta.dirname, "..");
const processArgs = process.argv.slice(2);
const rawArgs = processArgs[0] === "--" ? processArgs.slice(1) : processArgs;
const deploy = rawArgs.includes("--deploy");
const migrationOnly = rawArgs.includes("--migration-only");
const backupFlag = rawArgs.indexOf("--backup-dir");
const backupDir = backupFlag >= 0 ? rawArgs[backupFlag + 1] : undefined;
const canaryFlag = rawArgs.indexOf("--canary");
const canaryId = canaryFlag >= 0 ? rawArgs[canaryFlag + 1] : undefined;
const consumed = new Set<number>();
if (backupFlag >= 0) {
  consumed.add(backupFlag);
  consumed.add(backupFlag + 1);
}
if (canaryFlag >= 0) {
  consumed.add(canaryFlag);
  consumed.add(canaryFlag + 1);
}
const tenantIds = rawArgs.filter((arg, index) => arg !== "--deploy" && arg !== "--migration-only" && !consumed.has(index));
const releaseSha = git(["rev-parse", "HEAD"]);
let activeTenant: { id: string; status: string } | null = null;
const record = {
  commit: releaseSha,
  completedAt: null as string | null,
  latestMigration: readdirSync(path.join(root, "migrations")).filter((name) => name.endsWith(".sql")).sort().at(-1) || null,
  mode: deploy ? "deploy" : "plan",
  migrationOnly,
  startedAt: new Date().toISOString(),
  verifiedCanary: canaryId || null,
  tenants: [] as Array<{ id: string; status: string }>
};

try {
  validateArguments();
  if (deploy) validateReleaseCheckout();
  console.log(`Building release ${releaseSha} once for tenant order: ${tenantIds.join(" -> ")}.`);
  run("pnpm", ["build"]);

  const configs = new Map<string, string>();
  for (const id of tenantIds) {
    const config = runCapture("pnpm", ["exec", "tsx", "scripts/tenant.ts", "config", id]).split("\n").filter(Boolean).at(-1);
    if (!config) throw new Error(`Could not render the Wrangler configuration for ${id}.`);
    configs.set(id, config);
    run("pnpm", ["exec", "wrangler", "deploy", "--dry-run", "--config", config]);
    record.tenants.push({ id, status: "checked" });
  }

  if (deploy) {
    // Re-check deadlines after build/dry-run before any remote operation.
    for (const id of tenantIds) assertReleaseEligibility(id, migrationOnly);
    if (canaryId) assertReleaseEligibility(canaryId);
    const verificationEnvironments = new Map<string, Record<string, string>>();
    for (const id of [...(canaryId ? [canaryId] : []), ...tenantIds]) {
      verificationEnvironments.set(id, await verificationEnvironment(id));
    }
    if (canaryId) {
      console.log(`Verifying previously observed canary ${canaryId} at ${releaseSha}.`);
      run(
        "pnpm",
        ["exec", "tsx", "scripts/tenant.ts", "verify", canaryId],
        [],
        verificationEnvironments.get(canaryId)
      );
    }
    for (const tenant of record.tenants) {
      assertReleaseEligibility(tenant.id, migrationOnly);
      activeTenant = tenant;
      console.log(`Backing up and deploying ${tenant.id}; a failure stops the remaining batch.`);
      const config = configs.get(tenant.id)!;
      runTenantReleaseMutations(() => assertReleaseEligibility(tenant.id, migrationOnly), {
        backup: () => run("pnpm", ["exec", "tsx", "scripts/tenant.ts", "backup", tenant.id, backupDir!], ["BUGSPRAY_BACKUP_KEY"]),
        migrate: () => run("pnpm", ["exec", "wrangler", "d1", "migrations", "apply", "DB", "--remote", "--config", config]),
        deploy: () => run("pnpm", ["exec", "wrangler", "deploy", "--config", config])
      });
      run(
        "pnpm",
        ["exec", "tsx", "scripts/tenant.ts", "verify", tenant.id],
        [],
        verificationEnvironments.get(tenant.id)
      );
      tenant.status = "verified";
      activeTenant = null;
      writeRecord();
    }
  }

  record.completedAt = new Date().toISOString();
  writeRecord();
  console.log(deploy
    ? `Release ${releaseSha} completed for ${tenantIds.length} tenant(s).`
    : `Release ${releaseSha} passed dry-run checks for ${tenantIds.length} tenant(s); no remote state was changed.`);
} catch (error) {
  if (activeTenant) activeTenant.status = "failed";
  record.completedAt = new Date().toISOString();
  writeRecord();
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}

function validateArguments() {
  if (backupFlag >= 0 && (!backupDir || backupDir.startsWith("--"))) {
    throw new Error("--backup-dir requires a directory outside the repository.");
  }
  if (canaryFlag >= 0 && (!canaryId || canaryId.startsWith("--"))) throw new Error("--canary requires a tenant id.");
  const knownFlags = new Set(["--deploy", "--migration-only", "--backup-dir", "--canary"]);
  const unknown = rawArgs.find((arg) => arg.startsWith("--") && !knownFlags.has(arg));
  if (unknown) throw new Error(`Unknown release option: ${unknown}`);
  if (!tenantIds.length) throw new Error("List one or more tenant ids to check or deploy.");
  if (tenantIds.length > 10) throw new Error("A release batch may contain at most 10 tenants.");
  if (new Set(tenantIds).size !== tenantIds.length) throw new Error("A tenant may appear only once in a release batch.");
  if (deploy && !backupDir) throw new Error("Production releases require --backup-dir and BUGSPRAY_BACKUP_KEY.");
  if (migrationOnly && tenantIds.length !== 1) throw new Error("Migration releases must contain exactly one tenant.");
  for (const id of tenantIds) {
    assertReleaseEligibility(id, migrationOnly);
  }
  if (canaryId) {
    assertReleaseEligibility(canaryId);
  }
  const productionTenants = tenantIds.filter((id) => tenantTier(id) === "production");
  if (deploy && productionTenants.length) {
    if (!canaryId) throw new Error("Production tenant releases require --canary with a previously deployed and observed canary.");
    if (tenantIds.includes(canaryId)) throw new Error("Deploy and observe the canary in a separate release before production tenants.");
    if (tenantTier(canaryId) !== "canary") throw new Error(`${canaryId} is not declared as a canary tenant.`);
  }
}

function validateReleaseCheckout() {
  if (git(["branch", "--show-current"]) !== "main") throw new Error("Production tenant releases must run from main.");
  if (git(["status", "--porcelain"])) throw new Error("Production tenant releases require a clean worktree.");
  run("git", ["fetch", "--quiet", "origin", "main"]);
  if (git(["rev-parse", "origin/main"]) !== releaseSha) {
    throw new Error("Production tenant releases require HEAD to match the fetched origin/main.");
  }
}

function writeRecord() {
  const directory = path.join(root, ".wrangler", "releases");
  mkdirSync(directory, { recursive: true });
  const filename = `${record.startedAt.replaceAll(":", "-")}-${releaseSha.slice(0, 12)}.json`;
  writeFileSync(path.join(directory, filename), `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
}

function git(args: string[]) {
  return runCapture("git", args);
}

function assertReleaseEligibility(id: string, migration = false) {
  tenantTier(id);
  const manifest = JSON.parse(readFileSync(tenantManifestPath(id), "utf8"));
  assertTenantReleaseEligible(manifest, migration);
}

function tenantTier(id: string) {
  if (!/^[a-z][a-z0-9-]{1,38}[a-z0-9]$/.test(id)) throw new Error(`Invalid tenant id: ${id}`);
  const manifest = JSON.parse(readFileSync(tenantManifestPath(id), "utf8")) as {
    deploymentTier?: unknown;
  };
  if (manifest.deploymentTier !== "canary" && manifest.deploymentTier !== "production") {
    throw new Error(`${id} has no valid deploymentTier.`);
  }
  return manifest.deploymentTier;
}

async function verificationEnvironment(id: string) {
  const manifest = JSON.parse(readFileSync(tenantManifestPath(id), "utf8")) as {
    accountId?: unknown;
    publicUrl?: unknown;
    humanAccess?: {
      mode?: unknown;
      applicationId?: unknown;
      humanPolicyId?: unknown;
      serviceTokenId?: unknown;
      servicePolicyId?: unknown;
      mcpPublicAccess?: McpPublicAccessClaims;
    };
  };
  if (manifest.humanAccess?.mode !== "cloudflare-access") return {};
  const managed = [
    manifest.humanAccess.applicationId,
    manifest.humanAccess.humanPolicyId,
    manifest.humanAccess.serviceTokenId,
    manifest.humanAccess.servicePolicyId
  ].some((value) => typeof value === "string" && value);
  const apiToken = process.env.CLOUDFLARE_API_TOKEN?.trim();
  if (!apiToken || typeof manifest.accountId !== "string" || typeof manifest.publicUrl !== "string") {
    throw new Error(`CLOUDFLARE_API_TOKEN, tenant account id, and public URL are required to verify Access for ${id}.`);
  }
  const accessApi = new CloudflareAccessApi(manifest.accountId, apiToken);
  await verifyMcpPublicAccessClaims(
    accessApi,
    id,
    new URL(manifest.publicUrl).hostname,
    manifest.humanAccess.mcpPublicAccess
  );
  if (!managed) return accessVerificationEnvironment(id);
  if (typeof manifest.humanAccess.serviceTokenId !== "string" || !manifest.humanAccess.serviceTokenId) {
    throw new Error(`Managed Cloudflare Access metadata is incomplete for ${id}.`);
  }
  const environment = accessVerificationEnvironment(id, manifest.humanAccess.serviceTokenId);
  const refreshed = await accessApi.refreshServiceToken(manifest.humanAccess.serviceTokenId);
  if (refreshed.id !== manifest.humanAccess.serviceTokenId || refreshed.name !== `Bugspray ${id} runner`) {
    throw new Error(`Cloudflare refreshed an unexpected Access service token for ${id}.`);
  }
  return environment;
}

function runCapture(command: string, args: string[]) {
  const result = spawnSync(command, args, { cwd: root, encoding: "utf8", env: childEnvironment() });
  if (result.status !== 0) throw new Error(result.stderr || `${command} ${args.join(" ")} failed.`);
  return result.stdout.trim();
}

function run(
  command: string,
  args: string[],
  allowedSecrets: string[] = [],
  environmentOverrides: Record<string, string> = {}
) {
  const result = spawnSync(command, args, {
    cwd: root,
    env: childEnvironment(allowedSecrets, environmentOverrides),
    stdio: "inherit"
  });
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed with exit code ${result.status}.`);
}

function childEnvironment(allowedSecrets: string[] = [], overrides: Record<string, string> = {}) {
  return cleanReleaseEnvironment(allowedSecrets, overrides);
}
