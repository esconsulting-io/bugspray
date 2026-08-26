/// <reference types="@cloudflare/workers-types" />

import { RUNNER_ACTIVE_LIMIT, RUNNER_TOKEN_TTL_SECONDS } from "../../shared/types.js";

export const RUNNER_CAPACITY_RETRY_DELAY_SECONDS = 15;

export type BugsprayBindings = {
  ASSETS: Fetcher;
  ARTIFACTS: R2Bucket;
  DB: D1Database;
  REPRO_QUEUE: Queue<RunnerQueueMessage>;
  REPRO_CONTAINER: DurableObjectNamespace;
  INTEGRATION_BROKER?: Fetcher;
  BUGSPRAY_ADMIN_PASSWORD?: string;
  BUGSPRAY_ACCESS_AUD?: string;
  BUGSPRAY_ACCESS_TEAM_DOMAIN?: string;
  BUGSPRAY_ACCEPT_LEGACY_RUNNER_CALLBACKS?: string;
  BUGSPRAY_BOOTSTRAP_OWNER_EMAIL?: string;
  BUGSPRAY_BROKER_PUBLIC_JWK?: string;
  BUGSPRAY_BROKER_PUBLIC_URL?: string;
  BUGSPRAY_BROKER_TOKEN?: string;
  BUGSPRAY_DATA_KEY: string;
  BUGSPRAY_ENFORCE_PUBLIC_ORIGIN?: string;
  BUGSPRAY_HUMAN_AUTH_MODE?: string;
  BUGSPRAY_RELEASE_SHA?: string;
  BUGSPRAY_SUSPENDED?: string;
  BUGSPRAY_TENANT_ID: string;
  BUGSPRAY_TENANT_NAME: string;
  CF_ACCESS_CLIENT_ID?: string;
  CF_ACCESS_CLIENT_SECRET?: string;
  BUGSPRAY_GITHUB_APP_ID?: string;
  BUGSPRAY_GITHUB_APP_SLUG?: string;
  BUGSPRAY_GITHUB_APP_PRIVATE_KEY?: string;
  BUGSPRAY_GITHUB_WEBHOOK_SECRET?: string;
  GITHUB_API_URL?: string;
  BUGSPRAY_LINEAR_CLIENT_ID?: string;
  BUGSPRAY_LINEAR_CLIENT_SECRET?: string;
  LINEAR_API_URL?: string;
  LINEAR_OAUTH_URL?: string;
  BUGSPRAY_SLACK_CLIENT_ID?: string;
  BUGSPRAY_SLACK_CLIENT_SECRET?: string;
  SLACK_API_URL?: string;
  QA_SUITE_PUBLIC_URL: string;
  QA_SUITE_TOKEN: string;
};

export type RunnerQueueMessage = {
  jobId: string;
  tenantId?: string;
  token: string;
};

export type SqlValue = string | number | null;

export async function first<T extends Record<string, unknown>>(
  db: D1Database,
  sql: string,
  values: SqlValue[] = []
) {
  return db.prepare(sql).bind(...values).first<T>();
}

export async function all<T extends Record<string, unknown>>(
  db: D1Database,
  sql: string,
  values: SqlValue[] = []
) {
  return (await db.prepare(sql).bind(...values).all<T>()).results;
}

export async function run(db: D1Database, sql: string, values: SqlValue[] = []) {
  return db.prepare(sql).bind(...values).run();
}

export function runnerTokenExpiration(now = Date.now()) {
  return new Date(now + RUNNER_TOKEN_TTL_SECONDS * 1000).toISOString();
}

export async function runnerCapacityAvailable(db: D1Database, jobId: string) {
  const row = await first<{ count: number; profile_count: number }>(
    db,
    `WITH target_profile AS (
      SELECT COALESCE(
        (SELECT auth_profile_id FROM runner_jobs WHERE id = ?),
        (SELECT findings.auth_profile_id
           FROM runner_jobs
           JOIN repro_runs ON repro_runs.id = runner_jobs.repro_run_id
           JOIN findings ON findings.id = repro_runs.finding_id
          WHERE runner_jobs.id = ?),
        (SELECT auth_profile_id FROM discovery_sessions WHERE id = ?)
      ) AS id
    )
    SELECT
      (SELECT COUNT(*) FROM runner_jobs WHERE status IN ('starting', 'running') AND id != ?) +
      (SELECT COUNT(*) FROM discovery_sessions WHERE status IN ('starting', 'running') AND id != ?) AS count,
      (SELECT COUNT(*)
         FROM runner_jobs
         LEFT JOIN repro_runs ON repro_runs.id = runner_jobs.repro_run_id
         LEFT JOIN findings ON findings.id = repro_runs.finding_id
        WHERE runner_jobs.status IN ('starting', 'running')
          AND runner_jobs.id != ?
          AND COALESCE(runner_jobs.auth_profile_id, findings.auth_profile_id) = (SELECT id FROM target_profile)) +
      (SELECT COUNT(*)
         FROM discovery_sessions
        WHERE status IN ('starting', 'running')
          AND id != ?
          AND auth_profile_id = (SELECT id FROM target_profile)) AS profile_count`,
    [jobId, jobId, jobId, jobId, jobId, jobId, jobId]
  );
  return Number(row?.count || 0) < RUNNER_ACTIVE_LIMIT && Number(row?.profile_count || 0) === 0;
}

export async function runnerQueueState(db: D1Database, reproRunId: string) {
  const row = await first<{ runner_status: string | null; queue_position: number | null; active_workers: number }>(
    db,
    `WITH target AS (
       SELECT id, status, created_at
       FROM runner_jobs
       WHERE repro_run_id = ?
       ORDER BY created_at DESC
       LIMIT 1
     ),
     pending AS (
       SELECT id, created_at FROM runner_jobs WHERE status IN ('queued', 'starting')
       UNION ALL
       SELECT id, created_at FROM discovery_sessions WHERE status IN ('queued', 'starting')
     )
     SELECT
       (SELECT status FROM target) AS runner_status,
       CASE WHEN (SELECT status FROM target) IN ('queued', 'starting') THEN
         1 + (SELECT COUNT(*) FROM pending
              WHERE created_at < (SELECT created_at FROM target)
                 OR (created_at = (SELECT created_at FROM target) AND id < (SELECT id FROM target)))
       ELSE NULL END AS queue_position,
       (SELECT COUNT(*) FROM runner_jobs WHERE status IN ('starting', 'running')) +
       (SELECT COUNT(*) FROM discovery_sessions WHERE status IN ('starting', 'running')) AS active_workers`,
    [reproRunId]
  );
  return {
    runnerStatus: row?.runner_status === "starting" || row?.runner_status === "running"
      ? row.runner_status
      : "queued" as const,
    queuePosition: row?.queue_position === null || row?.queue_position === undefined
      ? null
      : Number(row.queue_position),
    activeWorkers: Number(row?.active_workers || 0),
    workerCapacity: RUNNER_ACTIVE_LIMIT
  };
}

export async function deferRunnerForCapacity(
  env: Pick<BugsprayBindings, "DB" | "REPRO_QUEUE">,
  message: RunnerQueueMessage,
  discovery: boolean,
  now = Date.now()
) {
  const deferred = await run(
    env.DB,
    discovery
      ? "UPDATE discovery_sessions SET token_expires_at = ? WHERE id = ? AND status IN ('queued', 'starting')"
      : "UPDATE runner_jobs SET token_expires_at = ? WHERE id = ? AND status IN ('queued', 'starting')",
    [runnerTokenExpiration(now), message.jobId]
  );
  if (!Number(deferred.meta.changes || 0)) return false;
  // A fresh delayed message keeps capacity waits out of the job's start-failure retry budget.
  await env.REPRO_QUEUE.send(message, { delaySeconds: RUNNER_CAPACITY_RETRY_DELAY_SECONDS });
  return true;
}

export function statement(db: D1Database, sql: string, values: SqlValue[] = []) {
  return db.prepare(sql).bind(...values);
}

export async function encryptJson(secret: string, value: unknown) {
  const key = await dataKey(secret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = new TextEncoder().encode(JSON.stringify(value));
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plaintext);
  return `v1.${base64Url(iv)}.${base64Url(new Uint8Array(ciphertext))}`;
}

export async function decryptJson<T>(secret: string, value: string): Promise<T> {
  const [version, ivValue, ciphertextValue] = value.split(".");
  if (version !== "v1" || !ivValue || !ciphertextValue) throw new Error("Encrypted value is malformed.");
  const key = await dataKey(secret);
  const plaintext = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: fromBase64Url(ivValue) },
    key,
    fromBase64Url(ciphertextValue)
  );
  return JSON.parse(new TextDecoder().decode(plaintext)) as T;
}

export async function hashToken(token: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return base64Url(new Uint8Array(digest));
}

function base64Url(value: Uint8Array) {
  let binary = "";
  for (const byte of value) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function fromBase64Url(value: string) {
  const padded = value.replaceAll("-", "+").replaceAll("_", "/").padEnd(Math.ceil(value.length / 4) * 4, "=");
  const binary = atob(padded);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

export function validateDataKey(secret: string) {
  try {
    if (!/^[A-Za-z0-9_-]+$/.test(secret) || fromBase64Url(secret).byteLength !== 32) throw new Error("invalid key");
  } catch {
    throw new Error("BUGSPRAY_DATA_KEY must be a base64url-encoded 32-byte key.");
  }
}

async function dataKey(secret: string) {
  validateDataKey(secret);
  const bytes = fromBase64Url(secret);
  return crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]);
}
