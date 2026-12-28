import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { runCommandLine } from "./command-line.js";
import { repositoryRoot, tenantManifestPath } from "./operations-paths.js";
import { assertReleaseCheckout } from "./release-checkout.js";
import { cleanSensitiveEnvironment } from "./sensitive-environment.js";

// Build the runner image once per app SHA; tenant configs then reference it via BUGSPRAY_CONTAINER_IMAGE
// instead of rebuilding Dockerfile.repro on every `wrangler deploy`.
export const containerImageEnvironmentName = "BUGSPRAY_CONTAINER_IMAGE";
export const containerRepository = "bugspray-repro";
const registry = "registry.cloudflare.com";
const accountPattern = /^[a-f0-9]{32}$/;
const shaPattern = /^[a-f0-9]{40}$/;

export function containerImageReference(accountId: string, sha: string) {
  if (!accountPattern.test(accountId)) throw new Error("Container image account id must be 32 lowercase hex characters.");
  if (!shaPattern.test(sha)) throw new Error("Container image tag must be a full 40-character Git SHA.");
  return `${registry}/${accountId}/${containerRepository}:${sha}`;
}

// Renderer gate: a prebuilt ref must name this tenant's account registry and exactly the release commit.
export function assertContainerImage(image: string, accountId: string, sha: string) {
  const match = new RegExp(`^${registry.replaceAll(".", "\\.")}/([a-f0-9]{32})/${containerRepository}:([a-f0-9]{40})$`).exec(image);
  if (!match) {
    throw new Error(`${containerImageEnvironmentName} must be ${registry}/<account-id>/${containerRepository}:<40-hex SHA>.`);
  }
  if (match[1] !== accountId) throw new Error(`${containerImageEnvironmentName} belongs to another Cloudflare account than this tenant.`);
  if (match[2] !== sha) throw new Error(`${containerImageEnvironmentName} tag ${match[2]} does not match the release commit ${sha}.`);
  return image;
}

// Unset keeps the Dockerfile build; any set value (including empty) must validate.
export function renderedContainerImage(accountId: string, sha: string, environment = process.env) {
  const image = environment[containerImageEnvironmentName];
  return image === undefined ? "../../Dockerfile.repro" : assertContainerImage(image, accountId, sha);
}

// Wrangler may print banners alongside --json output; take the JSON array that follows them.
export function listedTags(stdout: string) {
  const start = stdout.search(/^\s*\[/m);
  if (start < 0) throw new Error("Wrangler did not return a JSON image list.");
  const parsed = JSON.parse(stdout.slice(start)) as unknown;
  if (!Array.isArray(parsed)) throw new Error("Wrangler returned an invalid image list.");
  const entry = parsed.find((item): item is { name: string; tags: unknown } => item?.name === containerRepository);
  return Array.isArray(entry?.tags) ? entry.tags.filter((tag): tag is string => typeof tag === "string") : [];
}

export type ImageCommandRunner = (command: string, args: string[], options?: { capture?: boolean; input?: string }) => string;

export function publishReleaseImage(accountId: string, sha: string, run: ImageCommandRunner, dockerfile?: () => string) {
  const ref = containerImageReference(accountId, sha);
  const exists = () => listedTags(run("pnpm", [
    "exec", "wrangler", "containers", "images", "list", "--json", "--filter", `^${accountId}/${containerRepository}$`
  ], { capture: true })).includes(sha);
  if (exists()) {
    console.error(`Runner image ${ref} already exists; skipping build.`);
    return ref;
  }
  if (!dockerfile) throw new Error(`Missing runner image ${ref}. Release the canary in this account first.`);
  const localTag = `${containerRepository}:${sha}`;
  console.error(`Building runner image ${localTag} from Dockerfile.repro.`);
  // Mirrors wrangler deploy's own build: piped Dockerfile, repository-root context and .dockerignore.
  run("docker", ["build", "--load", "-t", localTag, "--platform", "linux/amd64", "--provenance=false", "-f", "-", "."], {
    input: dockerfile()
  });
  run("pnpm", ["exec", "wrangler", "containers", "push", localTag]);
  if (!exists()) throw new Error(`Pushed ${ref} but the registry does not list it.`);
  return ref;
}

async function main() {
  const args = process.argv.slice(2);
  const [id, ...extra] = args[0] === "--" ? args.slice(1) : args;
  const reuseOnly = extra.length === 1 && extra[0] === "--reuse-only";
  if (!id || (extra.length && !reuseOnly)) throw new Error("Usage: pnpm release:image -- <tenant-id> [--reuse-only]");
  const manifest = JSON.parse(readFileSync(tenantManifestPath(id), "utf8")) as { id?: unknown; accountId?: unknown };
  if (manifest.id !== id || typeof manifest.accountId !== "string" || !accountPattern.test(manifest.accountId)) {
    throw new Error(`Tenant manifest ${id} has no valid id/accountId.`);
  }
  const accountId = manifest.accountId;
  // The SHA tag is a permanent cache key: only build reviewed, clean, merged commits.
  const sha = assertReleaseCheckout("Runner image releases");
  const environment = { ...cleanSensitiveEnvironment(), CLOUDFLARE_ACCOUNT_ID: accountId };
  const run: ImageCommandRunner = (command, commandArgs, options = {}) => {
    const result = spawnSync(command, commandArgs, {
      cwd: repositoryRoot,
      encoding: "utf8",
      env: environment,
      input: options.input,
      // Child output goes to stderr so the image ref stays the last stdout line.
      stdio: [options.input === undefined ? "ignore" : "pipe", options.capture ? "pipe" : 2, 2]
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`${command} ${commandArgs.slice(0, 4).join(" ")} failed with exit code ${result.status}.`);
    return result.stdout || "";
  };
  const ref = publishReleaseImage(accountId, sha, run, reuseOnly ? undefined : () => readFileSync(path.join(repositoryRoot, "Dockerfile.repro"), "utf8"));
  console.log(ref);
}

await runCommandLine(import.meta.url, main);
