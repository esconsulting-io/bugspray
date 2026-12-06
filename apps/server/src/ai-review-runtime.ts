import { failureCode } from "./automatic-pr-evidence.js";
import { createWorkersAiReviewProvider, renderAiReviewCheck, runAiReview, type AiReviewResult, type WorkersAiReviewInvoker } from "./ai-review.js";
import { AI_REVIEW_MAX_FILES, type AiReviewFile } from "./ai-review-diff.js";
import type { AiReviewPublisher } from "./ai-review-github.js";
import type { AiReviewStore } from "./ai-review-store.js";
import { aiReviewDiffPageSchema, mergeRiskPrSchema, MERGE_RISK_FILES_PER_PAGE, type MergeRiskActions } from "./merge-risk-github.js";
import type { MergeRiskHeads } from "./merge-risk-heads.js";
import { readMergeRiskSettings } from "./merge-risk-settings.js";
import { aiReviewLinkApplies } from "../../shared/merge-risk-settings.js";
import type { SuiteRegistryStore } from "./suite-registry-store.js";

// The tenant side of "Bugspray / AI review": one second-opinion model review per pull request head, run
// from its own queue message ("ai-review") once merge risk has scored the head. The model call can take
// minutes, far past merge risk's 20 s budget, so it never runs inside the suites publication:
//
//   suites settle -> merge risk scores the head -> queue "ai-review" -> this runner
//     -> claim the head -> read the head's diff from GitHub -> check in progress -> model -> record -> check result
//     -> re-score merge risk for the head: its risk signals reach the check, and a linked review applies its
//        raise or releases its wait.
//
// Shadow and on both publish the always-neutral check; only `on` with block_on_critical in enforce mode
// links it to merge risk (aiReviewLinkApplies). Every head is reviewed at most once: a recorded outcome is
// final unless it is `failed`, and a claim keeps duplicate deliveries from calling the model twice.

export type AiReviewRunOutcome =
  | "off" | "not_scored" | "not_current" | "already_reviewed" | "claimed_elsewhere" | "reviewed" | "not_reviewed" | "failed";

export type AiReviewRunner = { run(pr: number, candidate: string): Promise<AiReviewRunOutcome> };

export function createAiReviewRunner(options: {
  /** Merge-risk operations for the gated repository: `pr` and `pr-diff` reads. */
  actions: MergeRiskActions;
  publisher: AiReviewPublisher;
  reviews: AiReviewStore;
  heads: Pick<MergeRiskHeads, "read">;
  store: SuiteRegistryStore;
  repository: string;
  /** The Workers AI binding's transport; absent when the tenant has no `AI` binding. */
  invoke?: WorkersAiReviewInvoker;
  /** Linked mode: re-scores merge risk for a head whose review completed (MergeRiskPublisher.rescoreAiReview). */
  rescore?: (pr: number, candidate: string) => Promise<string>;
  dailyCap?: number;
  timeoutMs?: number;
}): AiReviewRunner {
  const { actions, publisher, reviews, repository } = options;

  async function currentPr(pr: number, candidate: string) {
    const details = mergeRiskPrSchema.parse(await actions({ kind: "pr", pr }, AbortSignal.timeout(15_000)));
    return details.number === pr && details.state === "open" && details.head.sha === candidate ? details : null;
  }

  /**
   * The head's changed files with patches, straight from GitHub's pull request files API for this exact head
   * (the broker refuses any other), or the not-reviewed outcome when they cannot all be read.
   */
  async function readDiff(pr: number, candidate: string, changedFiles: number): Promise<AiReviewFile[] | AiReviewResult> {
    const skip = (reason: "diff_too_large" | "incomplete_diff", detail: string): AiReviewResult => ({ status: "not_reviewed", reason, detail, stripped: [] });
    if (changedFiles > AI_REVIEW_MAX_FILES) return skip("diff_too_large", `${changedFiles} changed files; at most ${AI_REVIEW_MAX_FILES} are reviewed in one pass`);
    const files: AiReviewFile[] = [];
    for (let page = 1; page <= Math.max(1, Math.ceil(changedFiles / MERGE_RISK_FILES_PER_PAGE)); page++) {
      const read = aiReviewDiffPageSchema.parse(await actions({ kind: "pr-diff", pr, candidate, page }, AbortSignal.timeout(15_000)));
      if (read.status === "too_large") return skip("diff_too_large", `${read.patchBytes} bytes of diff on one page of changed files`);
      files.push(...read.files.map(f => ({ path: f.filename, status: f.status, additions: f.additions, deletions: f.deletions,
        ...(f.previous_filename ? { previousPath: f.previous_filename } : {}), patch: f.patch ?? null })));
      if (read.files.length < MERGE_RISK_FILES_PER_PAGE) break;
    }
    if (files.length < changedFiles) return skip("incomplete_diff", `GitHub listed ${files.length} of ${changedFiles} changed files`);
    return files;
  }

  async function review(pr: number, candidate: string, changedFiles: number, settings: Awaited<ReturnType<typeof readMergeRiskSettings>>): Promise<AiReviewResult> {
    const files = await readDiff(pr, candidate, changedFiles);
    if (!Array.isArray(files)) return files;
    // The check opens only once there is a diff to review: a GitHub outage before this retries the message instead.
    await publisher.publishInProgress({ number: pr, headSha: candidate });
    if (!options.invoke) return { status: "not_reviewed", reason: "ai_unavailable", detail: "this Bugspray deployment has no Workers AI binding", stripped: [] };
    return runAiReview({ files, areaRules: settings.areaRules, settings: settings.aiReview, provider: createWorkersAiReviewProvider({ invoke: options.invoke }),
      reviewsToday: await reviews.countToday(), ...(options.dailyCap !== undefined ? { dailyCap: options.dailyCap } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}) });
  }

  /**
   * The completed review reaches merge risk through a re-score. Linked mode depends on it (the head waits for
   * it forever otherwise), so a failed re-score throws and the message is retried; the retry finds the review
   * recorded and re-scores again. Otherwise it only refreshes the shown signals, so a failure is logged.
   */
  async function applyToMergeRisk(pr: number, candidate: string, settings: Awaited<ReturnType<typeof readMergeRiskSettings>>) {
    if (!options.rescore) return;
    const outcome = await options.rescore(pr, candidate);
    if (outcome !== "failed") return;
    if (aiReviewLinkApplies(settings)) throw new Error("ai_review_rescore_failed");
    console.warn("AI review signals not applied to merge risk", { kind: "ai_review_rescore_failed", pr });
  }

  async function run(pr: number, candidate: string): Promise<AiReviewRunOutcome> {
    const settings = await readMergeRiskSettings(options.store, repository);
    // The review rides merge risk: it reviews a head merge risk scored, planned or not.
    if (settings.mode === "off" || settings.aiReview.mode === "off") return "off";
    const head = await options.heads.read(pr, candidate);
    if (!head) return "not_scored";
    const existing = await reviews.read(repository, pr, candidate);
    if (existing && existing.status !== "failed") { await applyToMergeRisk(pr, candidate, settings); return "already_reviewed"; }
    if (!await reviews.claim(repository, pr, candidate)) return "claimed_elsewhere";
    let result: AiReviewResult;
    try {
      const details = await currentPr(pr, candidate);
      if (!details) { await reviews.release(repository, pr, candidate); return "not_current"; }
      result = await review(pr, candidate, details.changed_files, settings);
      await reviews.record(repository, pr, candidate, result);
    } catch (error) {
      // Nothing was recorded: the message is retried and the claim must not hold that retry off.
      await reviews.release(repository, pr, candidate).catch(() => {});
      if (failureCode(error) === "merge_risk_pr_not_current") return "not_current";
      throw error;
    }
    // The broker publishes only the current open head, so a head that moved meanwhile is refused there.
    const published = await publisher.publishResult({ number: pr, headSha: candidate }, renderAiReviewCheck(result));
    if (!published.ok && published.cause === "ai_review_pr_not_current") return "not_current";
    if (result.status === "failed") {
      await reviews.release(repository, pr, candidate);
      return "failed";
    }
    await applyToMergeRisk(pr, candidate, settings);
    return result.status;
  }

  return {
    async run(pr, candidate) {
      const outcome = await run(pr, candidate);
      console.info("AI review run", { kind: "ai_review_run", pr, outcome });
      return outcome;
    }
  };
}
