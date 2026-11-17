import { failureCode } from "./automatic-pr-evidence.js";
import type { BugsprayBindings } from "./cloudflare-storage.js";
import { githubAppConfig, type GitHubAppConfig, type GitHubRepositoryRef } from "./github-app.js";
import { brokerRequest, readIntegrationBrokerConfig } from "./integration-broker.js";
import { mergeRiskEligibility } from "./merge-risk.js";
import type { MergeRiskActions, MergeRiskCheckOperation } from "./merge-risk-github.js";
import type { MergeRiskAutoMergeOutcome } from "./merge-risk-marker.js";
import {
  directMergeRiskMergeActions, mergeRiskAutoMergeResultSchema, mergeRiskOverrideResultSchema,
  type MergeRiskMergeActions
} from "./merge-risk-merge.js";

// The tenant side of the merge step. Gates, in order: a valid planned Linear ticket, passed registered
// suites, then the score at or under the threshold, which only a human override bypasses. Only a
// repository in `enforce` mode merges; `shadow` publishes the same decision and does nothing.
//
// Order matters to the broker: the check is published as eligible first, and only then is `auto-merge`
// requested, because the broker re-reads that published check before it merges anything. The check is then
// published once more with what Bugspray did. Every failure past the first publish is contained here and
// reported in the check with a stable code; nothing escapes to the suites flow.

type CompletedCheck = Extract<MergeRiskCheckOperation, { state: "completed" }>;

/** The check for a head the suites settled: override detection, publication, and in enforce mode the merge. */
export async function publishMergeRiskDecision(options: {
  actions: MergeRiskActions;
  /** Absent when this deployment has no merge route; the check is then published as computed. */
  autoMerge?: MergeRiskMergeActions;
  check: CompletedCheck;
  signal: AbortSignal;
  /** An override the caller already read for this head; read here when absent. */
  override?: string | null;
}): Promise<{ check: CompletedCheck; outcome?: MergeRiskAutoMergeOutcome }> {
  const { actions, autoMerge, signal } = options;
  let check = options.check;
  // The override only matters when the threshold is the gate that failed. It is read in both modes so a
  // shadow check shows what enforce would do; it is never part of the score, so it never feeds calibration.
  if (autoMerge && check.eligibility.failedGate === "threshold") {
    const login = options.override !== undefined ? options.override : await readOverride(autoMerge, check.pr, check.candidate, signal);
    if (login) {
      const eligibility = mergeRiskEligibility({ score: check.result.score, threshold: check.threshold, suites: { state: check.suites }, ticket: check.ticket, override: true,
        aiReviewAwaited: check.aiReviewAwaited === true });
      check = { ...check, eligibility, override: { login } };
    }
  }
  await actions(check, signal);
  if (check.mode !== "enforce" || !autoMerge) return { check };
  if (!check.eligibility.eligible) { await disableBotAutoMerge(autoMerge, check.pr, signal); return { check }; }
  return { check, outcome: await mergeAndReport(actions, autoMerge, check, signal) };
}

/**
 * Requests the merge of a head already published as eligible in enforce mode, then publishes what Bugspray
 * did. The broker re-verifies that published check before it merges anything.
 */
export async function mergeAndReport(actions: MergeRiskActions, autoMerge: MergeRiskMergeActions, check: CompletedCheck, signal: AbortSignal) {
  const outcome = await requestAutoMerge(autoMerge, check.pr, check.candidate, signal);
  try { await actions({ ...check, autoMerge: outcome }, signal); }
  catch (error) { console.warn("Merge risk outcome not published", { kind: "merge_risk_outcome_unpublished", pr: check.pr, status: outcome.status, cause: failureCode(error) }); }
  return outcome;
}

export async function readOverride(autoMerge: MergeRiskMergeActions, pr: number, candidate: string, signal: AbortSignal) {
  try { return mergeRiskOverrideResultSchema.parse(await autoMerge({ kind: "override", pr, candidate }, signal)).login; }
  catch (error) {
    // No override is the safe reading: the threshold gate keeps failing.
    console.warn("Merge risk override unavailable", { kind: "merge_risk_override_unavailable", pr, cause: failureCode(error) });
    return null;
  }
}

async function requestAutoMerge(autoMerge: MergeRiskMergeActions, pr: number, candidate: string, signal: AbortSignal): Promise<MergeRiskAutoMergeOutcome> {
  try {
    const { status } = mergeRiskAutoMergeResultSchema.parse(await autoMerge({ kind: "auto-merge", pr, candidate }, signal));
    return { status };
  } catch (error) {
    const code = failureCode(error);
    console.warn("Merge risk auto-merge failed", { kind: "merge_risk_auto_merge_failed", pr, cause: code });
    return { status: "failed", code };
  }
}

/**
 * Turns off auto-merge Bugspray enabled for an earlier head. GitHub keeps native auto-merge on when a
 * collaborator pushes, so a new head must not inherit the old head's eligibility. Best-effort.
 */
export async function disableBotAutoMerge(autoMerge: MergeRiskMergeActions | undefined, pr: number, signal: AbortSignal) {
  if (!autoMerge) return;
  try { await autoMerge({ kind: "auto-merge-disable", pr }, signal); }
  catch (error) { console.warn("Merge risk auto-merge not disabled", { kind: "merge_risk_auto_merge_disable_failed", pr, cause: failureCode(error) }); }
}

type MergeRiskConnection = { installationId: number; repository: GitHubRepositoryRef };

/**
 * Operations for the gated repository: a brokered tenant reaches only the broker `route`, which re-checks
 * that this repository is one its allow-list approves; a self-hosted one runs `direct` with the App key.
 */
export async function workerMergeRiskRoute<O>(env: BugsprayBindings, connection: MergeRiskConnection, route: string,
  direct: (config: GitHubAppConfig, installationId: number, repository: GitHubRepositoryRef) => (operation: O, signal: AbortSignal) => Promise<unknown>) {
  const broker = await readIntegrationBrokerConfig(env);
  if (broker) return (operation: O, signal: AbortSignal) => {
    signal.throwIfAborted();
    return brokerRequest(broker, route, env.BUGSPRAY_TENANT_ID,
      { installationId: connection.installationId, repositoryId: connection.repository.id, repository: connection.repository.fullName, operation }, { signal });
  };
  const config = githubAppConfig(env); if (!config) return undefined;
  return direct(config, connection.installationId, connection.repository);
}

/** The merge-step operations for the gated repository. */
export function workerMergeRiskMergeActions(env: BugsprayBindings, connection: MergeRiskConnection): Promise<MergeRiskMergeActions | undefined> {
  return workerMergeRiskRoute(env, connection, "/internal/github/merge-risk/auto-merge", directMergeRiskMergeActions);
}
