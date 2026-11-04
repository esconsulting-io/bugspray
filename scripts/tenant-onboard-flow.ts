import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { isDeepStrictEqual, parseEnv } from "node:util";
import { z } from "zod";
import { runCommandLine } from "./command-line.js";
import { parseOnboardArgs } from "./tenant-onboard.js";
import { readTenantSecretBundle } from "./tenant-secret-store.js";
import { cleanSensitiveEnvironment } from "./sensitive-environment.js";

const absolutePath = z.string().refine(path.isAbsolute, "Operator paths must be absolute.");
const operatorSchema = z.object({ operationsDir: absolutePath, envFile: absolutePath, tenantSecretsDir: absolutePath }).strict();
const pullSchema = z.object({
  url: z.url(), state: z.enum(["OPEN", "CLOSED", "MERGED"]),
  headRefOid: z.string().regex(/^[a-f0-9]{40}$/), baseRefName: z.string()
});
const pullFields = "url,state,headRefOid,baseRefName";
const workflowPath = ".github/workflows/bugspray-release.yml";

/** Provision using the selected application checkout and publish private metadata for review. No release is dispatched. */
export function onboardTenant({ root, argv }: { root: string; argv: string[] }) {
  const args = parseOnboardArgs(argv);
  if (args.mode === "deploy") {
    throw new Error("Use the infrastructure Bugspray release workflow for hosted deployments; tenant:onboard only provisions and opens a configuration PR.");
  }
  const configFile = path.join(process.env.XDG_CONFIG_HOME || path.join(homedir(), ".config"), "bugspray", "operator.json");
  if (!existsSync(configFile)) throw new Error(`Configure ${configFile} first; see docs/deployment.md#operator-configuration.`);
  const config = operatorSchema.parse(JSON.parse(readFileSync(configFile, "utf8")));
  for (const file of [configFile, config.envFile]) {
    if (!statSync(file).isFile() || (statSync(file).mode & 0o077)) {
      throw new Error(`Operator credential file must be owner-only (0600): ${file}`);
    }
  }
  const saved = parseEnv(readFileSync(config.envFile, "utf8"));
  const token = process.env.CLOUDFLARE_API_TOKEN || process.env.CF_API_TOKEN || saved.CLOUDFLARE_API_TOKEN || saved.CF_API_TOKEN;
  if (!token?.trim()) throw new Error("The operator env file must supply CLOUDFLARE_API_TOKEN or CF_API_TOKEN.");
  const environment = cleanSensitiveEnvironment();
  delete environment.CLOUDFLARE_API_TOKEN;
  delete environment.CF_API_TOKEN;
  delete environment.BUGSPRAY_OPERATIONS_DIR;
  delete environment.GH_REPO;
  const run = (command: string, values: string[], cwd: string, capture = false, env: NodeJS.ProcessEnv = environment) => {
    const result = spawnSync(command, values, { cwd, env, encoding: "utf8", stdio: capture ? "pipe" : "inherit" });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`${command} ${values.join(" ")} failed; the onboarding state was retained.`);
    return result.stdout?.trimEnd() || "";
  };
  const git = (cwd: string, values: string[]) => run("git", values, cwd, true);
  const source = realpathSync(config.operationsDir);
  const infrastructure = realpathSync(git(source, ["rev-parse", "--show-toplevel"]));
  if (source !== path.join(infrastructure, "bugspray")) {
    throw new Error("operationsDir must select the private infrastructure checkout's bugspray directory.");
  }
  const origin = git(infrastructure, ["remote", "get-url", "origin"]);
  if (/^https?:\/\//.test(origin) && (new URL(origin).username || new URL(origin).password)) {
    throw new Error("Use a credential-free Git origin URL; keep GitHub credentials in the Git credential helper.");
  }
  const repository = z.object({ nameWithOwner: z.string(), url: z.url(), viewerPermission: z.string(), isPrivate: z.boolean() }).parse(
    JSON.parse(run("gh", ["repo", "view", origin, "--json", "nameWithOwner,url,viewerPermission,isPrivate"], infrastructure, true))
  );
  if (!repository.isPrivate || !["ADMIN", "MAINTAIN", "WRITE"].includes(repository.viewerPermission)) {
    throw new Error("A private infrastructure repository with GitHub write access is required for tenant configuration.");
  }
  git(infrastructure, ["fetch", "--quiet", "origin", "dev"]);
  const statePath = path.join(process.env.XDG_DATA_HOME || path.join(homedir(), ".local", "share"), "bugspray", "onboarding",
    repository.nameWithOwner.replaceAll("/", "--"), args.id);
  mkdirSync(statePath, { recursive: true, mode: 0o700 });
  const state = realpathSync(statePath);
  const operations = path.join(state, "operations");
  const branch = `ops/bugspray-tenant-${args.id}`;
  const manifestPath = `bugspray/tenants/${args.id}.json`;
  const allowedFiles = new Set([manifestPath, workflowPath]);
  const worktrees = (checkout: string) => git(checkout, ["-c", "core.quotePath=false", "worktree", "list", "--porcelain"]).split("\n")
    .filter((field) => field.startsWith("worktree ")).map((field) => {
      const value = field.slice(9);
      return value.startsWith('"') ? JSON.parse(value) as string : value;
    });
  const applicationCheckouts = worktrees(root);
  const infrastructureCheckouts = worktrees(infrastructure);
  for (const [directory, checkouts] of [
    [source, applicationCheckouts], [operations, applicationCheckouts],
    [realpathSync(config.tenantSecretsDir), [...applicationCheckouts, ...infrastructureCheckouts, operations]]
  ] as const) {
    for (const checkout of checkouts) {
      const location = existsSync(checkout) ? realpathSync(checkout) : path.resolve(checkout);
      const storage = existsSync(directory) ? realpathSync(directory) : path.resolve(directory);
      if (storage === location || storage.startsWith(`${location}${path.sep}`)) {
        throw new Error("Private operations must be separate from the application; recovery storage must be outside all repository checkouts.");
      }
    }
  }
  const requestFile = path.join(state, "request.json");
  if (existsSync(requestFile)) {
    if (!isDeepStrictEqual(JSON.parse(readFileSync(requestFile, "utf8")), args)) {
      throw new Error("The onboarding arguments differ from the saved request; resume with the original owner and access options.");
    }
  } else {
    if (git(infrastructure, ["ls-tree", "--name-only", "origin/dev", "--", manifestPath])) {
      throw new Error("This tenant is already registered in infrastructure dev; use its reviewed operations workflow.");
    }
    writeFileSync(requestFile, `${JSON.stringify(args, null, 2)}\n`, { flag: "wx", mode: 0o600 });
  }
  if (!existsSync(operations)) git(infrastructure, ["worktree", "add", "-b", branch, operations, "origin/dev"]);
  if (realpathSync(git(operations, ["rev-parse", "--path-format=absolute", "--git-common-dir"])) !==
      realpathSync(git(infrastructure, ["rev-parse", "--path-format=absolute", "--git-common-dir"])) ||
    git(operations, ["branch", "--show-current"]) !== branch) {
    throw new Error(`The onboarding worktree is not owned by this operation: ${operations}`);
  }
  if (git(operations, ["remote", "get-url", "--push", "--all", "origin"]) !== origin) {
    throw new Error("The infrastructure push destination must match its validated private origin.");
  }
  const assertOperationsClean = () => {
    const changed = git(operations, ["status", "--porcelain", "--untracked-files=all"]).split("\n").filter(Boolean);
    const committed = git(operations, ["diff", "--name-only", "origin/dev...HEAD"]).split("\n").filter(Boolean);
    if (changed.some((line) => !allowedFiles.has(line.slice(3))) || committed.some((file) => !allowedFiles.has(file))) {
      throw new Error(`Unrelated changes in ${operations}; only the tenant manifest and release workflow may change.`);
    }
  };
  assertOperationsClean();
  const pulls = z.array(pullSchema).parse(JSON.parse(run("gh", ["pr", "list", "--repo", repository.nameWithOwner,
    "--head", branch, "--state", "all", "--limit", "1", "--json", pullFields], operations, true)));
  let pull = pulls[0];
  const assertPull = () => {
    if (!pull) return;
    if (!pull.url.startsWith(`${repository.url}/pull/`) || pull.headRefOid !== git(operations, ["rev-parse", "HEAD"]) || pull.baseRefName !== "dev") {
      throw new Error("The configuration PR identity, head or base changed; review it before resuming.");
    }
    if (pull.state === "CLOSED") throw new Error(`Configuration PR was closed without merging: ${pull.url}`);
  };
  assertPull();
  if (pull && git(operations, ["status", "--porcelain", "--untracked-files=all"])) {
    throw new Error("The published configuration has local changes; preserve or review them before resuming.");
  }
  const privateEnvironment: NodeJS.ProcessEnv = { ...environment, BUGSPRAY_OPERATIONS_DIR: path.join(operations, "bugspray") };
  delete privateEnvironment.GH_TOKEN;
  delete privateEnvironment.GITHUB_TOKEN;
  if (!pull) {
    const workflow = readFileSync(path.join(operations, workflowPath), "utf8");
    // Fail closed if the infrastructure workflow no longer uses a flat tenant choice list.
    const choices = /^(      tenant:\r?\n(?:        [^\n]*\r?\n)*?        options: )\[([a-z0-9, -]+)\](\r?)$/m;
    if (!choices.test(workflow)) throw new Error("The release workflow tenant choices changed format; update them deliberately before onboarding.");
    run("pnpm", ["exec", "tsx", "scripts/tenant-onboard.ts", ...argv], root, false,
      { ...privateEnvironment, CLOUDFLARE_API_TOKEN: token, BUGSPRAY_TENANT_SECRETS_DIR: config.tenantSecretsDir });
    assertOperationsClean();
    writeFileSync(path.join(operations, workflowPath), workflow.replace(choices, (_, prefix, values, ending) =>
      `${prefix}[${[...new Set([...values.split(",").map((value: string) => value.trim()), args.id])].join(", ")}]${ending}`));
  }
  const manifest = JSON.parse(readFileSync(path.join(operations, manifestPath), "utf8"));
  const bundle = readTenantSecretBundle(path.join(config.tenantSecretsDir, `${args.id}.json`), args.id, args.ownerEmail);
  if (!bundle || bundle.accessServiceTokenId !== manifest.humanAccess?.serviceTokenId ||
    manifest.id !== args.id || manifest.name !== args.name || manifest.publicUrl !== `https://${args.hostname}` || manifest.deploymentTier !== args.tier) {
    throw new Error("The provisioned manifest and recovery bundle do not match this onboarding request.");
  }
  run("pnpm", ["exec", "tsx", "scripts/tenant.ts", "config", args.id], root, false, privateEnvironment);
  run("python3", ["bugspray/operations.py", "validate"], operations, false, privateEnvironment);
  if (!pull) {
    assertOperationsClean();
    git(operations, ["add", "--", manifestPath, workflowPath]);
    if (git(operations, ["diff", "--cached", "--name-only"])) {
      git(operations, ["commit", "-m", `Register the ${args.name} Bugspray tenant`, "-m",
        "Record provisioned resource claims and the manual release workflow choice. Credentials remain in protected operator storage; CI identity setup and release remain separate reviewed operations."]);
    }
    git(operations, ["push", "-u", "origin", branch]);
    const bodyDirectory = mkdtempSync(path.join(tmpdir(), "bugspray-onboarding-pr-"));
    try {
      const body = path.join(bodyDirectory, "body.md");
      writeFileSync(body, `## Summary\n\n- **What:** Register ${args.name} at https://${args.hostname} and add its manual release choice.\n` +
        `- **Why:** The operator provisioned isolated tenant resources for ${args.ownerEmail}.\n` +
        "- **How:** Store resource and access claims in private infrastructure dev. Existing provisioning checks and private metadata validation passed; review the intended account and resource ownership before merging.\n\n" +
        "Before release, deliberately provision a separate CI Access verification identity/policy, record its claims and configure the protected environment secret. Preserve existing human/runner access and tenant keys. Follow bugspray/README.md for config, verify, plan, separately observed canary and production release. No deployment, CI credential setup or first-owner sign-in is completed by this PR.\n", { mode: 0o600 });
      const url = run("gh", ["pr", "create", "--repo", repository.nameWithOwner, "--base", "dev", "--head", branch,
        "--title", `Register the ${args.name} Bugspray tenant`, "--body-file", body], operations, true);
      pull = pullSchema.parse(JSON.parse(run("gh", ["pr", "view", url, "--repo", repository.nameWithOwner, "--json", pullFields], operations, true)));
    } finally {
      rmSync(bodyDirectory, { recursive: true });
    }
    assertPull();
  }
  console.log(`Configuration PR (${pull.state}): ${pull.url}\nReview and merge into infrastructure dev.\n` +
    `Release guide: ${repository.url}/blob/dev/bugspray/README.md\n` +
    `Release workflow: ${repository.url}/actions/workflows/bugspray-release.yml\n` +
    "Before release, configure the tenant's separate CI verification identity and protected environment secret. Then follow config, verify, plan, a separately observed canary at the selected application SHA, and production release.\n" +
    "No release was dispatched. Keep the recovery bundle in managed secret storage.");
}

await runCommandLine(import.meta.url, () => onboardTenant({ root: path.resolve(import.meta.dirname, ".."), argv: process.argv.slice(2) }));
