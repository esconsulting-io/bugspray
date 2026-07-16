import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";

const root = path.resolve(import.meta.dirname, "..");
const brokerManifestFile = path.join(root, "broker", "manifest.json");
const sensitiveEnvironment = [
  "BUGSPRAY_ADMIN_PASSWORD",
  "BUGSPRAY_BACKUP_KEY",
  "BUGSPRAY_BROKER_SIGNING_JWK",
  "BUGSPRAY_BROKER_TOKEN",
  "BUGSPRAY_DATA_KEY",
  "BUGSPRAY_GITHUB_APP_PRIVATE_KEY",
  "BUGSPRAY_SLACK_CLIENT_SECRET",
  "CF_ACCESS_CLIENT_ID",
  "CF_ACCESS_CLIENT_SECRET",
  "QA_SUITE_TOKEN"
];
const secretInstructions: Record<string, string> = {
  BUGSPRAY_ADMIN_PASSWORD: "use the reviewed migration password",
  BUGSPRAY_BOOTSTRAP_OWNER_EMAIL: "use the first owner's exact Cloudflare Access email",
  BUGSPRAY_DATA_KEY: "use 32 random bytes encoded as unpadded base64url and preserve it in managed storage",
  CF_ACCESS_CLIENT_ID: "use the service token restricted to this tenant",
  CF_ACCESS_CLIENT_SECRET: "use the matching service-token secret",
  QA_SUITE_TOKEN: "use a unique bootstrap agent token with at least 32 characters"
};

type PrepareArgs = {
  mode: "prepare";
  id: string;
  name: string;
  hostname: string;
  tier: "canary" | "production";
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
  };
};

export function parseOnboardArgs(processArgs: string[]): PrepareArgs | DeployArgs {
  const args = processArgs[0] === "--" ? processArgs.slice(1) : processArgs;
  const id = args[0]?.trim();
  if (!id || id.startsWith("--")) throw new Error("A tenant id is required.");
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

  const [tenantId, name, hostname, rawTier = "production", ...extra] = args;
  if (!name?.trim() || !hostname?.trim() || extra.length) {
    throw new Error("Use tenant:onboard with <id> <name> <hostname> [canary|production].");
  }
  if (rawTier !== "canary" && rawTier !== "production") {
    throw new Error("Tenant deployment tier must be canary or production.");
  }
  return { mode: "prepare", id: tenantId, name: name.trim(), hostname: hostname.trim(), tier: rawTier };
}

export function missingSecrets(required: string[], existing: Set<string>) {
  return required.filter((name) => !existing.has(name));
}

export function nextDeployCommand(id: string, tier: "canary" | "production") {
  const canary = tier === "production" ? " --canary canary" : "";
  return `pnpm tenant:onboard -- ${id} --deploy --backup-dir /secure/bugspray-backups${canary}`;
}

async function main() {
  const args = parseOnboardArgs(process.argv.slice(2));
  if (args.mode === "deploy") {
    await deployTenant(args);
    return;
  }

  const broker = JSON.parse(readFileSync(brokerManifestFile, "utf8")) as {
    accountId?: unknown;
  };
  if (typeof broker.accountId !== "string") throw new Error("broker/manifest.json has no Cloudflare account id.");

  run("pnpm", ["tenant:create", "--", args.id, args.name, args.hostname, broker.accountId, args.tier]);

  const manifestFile = path.join(root, "tenants", `${args.id}.json`);
  let manifest = JSON.parse(readFileSync(manifestFile, "utf8")) as TenantManifest;
  if (!accessReady(manifest)) {
    const access = await promptForAccess();
    run("pnpm", ["tenant:access", "--", args.id, access.teamDomain, access.audience]);
    manifest = JSON.parse(readFileSync(manifestFile, "utf8")) as TenantManifest;
  }

  run("pnpm", ["tenant:broker", "--", args.id, brokerManifestFile]);
  run("pnpm", ["tenant:migrate", "--", args.id]);
  run("pnpm", ["tenant:check", "--", args.id]);

  const config = capture("pnpm", ["--silent", "tenant:config", "--", args.id]).split("\n").filter(Boolean).at(-1);
  if (!config) throw new Error(`Could not render the Wrangler configuration for ${args.id}.`);
  let existingSecrets = listSecrets(config);
  if (!existingSecrets) {
    console.log(`Initializing the undeployed Worker service for ${args.id}.`);
    run("pnpm", ["exec", "wrangler", "versions", "upload", "--config", config]);
    existingSecrets = listSecrets(config);
    if (!existingSecrets) throw new Error(`Worker initialization did not create ${args.id}.`);
  }

  const requiredSecrets = manifest.humanAccess.mode === "cloudflare-access"
    ? [
        "BUGSPRAY_DATA_KEY",
        "QA_SUITE_TOKEN",
        "BUGSPRAY_BOOTSTRAP_OWNER_EMAIL",
        "CF_ACCESS_CLIENT_ID",
        "CF_ACCESS_CLIENT_SECRET"
      ]
    : ["BUGSPRAY_DATA_KEY", "QA_SUITE_TOKEN", "BUGSPRAY_ADMIN_PASSWORD"];
  for (const name of missingSecrets(requiredSecrets, existingSecrets)) {
    console.log(`${name} for ${args.id}: ${secretInstructions[name]}.`);
    run("pnpm", ["exec", "wrangler", "secret", "put", name, "--config", config]);
  }

  run("pnpm", ["broker:register-tenant", "--", args.id]);

  console.log(`Tenant ${args.id} is provisioned, migrated, configured, and ready for manifest review.`);
  console.log(`After merging tenants/${args.id}.json, resume from clean main with:`);
  console.log(nextDeployCommand(args.id, manifest.deploymentTier));
}

async function deployTenant(args: DeployArgs) {
  const manifest = JSON.parse(readFileSync(path.join(root, "tenants", `${args.id}.json`), "utf8")) as TenantManifest;
  const allowedSecrets = ["BUGSPRAY_BACKUP_KEY", "CF_ACCESS_CLIENT_ID", "CF_ACCESS_CLIENT_SECRET"];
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

function accessReady(manifest: TenantManifest) {
  return manifest.humanAccess.mode === "cloudflare-access" &&
    Boolean(manifest.humanAccess.teamDomain?.trim()) &&
    Boolean(manifest.humanAccess.audience?.trim());
}

async function promptForAccess() {
  let teamDomain = process.env.BUGSPRAY_ACCESS_TEAM_DOMAIN?.trim() || "";
  let audience = process.env.BUGSPRAY_ACCESS_AUDIENCE?.trim() || "";
  if ((!teamDomain || !audience) && (!process.stdin.isTTY || !process.stdout.isTTY)) {
    throw new Error(
      "Set BUGSPRAY_ACCESS_TEAM_DOMAIN and BUGSPRAY_ACCESS_AUDIENCE when tenant:onboard is not running interactively."
    );
  }
  if (!teamDomain || !audience) {
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    try {
      if (!teamDomain) teamDomain = (await prompt.question("Cloudflare Access team domain: ")).trim();
      if (!audience) audience = (await prompt.question("Cloudflare Access application audience: ")).trim();
    } finally {
      prompt.close();
    }
  }
  const url = new URL(teamDomain);
  if (
    url.protocol !== "https:" ||
    url.origin !== teamDomain ||
    !url.hostname.endsWith(".cloudflareaccess.com") ||
    !audience
  ) {
    throw new Error("Cloudflare Access requires an HTTPS *.cloudflareaccess.com team domain and a non-empty audience.");
  }
  return { teamDomain, audience };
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

function capture(command: string, args: string[]) {
  const result = spawnSync(command, args, { cwd: root, encoding: "utf8", env: childEnvironment() });
  if (result.status !== 0) throw new Error(result.stderr || `${command} ${args.join(" ")} failed.`);
  return result.stdout.trim();
}

function run(command: string, args: string[], allowedSecrets: string[] = []) {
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

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  await main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
