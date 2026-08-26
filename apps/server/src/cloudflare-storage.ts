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

/**
 * The auth profile a job's browser will drive, or null when it needs none.
 *
 * Resolved on its own and then bound as a value, so the admission predicate below can be one
 * expression rather than a query shape. It is a property of the job and not of the pool: a
 * `validate_auth` job names its profile directly, while migration 0027 forbids a `repro` job from
 * naming one at all, so a replay only ever inherits its finding's.
 */
async function runnerAuthProfileId(db: D1Database, jobId: string): Promise<string | null> {
  const row = await first<{ id: string | null }>(
    db,
    `SELECT COALESCE(
       (SELECT auth_profile_id FROM runner_jobs WHERE id = ?),
       (SELECT findings.auth_profile_id
          FROM runner_jobs
          JOIN repro_runs ON repro_runs.id = runner_jobs.repro_run_id
          JOIN findings ON findings.id = repro_runs.finding_id
         WHERE runner_jobs.id = ?),
       (SELECT auth_profile_id FROM discovery_sessions WHERE id = ?)
     ) AS id`,
    [jobId, jobId, jobId]
  );
  return (row?.id as string | null) ?? null;
}

/**
 * True when the pool can admit one more job on behalf of the bound job id.
 *
 * Two independent conditions, and the second is not a refinement of the first.
 * `RUNNER_ACTIVE_LIMIT` bounds how many containers run at once, which is what `max_instances`
 * has to serve. The per-profile term bounds how many browsers drive one stored session: two jobs
 * carrying the same auth profile share its cookies, and whichever logs in second invalidates the
 * first, so they must never overlap however much room the pool has.
 *
 * A single SQL expression rather than a helper that returns a boolean, because the caller needs to
 * evaluate it inside the same statement that claims the slot. Placeholders, in order:
 * jobId, jobId, profileId, jobId, profileId, jobId, profileId.
 */
const RUNNER_CAPACITY_PREDICATE = `
      (SELECT COUNT(*) FROM runner_jobs WHERE status IN ('starting', 'running') AND id != ?) +
      (SELECT COUNT(*) FROM discovery_sessions WHERE status IN ('starting', 'running') AND id != ?)
        < ${RUNNER_ACTIVE_LIMIT}
      AND (? IS NULL OR
        (SELECT COUNT(*)
           FROM runner_jobs
           LEFT JOIN repro_runs ON repro_runs.id = runner_jobs.repro_run_id
           LEFT JOIN findings ON findings.id = repro_runs.finding_id
          WHERE runner_jobs.status IN ('starting', 'running')
            AND runner_jobs.id != ?
            AND COALESCE(runner_jobs.auth_profile_id, findings.auth_profile_id) = ?) +
        (SELECT COUNT(*)
           FROM discovery_sessions
          WHERE status IN ('starting', 'running')
            AND id != ?
            AND auth_profile_id = ?) = 0)`;

/**
 * Whether a job could start right now. Read-only, so it reports the pool's state rather than
 * reserving anything -- `claimRunnerSlot` is what a queue consumer admits a job with.
 */
export async function runnerCapacityAvailable(db: D1Database, jobId: string) {
  const profileId = await runnerAuthProfileId(db, jobId);
  const row = await first<{ admissible: number }>(
    db,
    `SELECT CASE WHEN ${RUNNER_CAPACITY_PREDICATE} THEN 1 ELSE 0 END AS admissible`,
    [jobId, jobId, profileId, jobId, profileId, jobId, profileId]
  );
  return Number(row?.admissible || 0) === 1;
}

/**
 * Why a job was or was not admitted. `unavailable` covers every reason that is not the pool being
 * full -- another delivery already started it, or it was cancelled while queued -- and those must
 * be dropped rather than retried.
 */
export type RunnerAdmission = "claimed" | "no_capacity" | "unavailable";

/**
 * Takes a slot for a job and marks it starting, in one statement.
 *
 * The test and the claim have to be the same write. Reading capacity and then claiming it is a
 * race that `max_concurrency: 1` was hiding: two consumer invocations both see three active jobs,
 * both conclude there is room for a fourth, and both start one -- which overruns the container
 * `max_instances` the pool is sized for and, worse, puts two browsers on one stored auth session.
 * A conditional UPDATE cannot interleave that way, so the queue's concurrency is free to match
 * `RUNNER_ACTIVE_LIMIT` instead of serialising every batch to make this check safe.
 *
 * The status transitions are exactly the ones the caller used to perform itself, so a re-delivery
 * that recovers a job stranded in `starting` still does.
 */
export async function claimRunnerSlot(
  db: D1Database,
  jobId: string,
  discovery: boolean
): Promise<RunnerAdmission> {
  const table = discovery ? "discovery_sessions" : "runner_jobs";
  const profileId = await runnerAuthProfileId(db, jobId);
  const claimed = await run(
    db,
    `UPDATE ${table} SET status = 'starting', error = NULL
      WHERE id = ? AND status IN ('queued', 'starting') AND ${RUNNER_CAPACITY_PREDICATE}`,
    [jobId, jobId, jobId, profileId, jobId, profileId, jobId, profileId]
  );
  if (Number(claimed.meta.changes || 0)) return "claimed";
  // Nothing changed, for one of two reasons that must not be treated alike: a full pool has to
  // wait and be redelivered, while a job that is no longer waiting has to be dropped. Only this
  // losing path pays for the extra read.
  const row = await first<{ status: string }>(db, `SELECT status FROM ${table} WHERE id = ?`, [jobId]);
  const status = String(row?.status || "");
  return status === "queued" || status === "starting" ? "no_capacity" : "unavailable";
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
