import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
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

type ContainerApplication = { id: string; name: string };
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
  if (configFlag < 0) return path.join(root, "wrangler.jsonc");
  const configPath = args[configFlag + 1];
  if (!configPath || configPath.startsWith("-")) throw new Error("--config requires a Wrangler config path.");
  return path.resolve(root, configPath);
}

async function main() {
  const args = deployArguments(process.argv.slice(2));
  const config = JSON.parse(readFileSync(wranglerConfigPath(args), "utf8")) as WranglerConfig;
  const token = process.env.CLOUDFLARE_API_TOKEN?.trim() || process.env.CF_API_TOKEN?.trim();
  if (!token) throw new Error("CLOUDFLARE_API_TOKEN is required to verify the Container rollout.");

  const applicationName = containerApplicationName(config);
  const before = await latestRollout(config.account_id, applicationName, token);
  run("pnpm", ["exec", "wrangler", "deploy", ...args]);
  const after = await latestRollout(config.account_id, applicationName, token);
  if (!after || after.rollout.id === before?.rollout.id) {
    console.log("No Container rollout was created; deployment is complete.");
    return;
  }

  console.log(`Waiting for Container rollout ${after.rollout.id} to complete.`);
  await waitForRollout(config.account_id, after.application.id, after.rollout.id, token);
}

async function latestRollout(accountId: string, applicationName: string, token: string) {
  const applications = await cloudflare<ContainerApplication[]>(
    `${CLOUDFLARE_API_BASE}/accounts/${accountId}/containers/applications?name=${encodeURIComponent(applicationName)}`,
    token
  );
  const application = applications.find((candidate) => candidate.name === applicationName);
  if (!application) return null;
  const rollouts = await cloudflare<ContainerRollout[]>(
    `${CLOUDFLARE_API_BASE}/accounts/${accountId}/containers/applications/${application.id}/rollouts`,
    token
  );
  return rollouts[0] ? { application, rollout: rollouts[0] } : null;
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
