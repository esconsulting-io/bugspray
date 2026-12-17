import { detectDrift, driftCount } from "./preflight-drift.js";
import { scheduleAutomaticPr, scheduleAutomaticWorkflow } from "./automatic-pr-runtime.js";
import { workerCandidateInventoryImports } from "./suite-inventory-provider.js";
import type {
  PrRun,
  PrRunFindingLink,
  PrRunFindingRelationship,
  PrRunImpact,
  PrRunStatus,
  PrRunTriggerSource
} from "../../shared/types.js";
import type { GitHubCheckRunConclusion } from "../../shared/types.js";
import { all, first, run, type BugsprayBindings } from "./cloudflare-storage.js";
import {
  readGitHubWebhookSecret,
  type GitHubCheckRunOutput,
  type GitHubRepositoryRef
} from "./github-app.js";
import { readPrGateGitHub, type PrGateGitHub } from "./pr-gate-github.js";
import {
  classifyGitHubWebhookEvent,
  parseGitHubWebhookPayload,
  verifyGitHubWebhookSignature,
  type GitHubWebhookEvent,
  type GitHubWebhookHeaders
} from "./github-webhook.js";
import { makeId, nowIso } from "./utils.js";
import { HttpError } from "./validation.js";

export type GitHubWebhookOutcome = "accepted" | "ignored" | "unverified" | "invalid" | "error";

export type GitHubWebhookRequest = GitHubWebhookHeaders & {
  /** Raw request bytes, or null when no application/json body could be read. */
  body: Uint8Array | null;
  bodyError: string | null;
};

export type GitHubWebhookResult = {
  status: number;
  outcome: GitHubWebhookOutcome;
  body: Record<string, unknown>;
};

export type PrGateConnection = {
  /**
   * How this deployment reaches GitHub. A self-hosted deployment calls the API with its own App
   * credentials; a brokered tenant holds none and goes through the integration broker. Everything
   * below this line works the same either way.
   */
  github: PrGateGitHub;
  webhookSecret: string;
  installationId: number;
  repository: string;
};

/**
 * Publishes a run's current state on the pull request. Injected rather than imported so the
 * comment can depend on the run and the run does not have to depend back on the comment.
 */
export type PrGateRunPublisher = (connection: PrGateConnection, prRun: PrRun) => Promise<void>;

/**
 * Starts the run's route impact analysis. Injected for the same reason the publisher is: the
 * analysis runs in a container reached through a queue, and this module has no business knowing
 * that. A gate that could not start its analysis must conclude the run rather than throw, so an
 * implementation reports its own failures and this module treats it as complete either way.
 */
export type PrGateAnalysisStarter = (connection: PrGateConnection, prRun: PrRun) => Promise<void>;

/**
 * Stops the replays a concluded run still has waiting in the queue.
 *
 * Injected for the same reason the publisher is: cancelling a repro run is repro machinery, and
 * the run lifecycle has no business depending on it. Concluding a run never depended on this
 * working, so an implementation reports its own failures and this module treats it as done either
 * way -- the check run is already terminal by the time it is called.
 */
export type PrGateReplayCanceller = (prRun: PrRun) => Promise<void>;

type WebhookAttempt = {
  deliveryId: string;
  event: string;
  /** True once the delivery signature matched, which is the point its payload becomes trustworthy. */
  verified: boolean;
  classified?: GitHubWebhookEvent;
};

/**
 * The rejections bugspray reaches before it has verified a signature. Every one of them is
 * reachable by anyone on the internet, so each is a fixed, enumerable bucket rather than a free
 * string: the set of collapse keys has to stay small for the collapse to bound anything.
 */
type PreVerificationRejection = "unconfigured" | "body" | "signature_missing" | "signature_mismatch";

type WebhookLogInput = GitHubWebhookResult & {
  error?: string | null;
  reason?: string | null;
  details?: string[];
  prRunId?: string | null;
  /** Present only before verification. Collapses identical rejections within one hour onto one row. */
  collapse?: PreVerificationRejection;
};

const ACTIVE_PR_RUN_STATUSES: PrRunStatus[] = ["queued", "running"];
export const PR_GATE_CHECK_NAME = "PR quality gate";
/** Webhook attempts are an audit trail, not a permanent record; a month covers any investigation. */
export const GITHUB_WEBHOOK_EVENT_RETENTION_DAYS = 30;
/** A ceiling for the pathological case, independent of age. */
export const GITHUB_WEBHOOK_EVENT_MAX_ROWS = 5_000;

/**
 * Handles one inbound GitHub webhook delivery. Every attempt is written to github_webhook_events,
 * including deliveries rejected before their payload can be trusted, so a forged delivery or a
 * rotated secret is as visible as a failed ingestion.
 */
export async function receiveGitHubWebhook(
  env: BugsprayBindings,
  request: GitHubWebhookRequest,
  publish?: PrGateRunPublisher,
  startAnalysis?: PrGateAnalysisStarter,
  cancelReplays?: PrGateReplayCanceller,
  wakePreviewWaits?: () => Promise<void>
): Promise<GitHubWebhookResult> {
  const attempt: WebhookAttempt = { deliveryId: request.deliveryId, event: request.event, verified: false };
  const ignore = (reason: string | null, inventory?: unknown) => logWebhookAttempt(env, attempt, {
    status: 202, outcome: "ignored", body: { ignored: reason, ...(inventory === undefined ? {} : { inventory }) }, reason
  });
  const webhookSecret = readGitHubWebhookSecret(env.BUGSPRAY_GITHUB_WEBHOOK_SECRET);
  if (!webhookSecret) {
    return logWebhookAttempt(env, attempt, {
      status: 409,
      outcome: "error",
      body: { error: "The GitHub webhook is not configured for this deployment." },
      error: "BUGSPRAY_GITHUB_WEBHOOK_SECRET is not configured.",
      collapse: "unconfigured"
    });
  }
  if (request.bodyError || !request.body) {
    return logWebhookAttempt(env, attempt, {
      status: 415,
      outcome: "invalid",
      body: { error: "GitHub webhook deliveries must send an application/json body." },
      error: request.bodyError || "The delivery had no application/json body.",
      collapse: "body"
    });
  }
  if (!await verifyGitHubWebhookSignature(webhookSecret, request.signature, request.body)) {
    return logWebhookAttempt(env, attempt, {
      status: 401,
      outcome: "unverified",
      body: { error: "The GitHub webhook signature could not be verified." },
      error: request.signature
        ? "The X-Hub-Signature-256 header did not match the delivery body."
        : "The X-Hub-Signature-256 header was missing.",
      collapse: request.signature ? "signature_mismatch" : "signature_missing"
    });
  }
  attempt.verified = true;
  if (!attempt.deliveryId) {
    return logWebhookAttempt(env, attempt, {
      status: 400,
      outcome: "invalid",
      body: { error: "GitHub webhook deliveries must send an X-GitHub-Delivery header." },
      error: "The delivery had no X-GitHub-Delivery header."
    });
  }

  let event: GitHubWebhookEvent | null;
  try {
    const payload = parseGitHubWebhookPayload(request.body);
    if (request.event === "workflow_run") {
      // A finished workflow is the likeliest moment a held gate run's preview went live (the
      // preview deploy is a workflow). Best effort: the run also polls for it on its own.
      if (wakePreviewWaits && (payload as { action?: unknown } | null)?.action === "completed") {
        try { await wakePreviewWaits(); }
        catch (error) { console.warn("Could not wake gate runs waiting for a preview", error); }
      }
      const [automatic, drift] = await Promise.allSettled([scheduleAutomaticWorkflow(env, payload), detectDrift(env, payload)]);
      if (automatic.status === "rejected" || drift.status === "rejected") {
        const error = drift.status === "rejected" ? "preflight_drift_unavailable" : "automatic_workflow_schedule_unavailable";
        console.warn("Workflow processing unavailable", { kind: error });
        return logWebhookAttempt(env, attempt, { status: 503, outcome: "error", error,
          body: { error: "Workflow processing unavailable. Retry delivery." } });
      }
      return logWebhookAttempt(env, attempt, { status: 202, outcome: "accepted", body: { automatic: automatic.value } });
    }
    event = classifyGitHubWebhookEvent(request.event, payload);
  } catch (error) {
    return rejectWebhookPayload(env, attempt, error);
  }
  if (!event) {
    const reason = `${request.event || "(missing event)"} is not a pull request gate event.`;
    return ignore(reason);
  }

  // Inventory discovery is independent of gate execution and delivery dedupe: retries can
  // recover a provider outage without opening another check run or exploration.
  let inventory: unknown;
  try { inventory = await workerCandidateInventoryImports(env).onEvent(event, request.event); }
  catch (error) {
    console.error("Candidate inventory import failed", error);
    inventory = { status: "import_error", reason: "Inventory persistence failed; retry the delivery." };
  }
  // Separate durable registered-suite orchestration; never starts the advisory browser sweep.
  // When this same delivery also asks for the gate, a scheduling failure must not stop the gate:
  // GitHub does not redeliver a 503 on its own, so an `@bugspray api=...` comment used to start
  // nothing at all. The automatic flow recovers through its scheduled reconciliation instead. A
  // delivery that is only for the automatic flow still answers 503, which is its only retry.
  let automaticError: string | null = null;
  try { await scheduleAutomaticPr(env, event, request.event); }
  catch { console.warn("Automatic PR scheduling unavailable", { kind: "provider_or_storage_unavailable" });
    if (event.trigger !== "gate_requested") {
      return logWebhookAttempt(env, attempt, { status: 503, outcome: "error", body: { error: "Automatic PR scheduling unavailable; retry delivery." }, error: "automatic_pr_schedule_unavailable" });
    }
    automaticError = "Automatic PR scheduling unavailable; scheduled reconciliation will retry it."; }
  // A signed delivery stays valid forever, so anyone holding a captured one could replay it after
  // its run finished and open a fresh run and check run on the same commit indefinitely.
  const alreadyProcessed = await first<{ id: string; pr_run_id: string | null }>(
    env.DB,
    "SELECT id, pr_run_id FROM github_webhook_events WHERE delivery_id = ? AND verified = 1",
    [attempt.deliveryId]
  );
  if (alreadyProcessed) {
    await run(
      env.DB,
      "UPDATE github_webhook_events SET attempts = attempts + 1 WHERE id = ?",
      [alreadyProcessed.id]
    );
    return {
      status: 202,
      outcome: "ignored",
      body: {
        ignored: `Delivery ${attempt.deliveryId} was already processed.`,
        prRunId: alreadyProcessed.pr_run_id,
        inventory
      }
    };
  }

  attempt.classified = event;
  const connection = await readPrGateConnection(env);
  if (!connection) {
    const reason = "No GitHub repository is connected to bugspray.";
    return ignore(reason, inventory);
  }
  if (!matchesConnection(connection, event)) {
    const reason = `${event.repository} is not the repository connected to bugspray.`;
    return ignore(reason);
  }
  if (event.trigger === "ignored") {
    return ignore(event.reason, inventory);
  }

  try {
    if (event.trigger === "pull_request_closed") {
      const cancelled = await cancelPrGateRuns(env, connection, event.repositoryId, event.pullRequestNumber, {
        summary: "The pull request closed before the quality gate finished.",
        publish,
        cancelReplays
      });
      return logWebhookAttempt(env, attempt, {
        status: 202,
        outcome: "accepted",
        body: { cancelledPrRunIds: cancelled.map((prRun) => prRun.id) },
        prRunId: cancelled[0]?.id || null
      });
    }
    const triggered = await triggerPrGateRun(env, connection, event);
    // Only the newest run for a pull request is being reviewed. An older one -- most often a
    // commit that has been force-pushed over -- would otherwise keep its check in progress and
    // publish its verdict later, onto the head nobody has looked at it for.
    await cancelPrGateRuns(env, connection, event.repositoryId, event.pullRequestNumber, {
      exceptPrRunId: triggered.id,
      title: "Superseded",
      summary: `A newer bugspray gate run started for ${shortSha(triggered.headSha)}.`,
      publish,
      cancelReplays
    });
    const prRun = await openPrGateCheckRun(env, connection, triggered);
    // The gate now analyses the diff itself, so this is where the work actually starts. Without
    // it the run would sit in progress until the sweep timed it out, which is how a gate that
    // depends on nobody calling it still reports nothing.
    if (startAnalysis) await startAnalysis(connection, prRun);
    return logWebhookAttempt(env, attempt, {
      status: 202,
      outcome: "accepted",
      body: {
        prRunId: prRun.id,
        status: prRun.status,
        checkRunId: prRun.checkRunId,
        ...(automaticError ? { automatic: { status: "schedule_error", reason: automaticError } } : {})
      },
      prRunId: prRun.id
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return logWebhookAttempt(env, attempt, {
      status: error instanceof HttpError ? error.status : 502,
      outcome: "error",
      body: { error: message },
      error: message
    });
  }
}

function rejectWebhookPayload(env: BugsprayBindings, attempt: WebhookAttempt, error: unknown) {
  const detail = error instanceof HttpError ? error.details : undefined;
  const message = error instanceof Error ? error.message : String(error);
  return logWebhookAttempt(env, attempt, {
    outcome: "invalid", status: error instanceof HttpError ? error.status : 400,
    error: message, details: detail, body: { error: message, ...(detail ? { details: detail } : {}) }
  });
}

async function triggerPrGateRun(
  env: BugsprayBindings,
  connection: PrGateConnection,
  event: GitHubWebhookEvent
) {
  const headSha = event.headSha || (await connection.github.getPullRequestHead(
    { id: event.repositoryId, fullName: event.repository },
    event.pullRequestNumber
  )).headSha;
  return startPrGateRun(env, { ...event, headSha });
}

/**
 * Creates the run record for a trigger, reusing the active run for the same head commit so a
 * redelivered webhook, or a label followed by a comment, does not open a second gate for one commit.
 */
export async function startPrGateRun(
  env: BugsprayBindings,
  input: {
    repositoryId: number;
    repository: string;
    pullRequestNumber: number;
    pullRequestUrl: string;
    headSha: string;
    triggerSource: PrRunTriggerSource | null;
    triggeredBy: string | null;
  }
): Promise<PrRun> {
  const existing = await readActivePrGateRun(env, input);
  if (existing) return withPrRunLinks(env, asPrRun(existing));

  const id = makeId("pr_run");
  const createdAt = nowIso();
  try {
    await run(
      env.DB,
      `INSERT INTO pr_runs
        (id, repository_id, repository, pull_request_number, pull_request_url, head_sha,
         trigger_source, triggered_by, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?)`,
      [
        id,
        input.repositoryId,
        input.repository,
        input.pullRequestNumber,
        input.pullRequestUrl,
        input.headSha,
        input.triggerSource || "label",
        input.triggeredBy,
        createdAt,
        createdAt
      ]
    );
  } catch (error) {
    // pr_runs_active_head_idx rejected the insert, so a delivery that read the same empty result
    // won the race. Adopt its run rather than reporting a failure for a gate that is now open.
    const winner = await readActivePrGateRun(env, input);
    if (!winner) throw error;
    return withPrRunLinks(env, asPrRun(winner));
  }
  const created = await getPrRun(env, id);
  if (!created) throw new HttpError(500, "The pull request gate run could not be created.");
  return created;
}

function readActivePrGateRun(
  env: BugsprayBindings,
  input: { repositoryId: number; pullRequestNumber: number; headSha: string }
) {
  return first(
    env.DB,
    `SELECT * FROM pr_runs
      WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ?
        AND status IN (${placeholders(ACTIVE_PR_RUN_STATUSES)})
      ORDER BY created_at DESC
      LIMIT 1`,
    [input.repositoryId, input.pullRequestNumber, input.headSha, ...ACTIVE_PR_RUN_STATUSES]
  );
}

/**
 * Reports the run on the pull request. The check is created queued and advanced to in_progress as
 * soon as bugspray accepts the trigger; the conclusion is set later by whichever tier evaluates the
 * run, or by cancellation when the pull request closes first. Each step persists before the next
 * one runs, so a retried delivery resumes rather than opening a second check.
 */
export async function openPrGateCheckRun(
  env: BugsprayBindings,
  connection: PrGateConnection,
  prRun: PrRun
): Promise<PrRun> {
  let current = prRun;
  if (!current.checkRunId) {
    // A previous attempt may have created the check run and failed before storing its id. GitHub
    // is the record of what exists, so ask it before creating another one.
    const checkRun = await connection.github.findCheckRun(
      checkRunRepository(current),
      { name: PR_GATE_CHECK_NAME, headSha: current.headSha, externalId: current.id }
    ) || await connection.github.createCheckRun(
      checkRunRepository(current),
      {
        name: PR_GATE_CHECK_NAME,
        headSha: current.headSha,
        status: "queued",
        detailsUrl: env.QA_SUITE_PUBLIC_URL,
        externalId: current.id,
        output: {
          title: "Queued",
          summary: `Bugspray queued the pull request quality gate for ${shortSha(current.headSha)}.`
        }
      }
    );
    const updatedAt = nowIso();
    await run(
      env.DB,
      "UPDATE pr_runs SET check_run_id = ?, check_run_url = ?, updated_at = ? WHERE id = ?",
      [checkRun.id, checkRun.url, updatedAt, current.id]
    );
    current = { ...current, checkRunId: checkRun.id, checkRunUrl: checkRun.url, updatedAt };
  }
  const checkRunId = current.checkRunId;
  if (!checkRunId || current.status !== "queued") return current;

  await connection.github.updateCheckRun(
    checkRunRepository(current),
    checkRunId,
    {
      status: "in_progress",
      output: {
        title: "Running",
        summary: `Bugspray is running the pull request quality gate against ${shortSha(current.headSha)}.`
      }
    }
  );
  const updatedAt = nowIso();
  await run(env.DB, "UPDATE pr_runs SET status = 'running', updated_at = ? WHERE id = ?", [updatedAt, current.id]);
  return { ...current, status: "running", updatedAt };
}

/**
 * Completes the check run with its conclusion and summary, then records the same outcome locally.
 * GitHub is updated first so a failure leaves the run open and retryable rather than reporting a
 * result bugspray never published.
 */
export async function completePrGateRun(
  env: BugsprayBindings,
  connection: PrGateConnection,
  prRun: PrRun,
  input: {
    conclusion: GitHubCheckRunConclusion;
    output: GitHubCheckRunOutput;
    status?: Extract<PrRunStatus, "completed" | "cancelled">;
    error?: string | null;
  }
): Promise<PrRun> {
  const status = input.status || "completed";
  if (prRun.checkRunId) {
    await connection.github.updateCheckRun(
      checkRunRepository(prRun),
      prRun.checkRunId,
      { status: "completed", conclusion: input.conclusion, output: { ...input.output,
        summary: input.output.summary + "\n\nRepository receipt drift (merged commits): " + await driftCount(env, prRun.repository) } }
    );
  }
  const completedAt = nowIso();
  await run(
    env.DB,
    `UPDATE pr_runs
       SET status = ?, conclusion = ?, summary = ?, error = ?, completed_at = ?, updated_at = ?
     WHERE id = ?`,
    [status, input.conclusion, input.output.summary, input.error || null, completedAt, completedAt, prRun.id]
  );
  return {
    ...prRun,
    status,
    conclusion: input.conclusion,
    summary: input.output.summary,
    error: input.error || null,
    completedAt,
    updatedAt: completedAt
  };
}

/**
 * Concludes a pull request's open gate runs as cancelled.
 *
 * The comment is republished for each one. Concluding the check alone leaves the pull request
 * carrying a comment that still reads "Running" against a gate that will never report, which is
 * the state a reviewer is most likely to act on and least likely to doubt.
 *
 * Concluding a run used to leave its replays queued, so re-labelling a pull request multiplied the
 * load instead of replacing it: three label cycles produced three overlapping runs and 42 queued
 * jobs, and the two older runs' work went on competing for the pool with the only run anybody was
 * reading. `cancelReplays` drops what they had not started yet.
 *
 * Ordered deliberately: conclude first, then cancel. The check run is the thing a merge waits on,
 * so it reaches a terminal state before any best-effort cleanup can fail and strand it -- a run is
 * never left half-concluded. A replay callback arriving in between finds a run that is no longer
 * `running` and leaves it alone.
 */
export async function cancelPrGateRuns(
  env: BugsprayBindings,
  connection: PrGateConnection,
  repositoryId: number,
  pullRequestNumber: number,
  options: {
    exceptPrRunId?: string;
    title?: string;
    summary?: string;
    publish?: PrGateRunPublisher;
    cancelReplays?: PrGateReplayCanceller;
  } = {}
): Promise<PrRun[]> {
  const cancelled: PrRun[] = [];
  for (const prRun of await listActivePrGateRuns(env, repositoryId, pullRequestNumber)) {
    if (options.exceptPrRunId && prRun.id === options.exceptPrRunId) continue;
    const completed = await completePrGateRun(env, connection, prRun, {
      conclusion: "cancelled",
      status: "cancelled",
      output: {
        title: options.title || "Cancelled",
        summary: options.summary || "The pull request quality gate was cancelled before it finished."
      }
    });
    cancelled.push(completed);
    if (options.cancelReplays) await options.cancelReplays(completed);
    if (options.publish) await options.publish(connection, completed);
  }
  return cancelled;
}

export async function listActivePrGateRuns(
  env: BugsprayBindings,
  repositoryId: number,
  pullRequestNumber: number
): Promise<PrRun[]> {
  const rows = await all(
    env.DB,
    `SELECT * FROM pr_runs
      WHERE repository_id = ? AND pull_request_number = ?
        AND status IN (${placeholders(ACTIVE_PR_RUN_STATUSES)})
      ORDER BY created_at`,
    [repositoryId, pullRequestNumber, ...ACTIVE_PR_RUN_STATUSES]
  );
  return Promise.all(rows.map((row) => withPrRunLinks(env, asPrRun(row))));
}

export async function getPrRun(env: BugsprayBindings, id: string): Promise<PrRun | null> {
  const row = await first(env.DB, "SELECT * FROM pr_runs WHERE id = ?", [id]);
  return row ? withPrRunLinks(env, asPrRun(row)) : null;
}

/** Reads the GitHub installation and repository this tenant connected in Settings. */
export async function readPrGateConnection(env: BugsprayBindings): Promise<PrGateConnection | null> {
  const webhookSecret = readGitHubWebhookSecret(env.BUGSPRAY_GITHUB_WEBHOOK_SECRET);
  if (!webhookSecret) return null;
  const settings = await first<{ github_installation_id: number | null; github_repository: string }>(
    env.DB,
    "SELECT github_installation_id, github_repository FROM settings WHERE id = 1"
  );
  const installationId = Number(settings?.github_installation_id || 0);
  const repository = String(settings?.github_repository || "");
  if (!installationId || !repository) return null;
  const github = await readPrGateGitHub(env, installationId);
  if (!github) return null;
  return { github, webhookSecret, installationId, repository };
}

export function asPrRun(row: Record<string, unknown>): PrRun {
  return {
    id: String(row.id),
    repositoryId: Number(row.repository_id),
    repository: String(row.repository),
    pullRequestNumber: Number(row.pull_request_number),
    pullRequestUrl: String(row.pull_request_url),
    headSha: String(row.head_sha),
    triggerSource: String(row.trigger_source) as PrRunTriggerSource,
    triggeredBy: (row.triggered_by as string | null) ?? null,
    status: String(row.status) as PrRunStatus,
    conclusion: (row.conclusion as PrRun["conclusion"] | null) ?? null,
    previewUrl: (row.preview_url as string | null) ?? null,
    checkRunId: row.check_run_id === null || row.check_run_id === undefined ? null : Number(row.check_run_id),
    checkRunUrl: (row.check_run_url as string | null) ?? null,
    impact: parseImpact(row.impacted_routes),
    summary: (row.summary as string | null) ?? null,
    error: (row.error as string | null) ?? null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    completedAt: (row.completed_at as string | null) ?? null,
    reproRunIds: [],
    findings: []
  };
}

async function withPrRunLinks(env: BugsprayBindings, prRun: PrRun): Promise<PrRun> {
  const [reproRuns, findings] = await Promise.all([
    all<{ repro_run_id: string }>(
      env.DB,
      "SELECT repro_run_id FROM pr_run_repro_runs WHERE pr_run_id = ? ORDER BY created_at",
      [prRun.id]
    ),
    all<{ finding_id: string; relationship: string }>(
      env.DB,
      "SELECT finding_id, relationship FROM pr_run_findings WHERE pr_run_id = ? ORDER BY created_at",
      [prRun.id]
    )
  ]);
  return {
    ...prRun,
    reproRunIds: reproRuns.map((row) => String(row.repro_run_id)),
    findings: findings.map((row): PrRunFindingLink => ({
      findingId: String(row.finding_id),
      relationship: String(row.relationship) as PrRunFindingRelationship
    }))
  };
}

/** Impact analysis is validated on the way in, so the stored payload is read back as written. */
function parseImpact(value: unknown): PrRunImpact | null {
  if (typeof value !== "string" || !value) return null;
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as PrRunImpact : null;
  } catch {
    return null;
  }
}

function checkRunRepository(prRun: PrRun): GitHubRepositoryRef {
  return { id: prRun.repositoryId, fullName: prRun.repository };
}

function shortSha(headSha: string) {
  return headSha.slice(0, 7);
}

function matchesConnection(connection: PrGateConnection, event: GitHubWebhookEvent) {
  if (event.repository.toLowerCase() !== connection.repository.toLowerCase()) return false;
  return event.installationId === null || event.installationId === connection.installationId;
}

async function logWebhookAttempt(
  env: BugsprayBindings,
  attempt: WebhookAttempt,
  input: WebhookLogInput
): Promise<GitHubWebhookResult> {
  const createdAt = nowIso();
  const values = [
    makeId("gh_hook"),
    createdAt,
    input.outcome,
    attempt.verified ? 1 : 0,
    input.collapse ? `${input.collapse}:${hourBucket(createdAt)}` : null,
    attempt.deliveryId || null,
    attempt.event || null,
    attempt.classified?.action || null,
    attempt.classified?.repository || null,
    attempt.classified?.pullRequestNumber ?? null,
    attempt.classified?.triggeredBy || null,
    input.prRunId || null,
    input.error || null,
    input.reason || null,
    JSON.stringify(input.details || [])
  ];
  await run(
    env.DB,
    `INSERT INTO github_webhook_events
      (id, created_at, outcome, verified, collapse_key, delivery_id, event, action, repository,
       pull_request_number, sender, pr_run_id, error, reason, details)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(collapse_key) WHERE collapse_key IS NOT NULL
       DO UPDATE SET attempts = attempts + 1`,
    values
  );
  await pruneGitHubWebhookEvents(env, createdAt);
  return { status: input.status, outcome: input.outcome, body: input.body };
}

/**
 * Drops attempts past the retention window and past the absolute row ceiling. Collapsing already
 * bounds how fast an unauthenticated caller can add rows; this bounds how long they survive.
 * Throttled to the first write of each hour per isolate so a flood cannot turn one forged request
 * into two database statements.
 */
let lastPrunedBucket = "";

export async function pruneGitHubWebhookEvents(env: BugsprayBindings, now = nowIso()) {
  const bucket = hourBucket(now);
  if (bucket === lastPrunedBucket) return;
  lastPrunedBucket = bucket;
  const oldest = new Date(Date.parse(now) - GITHUB_WEBHOOK_EVENT_RETENTION_DAYS * 86_400_000).toISOString();
  await run(
    env.DB,
    `DELETE FROM github_webhook_events
      WHERE created_at < ?
         OR id IN (
           SELECT id FROM github_webhook_events
            ORDER BY created_at DESC, id DESC
            LIMIT -1 OFFSET ?
         )`,
    [oldest, GITHUB_WEBHOOK_EVENT_MAX_ROWS]
  );
}

/** `2026-08-13T11`, the bucket identical pre-verification rejections share. */
function hourBucket(timestamp: string) {
  return timestamp.slice(0, 13);
}

function placeholders(values: readonly unknown[]) {
  return values.map(() => "?").join(", ");
}
