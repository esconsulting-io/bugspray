import { spawnSync } from "node:child_process";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const root = path.resolve(import.meta.dirname, "..");
const CLOUDFLARE_API_BASE = "https://api.cloudflare.com/client/v4";
const POLL_INTERVAL_MS = 5_000;
const MAX_ROLLOUT_WAIT_MS = 15 * 60 * 1_000;
const MAX_CLOUDFLARE_READ_ATTEMPTS = 3;

type WranglerConfig = {
  account_id: string;
  name: string;
  containers: Array<{ class_name: string; name?: string }>;
};

type ContainerRollout = {
  id: string;
  status: string;
  progress?: { target_version_percentage?: number };
};

export function containerApplicationName(config: WranglerConfig) {
  const container = config.containers[0];
  if (!container) throw new Error("wrangler.jsonc must configure a Container application.");
  return container.name || `${config.name}-${container.class_name.toLowerCase()}`;
}

export function classifyRolloutStatus(status: string) {
  if (status === "pending" || status === "progressing") return "wait";
  if (status === "completed" || status === "replaced") return "success";
  if (status === "reverted") return "failure";
  throw new Error(`Cloudflare returned an unknown container rollout status: ${status}`);
}

export function deployArguments(values: string[]) {
  return values[0] === "--" ? values.slice(1) : values;
}

export function wranglerConfigPath(args: string[]) {
  const configFlag = args.indexOf("--config");
  if (configFlag < 0) throw new Error("Select an explicit --config path; root wrangler.jsonc is a local template.");
  const configPath = args[configFlag + 1];
  if (!configPath || configPath.startsWith("-")) throw new Error("--config requires a Wrangler config path.");
  return path.resolve(root, configPath);
}

// Keep production releases on the same backup, canary, checkout and verification path.
async function main() {
  const args = deployArguments(process.argv.slice(2));
  if (!args.length || args.some((arg) => /^(--config|-c|--env|-e)(=|$)/.test(arg))) {
    throw new Error("Select tenant IDs: pnpm cloudflare:deploy -- <tenant-id> --backup-dir /private/backups --canary <canary-id>. Raw config deployment is unsupported; use release:tenants for the reviewed release path.");
  }
  run("pnpm", ["exec", "tsx", "scripts/release.ts", ...args, "--deploy"]);
}

export async function waitForRollout(accountId: string, applicationId: string, rolloutId: string, token: string) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < MAX_ROLLOUT_WAIT_MS) {
    const rollouts = await cloudflare<ContainerRollout[]>(
      `${CLOUDFLARE_API_BASE}/accounts/${accountId}/containers/applications/${applicationId}/rollouts`,
      token
    );
    const rollout = rollouts.find((candidate) => candidate.id === rolloutId);
    if (!rollout) {
      await wait(POLL_INTERVAL_MS);
      continue;
    }
    const state = classifyRolloutStatus(rollout.status);
    const progress = rollout.progress?.target_version_percentage;
    console.log(`Container rollout is ${rollout.status}${progress === undefined ? "" : ` (${progress}%)`}.`);
    if (state === "success") return;
    if (state === "failure") throw new Error(`Container rollout ${rolloutId} was reverted.`);
    await wait(POLL_INTERVAL_MS);
  }
  throw new Error(`Container rollout ${rolloutId} did not complete within 15 minutes.`);
}

export async function cloudflare<T>(url: string, token: string, retryDelayMs = POLL_INTERVAL_MS) {
  for (let attempt = 1; ; attempt++) {
    let response: Response;
    try {
      response = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    } catch (error) {
      if (attempt >= MAX_CLOUDFLARE_READ_ATTEMPTS) throw error;
      console.warn(`Cloudflare rollout check request failed; retrying (${attempt + 1}/${MAX_CLOUDFLARE_READ_ATTEMPTS}).`);
      await wait(retryDelayMs);
      continue;
    }
    const body = await response.json().catch(() => null) as {
      success?: boolean;
      result?: T;
      errors?: Array<{ message?: string }>;
    } | null;
    if (response.ok && body?.success === true && body.result !== undefined) return body.result;
    if ((response.status === 429 || response.status >= 500) && attempt < MAX_CLOUDFLARE_READ_ATTEMPTS) {
      console.warn(`Cloudflare rollout check returned HTTP ${response.status}; retrying (${attempt + 1}/${MAX_CLOUDFLARE_READ_ATTEMPTS}).`);
      await wait(retryDelayMs);
      continue;
    }
    const detail = body?.errors?.map((error) => error.message).filter(Boolean).join("; ");
    throw new Error(`Cloudflare rollout check failed${detail ? `: ${detail}` : ` with HTTP ${response.status}`}.`);
  }
}

function run(command: string, args: string[]) {
  const result = spawnSync(command, args, { cwd: root, env: process.env, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed with exit code ${result.status}.`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  await main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
