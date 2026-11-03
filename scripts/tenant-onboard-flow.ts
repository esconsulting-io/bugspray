import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { isDeepStrictEqual, parseEnv } from "node:util";
import { z } from "zod";
import { parseBackupKey } from "./backup-crypto.js";
import { parseOnboardArgs } from "./tenant-onboard.js";
import { readTenantSecretBundle } from "./tenant-secret-store.js";
import { cleanSensitiveEnvironment } from "./sensitive-environment.js";
import { runMain } from "./run-main.js";

const absolutePath = z.string().refine(path.isAbsolute, "Operator paths must be absolute.");
const operatorSchema = z.object({
  envFile: absolutePath,
  tenantSecretsDir: absolutePath,
  backupKeyFile: absolutePath,
  backupDir: absolutePath
}).strict();
const pullSchema = z.object({
  url: z.url(),
  state: z.enum(["OPEN", "CLOSED", "MERGED"]),
  headRefOid: z.string().regex(/^[a-f0-9]{40}$/),
  baseRefName: z.string()
});
const pullFields = "url,state,headRefOid,baseRefName";

/**
 * Publish a tenant manifest and deploy it after human PR merge and canary approval.
 * Dedicated checkouts retain partial progress; the caller's checkout and secret files stay in place.
 */
export async function onboardTenant({ root, argv }: { root: string; argv: string[] }) {
  const args = parseOnboardArgs(argv);
  const configFile = path.join(process.env.XDG_CONFIG_HOME || path.join(homedir(), ".config"), "bugspray", "operator.json");
  if (!existsSync(configFile)) throw new Error(`Configure ${configFile} first; see docs/deployment.md.`);
  const config = operatorSchema.parse(JSON.parse(readFileSync(configFile, "utf8")));
  for (const file of [configFile, config.envFile, config.backupKeyFile]) {
    if (!statSync(file).isFile() || (statSync(file).mode & 0o077)) {
      throw new Error(`Operator credential file must be owner-only (0600): ${file}`);
    }
  }
  const saved = parseEnv(readFileSync(config.envFile, "utf8"));
  const token = process.env.CLOUDFLARE_API_TOKEN || process.env.CF_API_TOKEN || saved.CLOUDFLARE_API_TOKEN || saved.CF_API_TOKEN;
  if (!token?.trim()) throw new Error("The operator env file must supply CLOUDFLARE_API_TOKEN or CF_API_TOKEN.");
  const backupKey = readFileSync(config.backupKeyFile, "utf8").trim();
  parseBackupKey(backupKey);
  const environment = cleanSensitiveEnvironment();
  delete environment.CLOUDFLARE_API_TOKEN;
  delete environment.CF_API_TOKEN;
  const provisioningEnvironment = { ...environment, CLOUDFLARE_API_TOKEN: token, BUGSPRAY_TENANT_SECRETS_DIR: config.tenantSecretsDir };
  const deploymentEnvironment = { ...provisioningEnvironment, BUGSPRAY_BACKUP_KEY: backupKey };
  const run = (command: string, values: string[], cwd: string, capture = false, env: NodeJS.ProcessEnv = environment) => {
    const result = spawnSync(command, values, { cwd, env, encoding: "utf8", stdio: capture ? "pipe" : "inherit" });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`${command} ${values.join(" ")} failed; the onboarding state was retained.`);
    return result.stdout?.trim() || "";
  };
  const git = (cwd: string, values: string[]) => run("git", values, cwd, true);
  const pnpm = (cwd: string, values: string[], env = environment) => run("pnpm", values, cwd, false, env);

  if (args.mode === "deploy") {
    pnpm(root, ["exec", "tsx", "scripts/tenant-onboard.ts", ...argv], deploymentEnvironment);
    return;
  }

  const repository = z.object({ nameWithOwner: z.string(), url: z.url(), viewerPermission: z.string() }).parse(
    JSON.parse(run("gh", ["repo", "view", "--json", "nameWithOwner,url,viewerPermission"], root, true))
  );
  if (!["ADMIN", "MAINTAIN", "WRITE"].includes(repository.viewerPermission)) {
    throw new Error("GitHub write access is required to publish the tenant manifest PR.");
  }
  git(root, ["fetch", "--quiet", "origin", "main"]);
  const origin = git(root, ["remote", "get-url", "origin"]);
  if (/^https?:\/\//.test(origin) && (new URL(origin).username || new URL(origin).password)) {
    throw new Error("Use a credential-free Git origin URL; keep GitHub credentials in the Git credential helper.");
  }
  const commonDirectory = realpathSync(git(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"]));
  const state = path.join(process.env.XDG_DATA_HOME || path.join(homedir(), ".local", "share"), "bugspray", "onboarding",
    repository.nameWithOwner.replaceAll("/", "--"), args.id);
  const operations = path.join(state, "operations");
  const release = path.join(state, "release");
  const branch = `ops/tenant-${args.id}`;
  const manifestPath = `tenants/${args.id}.json`;
  const checkouts = git(root, ["-c", "core.quotePath=false", "worktree", "list", "--porcelain"]).split("\n")
    .filter((field) => field.startsWith("worktree ")).map((field) => {
      const value = field.slice(9);
      return value.startsWith('"') ? JSON.parse(value) as string : value;
    });
  for (const storage of [config.tenantSecretsDir, config.backupDir]) {
    const directory = realpathSync(storage);
    for (const checkout of [...checkouts, operations, release]) {
      const location = existsSync(checkout) ? realpathSync(checkout) : path.resolve(checkout);
      if (directory === location || directory.startsWith(`${location}${path.sep}`)) {
        throw new Error("Tenant recovery and backup storage must be outside repository checkouts.");
      }
    }
  }
  mkdirSync(state, { recursive: true });
  const requestFile = path.join(state, "request.json");
  if (existsSync(requestFile)) {
    if (!isDeepStrictEqual(JSON.parse(readFileSync(requestFile, "utf8")), args)) {
      throw new Error("The onboarding arguments differ from the saved request; resume with the original owner and access options.");
    }
  } else {
    writeFileSync(requestFile, `${JSON.stringify(args, null, 2)}\n`, { flag: "wx", mode: 0o600 });
  }
  if (!existsSync(operations)) git(root, ["worktree", "add", "-b", branch, operations, "origin/main"]);
  if (realpathSync(git(operations, ["rev-parse", "--path-format=absolute", "--git-common-dir"])) !== commonDirectory ||
    git(operations, ["branch", "--show-current"]) !== branch) {
    throw new Error(`The onboarding worktree is not owned by this operation: ${operations}`);
  }
  const assertOperationsClean = () => {
    const changed = git(operations, ["status", "--porcelain", "--untracked-files=all"]).split("\n").filter(Boolean);
    if (changed.some((line) => line.slice(3) !== manifestPath)) {
      throw new Error(`Unrelated changes in ${operations}; preserve or move them before resuming.`);
    }
    const committed = git(operations, ["diff", "--name-only", "origin/main...HEAD"]);
    if (committed && committed !== manifestPath) {
      throw new Error("The onboarding branch must contain only the tenant manifest change.");
    }
  };
  assertOperationsClean();
  const list = z.array(pullSchema).parse(JSON.parse(run("gh", ["pr", "list", "--repo", repository.nameWithOwner,
    "--head", branch, "--state", "all", "--limit", "1", "--json", pullFields], operations, true)));
  let pull = list[0];
  pnpm(operations, ["install", "--frozen-lockfile"]);
  if (!pull) {
    pnpm(operations, ["exec", "tsx", "scripts/tenant-onboard.ts", ...argv], provisioningEnvironment);
    assertOperationsClean();
  }
  const manifest = JSON.parse(readFileSync(path.join(operations, manifestPath), "utf8"));
  const bundle = readTenantSecretBundle(path.join(config.tenantSecretsDir, `${args.id}.json`), args.id, args.ownerEmail);
  if (!bundle || bundle.accessServiceTokenId !== manifest.humanAccess?.serviceTokenId ||
    manifest.id !== args.id || manifest.name !== args.name || manifest.publicUrl !== `https://${args.hostname}` ||
    manifest.deploymentTier !== args.tier) {
    throw new Error("The provisioned manifest and recovery bundle do not match this onboarding request.");
  }
  pnpm(operations, ["exec", "tsx", "scripts/tenant.ts", "config", args.id]);

  if (!pull && git(operations, ["status", "--porcelain", "--", manifestPath])) {
    if (git(operations, ["diff", "--cached", "--name-only"]).split("\n").filter(Boolean).some((file) => file !== manifestPath)) {
      throw new Error("Only the generated tenant manifest may be staged for onboarding.");
    }
    git(operations, ["add", "--", manifestPath]);
    git(operations, ["commit", "-m", `Register the ${args.name} Bugspray tenant`, "-m",
      "Record the provisioned resource claims and access configuration after onboarding checks. Credentials remain in protected operator storage."]);
  }
  const matchesMain = () => isDeepStrictEqual(JSON.parse(git(root, ["show", `origin/main:${manifestPath}`])), manifest);
  const changedFromMain = git(operations, ["diff", "--name-only", "origin/main...HEAD"]);
  if (!pull && changedFromMain) {
    assertOperationsClean();
    git(operations, ["push", "-u", "origin", branch]);
    const bodyDirectory = mkdtempSync(path.join(tmpdir(), "bugspray-onboarding-pr-"));
    try {
      const body = path.join(bodyDirectory, "body.md");
      writeFileSync(body, `## Summary\n\n- **What:** Register the ${args.name} tenant at https://${args.hostname}.\n` +
        `- **Why:** The operator provisioned isolated tenant resources for ${args.ownerEmail}.\n` +
        "- **How:** Commit the generated resource and access claims. Credentials remain outside Git; deployment waits for merge and canary approval.\n\n" +
        "Onboarding completed provisioning checks and a deployment dry run. Deployment and first-owner sign-in remain pending.\n", { mode: 0o600 });
      const url = run("gh", ["pr", "create", "--repo", repository.nameWithOwner, "--base", "main", "--head", branch,
        "--title", `Register the ${args.name} tenant`, "--body-file", body], operations, true);
      pull = pullSchema.parse(JSON.parse(run("gh", ["pr", "view", url, "--repo", repository.nameWithOwner,
        "--json", pullFields], operations, true)));
    } finally {
      rmSync(bodyDirectory, { recursive: true });
    }
  }

  if (pull) {
    const head = git(operations, ["rev-parse", "HEAD"]);
    const url = pull.url;
    console.log(`Manifest PR: ${url}\nMerge this PR when ready. This command will continue after merge.`);
    while (true) {
      pull = pullSchema.parse(JSON.parse(run("gh", ["pr", "view", url, "--repo", repository.nameWithOwner,
        "--json", pullFields], operations, true)));
      if (pull.url !== url || !url.startsWith(`${repository.url}/pull/`) || pull.headRefOid !== head || pull.baseRefName !== "main") {
        throw new Error(`The manifest PR identity, head or base changed; review ${url} before resuming.`);
      }
      if (pull.state === "CLOSED") throw new Error(`Manifest PR was closed without merging: ${url}`);
      if (pull.state === "MERGED") break;
      await new Promise<void>((resolve) => setTimeout(resolve, 15_000));
    }
  }
  git(root, ["fetch", "--quiet", "origin", "main"]);
  if (!matchesMain()) throw new Error("The approved main manifest differs from the provisioned configuration; deployment stopped.");

  if (!existsSync(release)) {
    run("git", ["clone", "--branch", "main", "--single-branch", "--reference-if-able", root, "--dissociate", origin, release], root);
  }
  if (git(release, ["branch", "--show-current"]) !== "main" || git(release, ["status", "--porcelain"]) ||
    git(release, ["remote", "get-url", "origin"]) !== origin) {
    throw new Error(`The release checkout must remain clean on main with the expected origin: ${release}`);
  }
  git(release, ["pull", "--ff-only", "origin", "main"]);
  if (!isDeepStrictEqual(JSON.parse(readFileSync(path.join(release, manifestPath), "utf8")), manifest)) {
    throw new Error("The release checkout manifest differs from the approved configuration.");
  }
  pnpm(release, ["install", "--frozen-lockfile"]);
  pnpm(release, ["exec", "tsx", "scripts/tenant-onboard.ts", args.id, "--deploy", "--backup-dir", config.backupDir,
    ...(args.tier === "production" ? ["--canary", "canary"] : [])], deploymentEnvironment);
  console.log(`Tenant ready: https://${args.hostname}\nSign in as ${args.ownerEmail} to create the first owner.`);
}

async function main() {
  const argv = process.argv.slice(2);
  const args = parseOnboardArgs(argv);
  if (args.mode === "prepare" && args.tier === "production" && (!process.stdin.isTTY || !process.stdout.isTTY)) {
    throw new Error("Run tenant onboarding in an interactive terminal so you can approve the canary.");
  }
  await onboardTenant({ root: path.resolve(import.meta.dirname, ".."), argv });
}

await runMain(import.meta.url, main);
