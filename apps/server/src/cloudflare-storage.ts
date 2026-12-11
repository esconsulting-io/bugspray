/// <reference types="@cloudflare/workers-types" />

import { base64Url, sha256TextBase64Url } from "../../shared/crypto.js";
import { DISCOVERY_ACTIVE_LIMIT, RUNNER_ACTIVE_LIMIT, RUNNER_TOKEN_TTL_SECONDS } from "../../shared/types.js";

export const RUNNER_CAPACITY_RETRY_DELAY_SECONDS = 15;
export const RUNNER_CLAIM_TTL_SECONDS = 2 * 60;

export type BugsprayBindings = import("./fix-agent.js").FixAgentEnvironment & {
  AI?: Ai;
  BUGSPRAY_UI_REVIEW_PROJECTS?: string;
  /** Secret JSON registry of app-owned disposable test adapters, bound to profile and exact origin. */
  BUGSPRAY_TEST_TENANT_ADAPTERS?: string;
  BUGSPRAY_AUTOMATIC_PR_ENABLED?: string;
  /** Tenant-manifest registered-suites policy (JSON). Absent: the Syncly standing policy path. */
  BUGSPRAY_AUTOMATIC_PR_POLICY?: string;
  /** Tenant-manifest repositories gated beside the Settings one (JSON array of suiteRepositorySchema). */
  BUGSPRAY_SUITE_REPOSITORIES?: string;
  BUGSPRAY_SUITE_HOSTED_AI_ENABLED?: string;
  ASSETS: Fetcher;
  ARTIFACTS: R2Bucket;
  DB: D1Database;
  REPRO_QUEUE: Queue<ReproQueueMessage>;
  SLACK_ACTION_QUEUE: Queue<SlackActionQueueMessage>;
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
  BUGSPRAY_ENABLE_SURFACE_COVERAGE?: string;
  BUGSPRAY_DRAFT_RECOVERY_BLOCKS_DISCOVERY?: string;
  BUGSPRAY_HUMAN_AUTH_MODE?: string;
  BUGSPRAY_RELEASE_SHA?: string;
  BUGSPRAY_SUSPENDED?: string;
  BUGSPRAY_TENANT_ID: string;
  BUGSPRAY_TENANT_NAME: string;
  CF_ACCESS_CLIENT_ID?: string;
  CF_ACCESS_CLIENT_SECRET?: string;
  BUGSPRAY_SUITE_PRODUCT_ID?: string;
  BUGSPRAY_SUITE_PLANNING_POLICY?: string;
  BUGSPRAY_SUITE_MANIFEST_PATH?: string;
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
  BUGSPRAY_SLACK_SIGNING_SECRET?: string;
  BUGSPRAY_SLACK_AGENT_EVENTS_URL?: string;
  SLACK_API_URL?: string;
  QA_SUITE_PUBLIC_URL: string;
  QA_SUITE_TOKEN: string;
};

// `wake`: how many times this targeted wake found its PR busy and was re-sent (bounded; the sweep is the backstop).
// `afterRun`: sent for a completed workflow run; a pass that still finds the check collecting is re-sent too.
export type AutomaticPrQueueMessage = { kind: "automatic-pr"; tenantId: string; pullRequestNumber?: number; repositoryId?: number; wake?: number; afterRun?: boolean; jobId?: never; token?: never };
/** Re-scores one merge-risk head whose score read CI coverage as pending, after a workflow run for it completed. */
export type MergeRiskCoverageQueueMessage = { kind: "merge-risk-coverage"; tenantId: string; repositoryId: number; pullRequestNumber: number; candidate: string; jobId?: never; token?: never };
/** Runs the AI review for one scored merge-risk head (ai-review-runtime.ts). */
export type AiReviewQueueMessage = { kind: "ai-review"; tenantId: string; repositoryId: number; pullRequestNumber: number; candidate: string; jobId?: never; token?: never };
export type SlackActionQueueMessage = { kind: "slack-action" | "slack-retest"; tenantId: string; actionId: string; jobId?: never; token?: never };
/** Re-checks a gate run holding its replays for the preview; `poll` messages schedule the next check. */
export type PrGatePreviewQueueMessage = { kind: "pr-gate-preview"; tenantId: string; prRunId: string; poll: boolean; jobId?: never; token?: never };
/** Settles a gate run again after a replay report left it open. */
export type PrGateSettleQueueMessage = { kind: "pr-gate-settle"; tenantId: string; prRunId: string; jobId?: never; token?: never };
export type ReproQueueMessage =
  RunnerQueueMessage | AutomaticPrQueueMessage | MergeRiskCoverageQueueMessage | AiReviewQueueMessage | SlackActionQueueMessage | PrGatePreviewQueueMessage | PrGateSettleQueueMessage;
export type RunnerQueueMessage = {
  kind?: "runner";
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

/**
 * How long a route impact analysis token lives between callbacks. Short, unlike a browser job's:
 * a real analysis reports within two minutes, and the token's expiry is the only thing that notices
 * a container that died without reporting. Every callback slides the deadline, so this bounds
 * silence, not the analysis.
 */
export const ANALYSIS_RUNNER_TOKEN_TTL_SECONDS = 6 * 60;

export function runnerTokenExpiration(now = Date.now(), kind?: string) {
  const ttlSeconds = kind === "analyze_routes" ? ANALYSIS_RUNNER_TOKEN_TTL_SECONDS : RUNNER_TOKEN_TTL_SECONDS;
  return new Date(now + ttlSeconds * 1000).toISOString();
}

/** The SQL that gives a runner_jobs row its kind's token deadline. Placeholders: analysis, other. */
const RUNNER_JOB_TOKEN_EXPIRATION = "CASE WHEN kind = 'analyze_routes' THEN ? ELSE ? END";

function tokenExpirations(now: number, discovery: boolean) {
  return discovery
    ? [runnerTokenExpiration(now)]
    : [runnerTokenExpiration(now, "analyze_routes"), runnerTokenExpiration(now)];
}

export function runnerClaimExpiration(now = Date.now()) {
  return new Date(now + RUNNER_CLAIM_TTL_SECONDS * 1000).toISOString();
}

/**
 * True for a job that only reuses its auth profile's stored session and may run beside others
 * doing the same: the first attempt of a pull request gate replay.
 *
 * Sharing is safe only for a browser that cannot change the session. Such a job is given the
 * stored cookies but never the profile's login credentials (see the bundle), so it cannot log in,
 * and it never writes the session back. If the stored session is rejected, its replay is retried
 * once as an exclusive job that may log in (`retryWorkerReplayWithProfile`), which is why only the
 * first attempt shares. Authentication validation, ordinary repros and retried replays keep the
 * profile to themselves. Discovery has separate admission for independent credential-backed logins.
 * The SQL takes the alias of the `runner_jobs` row it classifies.
 */
function sharesProfile(job: string) {
  return `(${job}.kind = 'repro'
    AND EXISTS (SELECT 1 FROM pr_run_replays WHERE pr_run_replays.repro_run_id = ${job}.repro_run_id)
    AND NOT EXISTS (SELECT 1 FROM runner_jobs AS earlier
      WHERE earlier.repro_run_id = ${job}.repro_run_id AND earlier.id != ${job}.id
        AND earlier.created_at <= ${job}.created_at))`;
}

/** Whether a job's browser may only reuse the stored session (see `sharesProfile`). */
export async function runnerJobSharesProfile(db: D1Database, jobId: string) {
  const row = await first<{ shared: number }>(
    db,
    `SELECT ${sharesProfile("runner_jobs")} AS shared FROM runner_jobs WHERE id = ?`,
    [jobId]
  );
  return Number(row?.shared || 0) === 1;
}

/**
 * What admission needs to know about a job: the auth profile its browser will drive, or null when
 * it needs none, whether it is a pull request gate replay, and whether it shares the profile.
 *
 * Resolved on its own and then bound as values, so the admission predicate below can be one
 * expression rather than a query shape. The profile is a property of the job and not of the pool:
 * a `validate_auth` job names its profile directly, while migration 0027 forbids a `repro` job from
 * naming one at all, so a replay only ever inherits its finding's.
 */
type RunnerAdmissionSubject = {
  jobId: string;
  profileId: string | null;
  gateReplay: boolean;
  shared: boolean;
  discovery: boolean;
  independentSession: boolean;
};

async function runnerAdmissionSubject(db: D1Database, jobId: string): Promise<RunnerAdmissionSubject> {
  const row = await first<{
    id: string | null; gate_replay: number; shared: number; discovery: number; independent_session: number
  }>(
    db,
    `SELECT COALESCE(
       (SELECT auth_profile_id FROM runner_jobs WHERE id = ?),
       (SELECT findings.auth_profile_id
          FROM runner_jobs
          JOIN repro_runs ON repro_runs.id = runner_jobs.repro_run_id
          JOIN findings ON findings.id = repro_runs.finding_id
         WHERE runner_jobs.id = ?),
       (SELECT auth_profile_id FROM discovery_sessions WHERE id = ?)
     ) AS id,
     EXISTS (SELECT 1 FROM runner_jobs
               JOIN pr_run_replays ON pr_run_replays.repro_run_id = runner_jobs.repro_run_id
              WHERE runner_jobs.id = ?) AS gate_replay,
     COALESCE((SELECT ${sharesProfile("runner_jobs")} FROM runner_jobs WHERE id = ?), 0) AS shared,
     EXISTS (SELECT 1 FROM discovery_sessions WHERE id = ?) AS discovery,
     EXISTS (SELECT 1 FROM discovery_sessions
       JOIN auth_profiles ON auth_profiles.id = discovery_sessions.auth_profile_id
       WHERE discovery_sessions.id = ? AND COALESCE(auth_profiles.automatic_reauth_credentials, '') != '') AS independent_session`,
    [jobId, jobId, jobId, jobId, jobId, jobId, jobId]
  );
  return {
    jobId,
    profileId: (row?.id as string | null) ?? null,
    gateReplay: Number(row?.gate_replay || 0) === 1,
    shared: Number(row?.shared || 0) === 1,
    discovery: Number(row?.discovery || 0) === 1,
    independentSession: Number(row?.independent_session || 0) === 1
  };
}

/**
 * True when the pool can admit one more job on behalf of the subject, as SQL plus its values.
 *
 * `RUNNER_ACTIVE_LIMIT` bounds the overall pool and `DISCOVERY_ACTIVE_LIMIT` its discovery subset.
 * Credential-backed discoveries sign in independently and can overlap each other. Stored-session-only
 * discovery stays exclusive, as do ordinary repro/auth jobs. Read-only PR replays (`sharesProfile`)
 * can overlap each other but never a login-capable job on their profile.
 *
 * The final term orders the jobs waiting for one profile. A pull request gate replay is a required check
 * somebody is waiting on, while discovery and ordinary repro runs are not, so a profile that frees
 * up goes to a waiting gate replay first: anything else on that profile stays queued until no gate
 * replay is waiting for it. Only live waiters count (their token has not expired), so a replay
 * whose queue message was lost cannot hold the profile from everyone else.
 *
 * A single SQL expression rather than a helper that returns a boolean, because the caller needs to
 * evaluate it inside the same statement that claims the slot.
 */
function runnerCapacity(subject: RunnerAdmissionSubject, now: number) {
  const { jobId, profileId } = subject;
  return {
    sql: `
      (SELECT COUNT(*) FROM runner_jobs WHERE status IN ('starting', 'running') AND id != ?) +
      (SELECT COUNT(*) FROM discovery_sessions WHERE status IN ('starting', 'running') AND id != ?)
        < ${RUNNER_ACTIVE_LIMIT}
      AND (? = 0 OR (SELECT COUNT(*) FROM discovery_sessions
        WHERE status IN ('starting', 'running') AND id != ?) < ${DISCOVERY_ACTIVE_LIMIT})
      AND (? IS NULL OR (
        (SELECT COUNT(*)
           FROM runner_jobs
           LEFT JOIN repro_runs ON repro_runs.id = runner_jobs.repro_run_id
           LEFT JOIN findings ON findings.id = repro_runs.finding_id
          WHERE runner_jobs.status IN ('starting', 'running')
            AND runner_jobs.id != ?
            AND COALESCE(runner_jobs.auth_profile_id, findings.auth_profile_id) = ?
            AND (? = 0 OR NOT ${sharesProfile("runner_jobs")})) +
        (SELECT COUNT(*)
           FROM discovery_sessions
          WHERE status IN ('starting', 'running')
            AND id != ?
            AND auth_profile_id = ? AND ? = 0) = 0
        AND (? = 1 OR NOT EXISTS (
          SELECT 1
            FROM runner_jobs AS waiting
            JOIN pr_run_replays ON pr_run_replays.repro_run_id = waiting.repro_run_id
            JOIN repro_runs AS waiting_runs ON waiting_runs.id = waiting.repro_run_id
            JOIN findings AS waiting_findings ON waiting_findings.id = waiting_runs.finding_id
           WHERE waiting.status = 'queued'
             AND waiting.token_expires_at > ?
             AND waiting_findings.auth_profile_id = ?))))`,
    values: [
      jobId, jobId, subject.discovery ? 1 : 0, jobId,
      profileId, jobId, profileId, subject.shared ? 1 : 0, jobId, profileId, subject.independentSession ? 1 : 0,
      subject.gateReplay ? 1 : 0, new Date(now).toISOString(), profileId
    ] as SqlValue[]
  };
}

/**
 * Whether a job could start right now. Read-only, so it reports the pool's state rather than
 * reserving anything -- `claimRunnerSlot` is what a queue consumer admits a job with.
 */
export async function runnerCapacityAvailable(db: D1Database, jobId: string, now = Date.now()) {
  const capacity = runnerCapacity(await runnerAdmissionSubject(db, jobId), now);
  const row = await first<{ admissible: number }>(
    db,
    `SELECT CASE WHEN ${capacity.sql} THEN 1 ELSE 0 END AS admissible`,
    capacity.values
  );
  return Number(row?.admissible || 0) === 1;
}

/**
 * Why a job was or was not admitted. `claimed_elsewhere` preserves crash recovery without letting
 * a duplicate delivery start the same job; `unavailable` covers terminal or missing work and is
 * dropped rather than retried.
 */
export type RunnerAdmission = "claimed" | "claimed_elsewhere" | "no_capacity" | "unavailable";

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
 * A live `starting` lease belongs to the delivery that claimed it, so a duplicate cannot start the
 * same container. Once that lease has expired, a redelivery can atomically take over a consumer
 * that disappeared before reporting the job `running`. The lease is separate from the callback
 * token deadline so scheduled token cleanup cannot race normal claim recovery.
 */
export async function claimRunnerSlot(
  db: D1Database,
  jobId: string,
  discovery: boolean,
  now = Date.now(),
  tokenHash?: string
): Promise<RunnerAdmission> {
  const table = discovery ? "discovery_sessions" : "runner_jobs";
  const capacity = runnerCapacity(await runnerAdmissionSubject(db, jobId), now);
  const claimedAt = new Date(now).toISOString();
  const claimExpiresAt = runnerClaimExpiration(now);
  // Bound to the token the delivery carries, because `wakeQueuedRunnerJobs` replaces a waiting
  // job's token: a delivery holding the old one must not start a container whose callbacks the
  // new hash would then refuse.
  const claimed = await run(
    db,
    `UPDATE ${table}
      SET status = 'starting', token_expires_at = ${discovery ? "?" : RUNNER_JOB_TOKEN_EXPIRATION},
        claim_expires_at = ?, error = NULL
      WHERE id = ?
        AND (? IS NULL OR token_hash = ?)
        AND (status = 'queued' OR
          (status = 'starting' AND (claim_expires_at IS NULL OR claim_expires_at <= ?)))
        AND ${capacity.sql}`,
    [...tokenExpirations(now, discovery), claimExpiresAt, jobId, tokenHash ?? null, tokenHash ?? null, claimedAt,
      ...capacity.values]
  );
  if (Number(claimed.meta.changes || 0)) return "claimed";
  // Nothing changed, for one of two reasons that must not be treated alike: a full pool has to
  // wait and be redelivered, while a job that is no longer waiting has to be dropped. Only this
  // losing path pays for the extra read.
  const row = await first<{ status: string; claim_expires_at: string | null; token_hash: string }>(
    db,
    `SELECT status, claim_expires_at, token_hash FROM ${table} WHERE id = ?`,
    [jobId]
  );
  // A delivery whose token was replaced was superseded by the delivery that carries the new one.
  if (tokenHash && row && row.token_hash !== tokenHash) return "unavailable";
  const status = String(row?.status || "");
  const abandoned = status === "starting" && (
    !row?.claim_expires_at || String(row.claim_expires_at) <= claimedAt
  );
  if (status === "starting" && !abandoned) return "claimed_elsewhere";
  return status === "queued" || abandoned ? "no_capacity" : "unavailable";
}

export async function runnerClaimIsCurrent(
  db: D1Database,
  jobId: string,
  discovery: boolean,
  claimExpiresAt: string,
  now = Date.now()
) {
  const table = discovery ? "discovery_sessions" : "runner_jobs";
  const row = await first<{ current: number }>(
    db,
    `SELECT CASE WHEN status IN ('starting', 'running')
        AND claim_expires_at = ? AND claim_expires_at > ?
      THEN 1 ELSE 0 END AS current FROM ${table} WHERE id = ?`,
    [claimExpiresAt, new Date(now).toISOString(), jobId]
  );
  return Number(row?.current || 0) === 1;
}

export function releaseRunnerClaim(
  db: D1Database,
  jobId: string,
  discovery: boolean,
  claimExpiresAt: string
) {
  const table = discovery ? "discovery_sessions" : "runner_jobs";
  return run(
    db,
    `UPDATE ${table} SET claim_expires_at = NULL WHERE id = ? AND claim_expires_at = ?`,
    [jobId, claimExpiresAt]
  );
}

export function resetRunnerClaimForRetry(
  db: D1Database,
  jobId: string,
  discovery: boolean,
  claimExpiresAt: string,
  error: string
) {
  return run(
    db,
    discovery
      ? `UPDATE discovery_sessions
           SET status = 'queued', error = ?, idle_expires_at = hard_expires_at,
               claim_expires_at = NULL
           WHERE id = ? AND status IN ('starting', 'running') AND claim_expires_at = ?`
      : `UPDATE runner_jobs SET status = 'queued', error = ?, claim_expires_at = NULL
           WHERE id = ? AND status IN ('starting', 'running') AND claim_expires_at = ?`,
    [error, jobId, claimExpiresAt]
  );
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

/**
 * Keeps one recovery delivery alive while another consumer owns a job's starting lease. Most of
 * these delayed messages observe `running` and disappear; if the owner crashes, one returns when
 * the lease expires and can take the abandoned claim.
 */
export async function deferRunnerForClaimRecovery(
  env: Pick<BugsprayBindings, "DB" | "REPRO_QUEUE">,
  message: RunnerQueueMessage,
  discovery: boolean,
  now = Date.now()
) {
  const table = discovery ? "discovery_sessions" : "runner_jobs";
  const row = await first<{ status: string; claim_expires_at: string | null }>(
    env.DB,
    `SELECT status, claim_expires_at FROM ${table} WHERE id = ?`,
    [message.jobId]
  );
  if (row?.status !== "starting") return false;
  const expiresAt = Date.parse(String(row.claim_expires_at || ""));
  const delaySeconds = Number.isFinite(expiresAt)
    ? Math.max(1, Math.ceil((expiresAt - now) / 1000))
    : RUNNER_CAPACITY_RETRY_DELAY_SECONDS;
  await env.REPRO_QUEUE.send(message, { delaySeconds });
  return true;
}

export async function deferRunnerForCapacity(
  env: Pick<BugsprayBindings, "DB" | "REPRO_QUEUE">,
  message: RunnerQueueMessage,
  discovery: boolean,
  now = Date.now()
) {
  const deferredAt = new Date(now).toISOString();
  const deferred = await run(
    env.DB,
    discovery
      ? `UPDATE discovery_sessions SET status = 'queued', token_expires_at = ?, claim_expires_at = NULL
           WHERE id = ? AND (status = 'queued' OR
             (status = 'starting' AND (claim_expires_at IS NULL OR claim_expires_at <= ?)))`
      : `UPDATE runner_jobs SET status = 'queued', token_expires_at = ${RUNNER_JOB_TOKEN_EXPIRATION},
           claim_expires_at = NULL
           WHERE id = ? AND (status = 'queued' OR
             (status = 'starting' AND (claim_expires_at IS NULL OR claim_expires_at <= ?)))`,
    [...tokenExpirations(now, discovery), message.jobId, deferredAt]
  );
  if (!Number(deferred.meta.changes || 0)) return false;
  // A fresh delayed message keeps capacity waits out of the job's start-failure retry budget.
  await env.REPRO_QUEUE.send(message, { delaySeconds: RUNNER_CAPACITY_RETRY_DELAY_SECONDS });
  return true;
}

export function makeRunnerToken() {
  return `${crypto.randomUUID()}${crypto.randomUUID()}`.replaceAll("-", "");
}

/**
 * Hands the pool's free slots to the jobs waiting for them now, instead of leaving each to find out
 * on its next capacity retry, up to `RUNNER_CAPACITY_RETRY_DELAY_SECONDS` later. Called whenever a
 * job finishes, which is the moment a slot or an auth profile frees up.
 *
 * Gate replays are offered first, then the oldest. A waiting job holds only a delayed queue message
 * whose token is stored hashed, so waking one means issuing a fresh token and sending a new message
 * with it; the old message is then refused at admission (`claimRunnerSlot` binds the token) and
 * dropped. Jobs whose run asked to be retried later are left to their delay. A pass wakes either
 * several jobs that share a profile or one that keeps it, because no other mix could be admitted.
 */
export async function wakeQueuedRunnerJobs(
  env: Pick<BugsprayBindings, "DB" | "REPRO_QUEUE" | "BUGSPRAY_TENANT_ID">,
  now = Date.now()
) {
  const nowIso = new Date(now).toISOString();
  const active = await first<{ count: number }>(
    env.DB,
    `SELECT (SELECT COUNT(*) FROM runner_jobs WHERE status IN ('starting', 'running')) +
            (SELECT COUNT(*) FROM discovery_sessions WHERE status IN ('starting', 'running')) AS count`
  );
  let free = RUNNER_ACTIVE_LIMIT - Number(active?.count || 0);
  if (free <= 0) return 0;
  const waiting = await all<{ id: string; kind: string }>(
    env.DB,
    `SELECT runner_jobs.id, runner_jobs.kind
       FROM runner_jobs
       LEFT JOIN repro_runs ON repro_runs.id = runner_jobs.repro_run_id
       LEFT JOIN pr_run_replays ON pr_run_replays.repro_run_id = runner_jobs.repro_run_id
      WHERE runner_jobs.status = 'queued'
        AND runner_jobs.token_expires_at > ?
        AND (repro_runs.retry_at IS NULL OR repro_runs.retry_at <= ?)
      ORDER BY pr_run_replays.repro_run_id IS NULL, runner_jobs.created_at, runner_jobs.id
      LIMIT 20`,
    [nowIso, nowIso]
  );
  // Per profile, what this pass has woken: several jobs that share it, or one that keeps it.
  const wokenProfiles = new Map<string, "shared" | "exclusive">();
  let woken = 0;
  for (const job of waiting) {
    if (free <= 0) break;
    const subject = await runnerAdmissionSubject(env.DB, job.id);
    const wokenOnProfile = subject.profileId ? wokenProfiles.get(subject.profileId) : undefined;
    if (wokenOnProfile && (wokenOnProfile === "exclusive" || !subject.shared)) continue;
    if (!await runnerCapacityAvailable(env.DB, job.id, now)) continue;
    const token = makeRunnerToken();
    const rotated = await run(
      env.DB,
      "UPDATE runner_jobs SET token_hash = ?, token_expires_at = ? WHERE id = ? AND status = 'queued'",
      [await hashToken(token), runnerTokenExpiration(now, job.kind), job.id]
    );
    if (!Number(rotated.meta.changes || 0)) continue;
    await env.REPRO_QUEUE.send({ jobId: job.id, tenantId: env.BUGSPRAY_TENANT_ID, token });
    if (subject.profileId) wokenProfiles.set(subject.profileId, subject.shared ? "shared" : "exclusive");
    free -= 1;
    woken += 1;
  }
  return woken;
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
  return sha256TextBase64Url(token);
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
