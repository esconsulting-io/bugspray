import type { PreflightReceipt } from "../../shared/preflight.js";
import { receiptLineCoverage } from "./merge-risk-coverage.js";
import { failureCode } from "./automatic-pr-evidence.js";
import { computeMergeRisk, mergeRiskEligibility, routeImpactReach, type MergeRiskCoverage, type MergeRiskInput, type MergeRiskRaise, type MergeRiskReason } from "./merge-risk.js";
import {
  coverageKeySchema, coverageLinesSchema, MERGE_RISK_FILE_PAGES, MERGE_RISK_FILES_PER_PAGE, mergeRiskCoverageSchema, mergeRiskFilesSchema, mergeRiskPrSchema, mergeRiskResultForCheck, mergeRiskTicketForCheck,
  type MergeRiskActions, type MergeRiskPrFile, type MergeRiskTestSources
} from "./merge-risk-github.js";
import { readMergeRiskRouteImpact } from "./merge-risk-route-impact.js";
import { readMergeRiskSettings } from "./merge-risk-settings.js";
import { disableBotAutoMerge, mergeAndReport, publishMergeRiskDecision, readOverride } from "./merge-risk-auto-merge.js";
import { MERGE_RISK_OVERRIDE_POLL_MS, MERGE_RISK_RETRY_INTERVAL_MS, MERGE_RISK_STRANDED_GRACE_MS, MERGE_RISK_STRANDED_WINDOW_MS, createMergeRiskHeads, type MergeRiskHead } from "./merge-risk-heads.js";
import type { MergeRiskMergeActions } from "./merge-risk-merge.js";
import { verifyPlannedTicket, type LinearIssueReader, type PlannedTicketResult } from "./merge-risk-ticket.js";
import type { SuiteRegistryStore } from "./suite-registry-store.js";
import { AI_REVIEW_PENDING_REASON, aiReviewAdjustment, aiReviewAwaited, aiReviewFindingReasons, aiReviewRaise, aiReviewSignalRaises } from "./ai-review.js";
import type { AiReviewStore } from "./ai-review-store.js";
import { aiReviewLinkApplies } from "../../shared/merge-risk-settings.js";

// The tenant side of the "Bugspray / merge risk" check. It follows the registered-suites check: while the
// suites run the check is in progress with no score; once they settle it completes with one score. It is
// informational in every mode and must never break or delay the suites flow, so every failure here is
// caught and logged with a stable code, and the whole step runs under one time budget.

/** The most the merge-risk step may add to a suites publication. */
export const MERGE_RISK_BUDGET_MS = 20_000;
/**
 * Coverage is best-effort within that budget: it runs beside the file and ticket reads and is abandoned
 * after this long, leaving the rest of the budget to score and publish without it.
 */
export const MERGE_RISK_COVERAGE_BUDGET_MS = 12_000;
/** The planned-ticket guidance comment runs after the check is published, under its own budget. */
export const MERGE_RISK_GUIDANCE_BUDGET_MS = 8_000;

export type MergeRiskSuitesState = "pending" | "passed" | "failed";
export type MergeRiskPublisher = {
  onSuitesPublished(pr: number, candidate: string, state: MergeRiskSuitesState): Promise<void>;
  /** A workflow run for the head completed: re-scores it once if its score read CI coverage as pending. */
  rescoreCoverage(pr: number, candidate: string): Promise<MergeRiskRescore>;
  /** One reconcile pass in enforce mode: late overrides and retryable merge failures, bounded. */
  sweep(): Promise<void>;
  /** The head's AI review completed: re-scores it so the review's part of the score (or its release) applies. */
  rescoreAiReview(pr: number, candidate: string): Promise<MergeRiskRescore>;
};
export type MergeRiskRescore = "off" | "not_waiting" | "not_current" | "still_pending" | "claimed_elsewhere" | "rescored" | "failed";

export function createMergeRiskPublisher(options: {
  actions: MergeRiskActions;
  lookupReceipt?: (repository: string, key: { mergedTreeSha: string; manifestDigest: string }) => Promise<Pick<PreflightReceipt, "id" | "lcov"> | null>;
  store: SuiteRegistryStore;
  /** GitHub id and full name of the repository the suites check gates. */
  repositoryId: number;
  repository: string;
  /** Throws when Linear is not connected or unavailable; the ticket gate then reads `linear_not_connected` or `linear_unavailable`. */
  linearReader: LinearIssueReader;
  /** The merge step (merge-risk-merge.ts); without it nothing merges and no override is read. */
  autoMerge?: MergeRiskMergeActions;
  /**
   * The AI review (ai-review-runtime.ts): the head's stored review, read for its part of the score and,
   * in enforce mode, its wait; and the queue request for a scored head. Without them (no Workers AI) no
   * review is requested and nothing waits for one.
   */
  aiReviews?: Pick<AiReviewStore, "read">;
  requestAiReview?: (pr: number, candidate: string) => Promise<unknown>;
  budgetMs?: number;
  coverageBudgetMs?: number;
  now?: () => number;
}): MergeRiskPublisher {
  const { actions, store, repositoryId, repository, linearReader } = options;
  const heads = createMergeRiskHeads(store, repository, options.now);
  const budget = () => AbortSignal.timeout(options.budgetMs ?? MERGE_RISK_BUDGET_MS);
  // One publisher serves one pass of the flow, which can publish the same state several times (pending
  // before and after binding a request). The last state published per head is not published again.
  const published = new Map<string, MergeRiskSuitesState>();
  const inFlight = new Map<string, Promise<void>>();

  async function readFiles(pr: number, changedFiles: number, signal: AbortSignal) {
    const files: MergeRiskPrFile[] = [];
    const pages = Math.min(MERGE_RISK_FILE_PAGES, Math.max(1, Math.ceil(changedFiles / MERGE_RISK_FILES_PER_PAGE)));
    for (let page = 1; page <= pages; page++) {
      const batch = mergeRiskFilesSchema.parse(await actions({ kind: "pr-files", pr, page }, signal));
      files.push(...batch);
      if (batch.length < MERGE_RISK_FILES_PER_PAGE) break;
    }
    return { files, truncated: changedFiles > files.length };
  }

  async function receiptCoverage(pr: number, candidate: string, signal: AbortSignal) {
    if (!options.lookupReceipt) return null;
    const { key } = coverageKeySchema.parse(await actions({ kind: "coverage-key", pr, candidate }, signal));
    if (!key) return null;
    const { merge, base, ...binding } = key;
    const receipt = await options.lookupReceipt(repository, binding);
    if (!receipt) return null;
    if (!receipt.lcov) throw new Error("preflight_coverage_missing");
    const { lines } = coverageLinesSchema.parse(await actions({ kind: "coverage-lines", pr, candidate, merge, base }, signal));
    if (!lines) throw new Error("preflight_coverage_untrusted");
    const changed = new Map(lines.changed);
    return { status: "found" as const, receiptId: receipt.id, patchless: lines.patchless, files: receiptLineCoverage(changed, receipt.lcov) };
  }

  async function readCoverage(pr: number, candidate: string, signal: AbortSignal): Promise<{ coverage: MergeRiskCoverage[] | null; source: MergeRiskTestSources["coverage"]; cause?: string }> {
    try {
      const ms = options.coverageBudgetMs ?? MERGE_RISK_COVERAGE_BUDGET_MS;
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(ms)]);
      // Reserve time for CI even if a policy or storage read stalls outside the broker.
      const attempt = AbortSignal.any([deadline, AbortSignal.timeout(Math.floor(ms * 2 / 3))]);
      const local = await Promise.race([receiptCoverage(pr, candidate, attempt), new Promise<never>((_, reject) => {
        attempt.addEventListener("abort", () => reject(attempt.reason), { once: true });
      })]).catch(error => {
        if (signal.aborted || failureCode(error) === "merge_risk_pr_not_current") throw error;
        console.warn("Preflight receipt coverage unavailable, falling back to bugspray-coverage", { pr, cause: failureCode(error) });
        return null;
      });
      const read = local ?? mergeRiskCoverageSchema.parse(await actions({ kind: "coverage", pr, candidate }, deadline));
      if (read.status !== "found") return { coverage: null, source: { status: read.status } };
      const changedLines = read.files.reduce((sum, f) => sum + f.changedLines, 0), coveredChangedLines = read.files.reduce((sum, f) => sum + f.coveredChangedLines, 0);
      return { coverage: read.files, source: { status: "used", ...(local ? { receiptId: local.receiptId } : {}), files: read.files.length, changedLines, coveredChangedLines, patchless: read.patchless } };
    } catch (error) {
      const cause = failureCode(error);
      // The whole step's budget is spent, or the head moved on: that is the step's failure, not coverage's.
      if (signal.aborted || cause === "merge_risk_pr_not_current") throw error;
      console.warn("Merge risk coverage unavailable", { kind: "merge_risk_coverage_unavailable", pr, cause });
      return { coverage: null, source: { status: "unavailable" }, cause };
    }
  }

  async function readRouteImpact(pr: number, candidate: string, files: MergeRiskPrFile[]): Promise<{ routeImpact: MergeRiskInput["routeImpact"]; source: MergeRiskTestSources["routeImpact"] }> {
    try {
      const read = await readMergeRiskRouteImpact(store, { repositoryId, repository, pr, head: candidate }, files.map(f => f.filename));
      if (read.status !== "used") return { routeImpact: null, source: { status: read.status } };
      return { routeImpact: read.routeImpact, source: { status: "used", ...routeImpactReach(files.map(f => f.filename), read.routeImpact) } };
    } catch (error) {
      console.warn("Merge risk route impact unavailable", { kind: "merge_risk_route_impact_unavailable", pr, cause: failureCode(error) });
      return { routeImpact: null, source: { status: "unavailable" } };
    }
  }

  /** The head's durable decision is best-effort: losing it only loses a later revisit, never the check. */
  async function remember(pr: number, write: () => Promise<void>) {
    try { await write(); }
    catch (error) { console.warn("Merge risk head not recorded", { kind: "merge_risk_head_unrecorded", pr, cause: failureCode(error) }); }
  }

  /** Whether `candidate` is still the open head of the pull request. */
  async function currentHead(pr: number, candidate: string, signal: AbortSignal) {
    const details = mergeRiskPrSchema.parse(await actions({ kind: "pr", pr }, signal));
    return details.number === pr && details.state === "open" && details.head.sha === candidate;
  }

  /**
   * The head's AI review, whenever the review is on or in shadow. Every pull request is reviewed, planned or
   * not: its signals are measured against outcomes before they move a score, and a review is cheap beside a
   * missed auth change. Only auto-merge stays limited to planned tickets.
   */
  async function readAiReview(pr: number, candidate: string, settings: Settings) {
    if (settings.aiReview.mode === "off" || !options.aiReviews) return null;
    return options.aiReviews.read(repository, pr, candidate);
  }

  /** Queues the head's one AI review; a head already reviewed (or not reviewable) is not queued again. Best-effort. */
  async function requestAiReview(pr: number, candidate: string, settings: Settings, review: Awaited<ReturnType<typeof readAiReview>>) {
    if (settings.aiReview.mode === "off" || !options.requestAiReview || (review && review.status !== "failed")) return;
    try { await options.requestAiReview(pr, candidate); }
    catch (error) { console.warn("AI review not requested", { kind: "ai_review_request_failed", pr, cause: failureCode(error) }); }
  }

  type Settings = Awaited<ReturnType<typeof readMergeRiskSettings>>;
  type Coverage = Awaited<ReturnType<typeof readCoverage>>;
  /** `displayOnly`: republish the score (e.g. with a review's uncounted signals) without merging or reading an override. */
  async function complete(pr: number, candidate: string, suites: "passed" | "failed", settings: Settings, signal: AbortSignal, preread?: Coverage, preticket?: PlannedTicketResult, displayOnly = false) {
    const details = mergeRiskPrSchema.parse(await actions({ kind: "pr", pr }, signal));
    if (details.number !== pr || details.head.sha !== candidate) throw new Error("merge_risk_pr_not_current");
    // Test evidence only earns credit behind passed suites, so a failed run reads none of it.
    const passed = suites === "passed";
    const [{ files, truncated }, ticket, coverage] = await Promise.all([
      readFiles(pr, details.changed_files, signal),
      // A re-score keeps the ticket verdict already published for this head rather than asking Linear again.
      preticket ?? verifyPlannedTicket({ title: details.title, branch: details.head.ref, prCreatedAt: details.created_at }, linearReader,
        { allowedTeamKeys: settings.allowedLinearTeamKeys, signal }),
      passed ? (preread ?? readCoverage(pr, candidate, signal)) : null
    ]);
    // One score: with the review on, its risk signals raise impact and floor, a critical finding lifts the score
    // above the threshold, and its own risk then pulls the result at most 15 points (aiReviewAdjustment). In
    // shadow the same rows are shown at zero points. In enforce mode, no completed review yet holds auto-merge.
    const review = await readAiReview(pr, candidate, settings);
    const linked = aiReviewLinkApplies(settings);
    const reviewRaises = review ? [aiReviewRaise(review, settings.threshold), ...aiReviewSignalRaises(review)].flatMap(r => r ? [r] : []) : [];
    const raises = linked ? reviewRaises : [];
    const reviewing = Boolean(options.aiReviews && options.requestAiReview);
    // A runtime that cannot review (no Workers AI) never waits for one.
    const awaited = reviewing && ticket.status === "valid" && aiReviewAwaited(settings, review);
    const route = passed ? await readRouteImpact(pr, candidate, files) : null;
    const computed = computeMergeRisk({
      files: files.map(f => ({ path: f.filename, status: f.status, additions: f.additions, deletions: f.deletions, ...(f.previous_filename ? { previousPath: f.previous_filename } : {}) })),
      suites: { state: suites },
      coverage: coverage?.coverage ?? null,
      routeImpact: route?.routeImpact ?? null,
      areaRules: settings.areaRules ?? undefined,
      ...(raises.length ? { raises } : {})
    });
    // A 0-point reason says why coverage earned nothing when it was there to read but could not be.
    let result = coverage?.cause ? withReason(computed, { signal: "tests:coverage_unavailable", evidence: `coverage artifact not read: ${coverage.cause}`, points: 0 }) : computed;
    result = withAiReview(result, settings, review, reviewRaises, linked, reviewing);
    const tests = coverage && route ? { routeImpact: route.source, coverage: coverage.source } : undefined;
    const eligibility = mergeRiskEligibility({ score: result.score, threshold: settings.threshold, suites: { state: suites }, ticket, override: false, aiReviewAwaited: awaited });
    // Publishes the check, applying a human override to the threshold gate, and in enforce mode requests the merge.
    // A head merged or closed meanwhile is still scored, but nothing is merged or overridden for it; nor on a display-only republish.
    const decided = await publishMergeRiskDecision({ actions, autoMerge: !displayOnly && details.state === "open" ? options.autoMerge : undefined, signal, check: { kind: "merge-risk-check", pr, candidate, state: "completed",
      mode: settings.mode === "enforce" ? "enforce" : "shadow", threshold: settings.threshold, suites, result: mergeRiskResultForCheck(result), eligibility,
      ticket: mergeRiskTicketForCheck(ticket), files: { scored: files.length, truncated }, ...(tests ? { tests } : {}), ...(awaited ? { aiReviewAwaited: true as const } : {}) } });
    // A display-only republish keeps the recorded decision (and any auto-merge outcome) as it was.
    if (!displayOnly) await remember(pr, () => heads.record(decided.check, decided.outcome));
    // After the head is recorded: the review reads the ticket verdict from that row.
    await requestAiReview(pr, candidate, settings, review);
    // Dependency bots cannot link an issue, and their version branches read as keys (`ws-7.5.14`): no comment for them.
    if (!displayOnly && details.state === "open" && !/^(dependabot|renovate)\//.test(details.head.ref)) {
      await publishGuidance(pr, candidate, settings, { score: result.score, suites, ticket });
    }
  }

  /**
   * The sticky "how to link a planned issue" comment (merge-risk-guidance.ts): written for an unplanned head,
   * and edited to say so once the pull request is linked. Best-effort under its own short budget: it never
   * fails or delays the check.
   */
  async function publishGuidance(pr: number, candidate: string, settings: Settings, scored: { score: number; suites: "passed" | "failed"; ticket: PlannedTicketResult }) {
    const { ticket } = scored;
    const checked = mergeRiskTicketForCheck(ticket);
    const stateName = checked.stateName?.replace(/[`*_[\]<>|\\]+/g, " ").trim().slice(0, 60);
    try {
      await actions({ kind: "ticket-guidance", pr, candidate, mode: settings.mode === "enforce" ? "enforce" : "shadow", score: scored.score, threshold: settings.threshold,
        suites: scored.suites, allowedTeamKeys: settings.allowedLinearTeamKeys.map(k => k.trim().toUpperCase()).filter(k => /^[A-Z]{2,7}$/.test(k)).slice(0, 20),
        ticket: { status: checked.status, ...(checked.key ? { key: checked.key } : {}), ...(checked.url ? { url: checked.url } : {}), ...(stateName ? { stateName } : {}) } },
        AbortSignal.timeout(MERGE_RISK_GUIDANCE_BUDGET_MS));
    } catch (error) {
      console.warn("Merge risk ticket guidance not published", { kind: "merge_risk_ticket_guidance_failed", pr, cause: failureCode(error) });
    }
  }

  async function publish(pr: number, candidate: string, state: MergeRiskSuitesState) {
    const signal = budget();
    const settings = await readMergeRiskSettings(store, repository);
    if (settings.mode === "off") return;
    if (state === "pending") {
      // The check reopens for this head: its earlier decision is no longer one to revisit.
      await remember(pr, () => heads.forget(pr, candidate));
      await actions({ kind: "merge-risk-check", pr, candidate, state: "pending" }, signal);
      // A new head starts unscored: auto-merge Bugspray enabled for an earlier head must not carry over.
      if (settings.mode === "enforce") await disableBotAutoMerge(options.autoMerge, pr, signal);
      return;
    }
    try {
      await complete(pr, candidate, state, settings, signal);
    } catch (error) {
      // Complete the check rather than leave it in progress: a passed suites check is final for its head and
      // will not call again. A head that moved on needs nothing; the new head starts over.
      const cause = failureCode(error);
      if (cause !== "merge_risk_pr_not_current") {
        await actions({ kind: "merge-risk-check", pr, candidate, state: "unavailable", cause }, AbortSignal.timeout(5_000))
          .catch(fallback => console.warn("Merge risk check unavailable", { kind: "merge_risk_unavailable", pr, state, cause: failureCode(fallback) }));
      }
      throw error;
    }
  }

  // Coverage came after the score: CI finished after the suites. The stored suites state is kept (only a
  // passed head reads coverage), the same publisher path runs, and the claim makes it happen once per head.
  // Coverage still running elsewhere, or unreadable, leaves the claim for the next completed run.
  async function rescoreCoverage(pr: number, candidate: string): Promise<MergeRiskRescore> {
    const signal = budget();
    const settings = await readMergeRiskSettings(store, repository);
    if (settings.mode === "off") return "off";
    const head = await heads.read(pr, candidate);
    if (!head || head.suites !== "passed" || head.coverage !== "pending" || head.coverage_rescored_at) return "not_waiting";
    if (!await currentHead(pr, candidate, signal)) { await heads.forget(pr, candidate); return "not_current"; }
    const coverage = await readCoverage(pr, candidate, signal);
    if (coverage.source.status === "pending" || coverage.source.status === "unavailable") return "still_pending";
    if (!await heads.claimCoverage(pr, candidate)) return "claimed_elsewhere";
    await complete(pr, candidate, head.suites, settings, signal, coverage);
    return "rescored";
  }

  // The review finished after the score: the same publisher path runs with the stored suites state and the
  // ticket verdict already published, now reading the review, so the one score takes it in (on) or shows it at
  // zero points (shadow). Counted, the new score is the head's decision; a shadow republish never merges.
  async function rescoreAiReview(pr: number, candidate: string): Promise<MergeRiskRescore> {
    const signal = budget();
    const settings = await readMergeRiskSettings(store, repository);
    if (settings.mode === "off") return "off";
    if (settings.aiReview.mode === "off") return "not_waiting";
    const head = await heads.read(pr, candidate);
    if (!head) return "not_waiting";
    if (!await currentHead(pr, candidate, signal)) { await heads.forget(pr, candidate); return "not_current"; }
    await complete(pr, candidate, head.suites, settings, signal, undefined, head.check.ticket, !aiReviewLinkApplies(settings));
    return "rescored";
  }

  // One head the sweep revisits. A threshold failure re-reads the override and, with one, publishes the
  // stored decision again with the override applied, which in enforce mode requests the merge. A retryable
  // merge failure requests the merge again for the stored eligible decision. A head that moved or closed
  // is forgotten. The broker re-verifies the published check before any merge, as on the first attempt.
  async function revisit(head: MergeRiskHead) {
    const autoMerge = options.autoMerge!;
    const { pull_request_number: pr, candidate_commit: candidate } = head;
    const lifting = head.failed_gate === "threshold";
    if (!await heads.claimSweep(pr, candidate, lifting ? MERGE_RISK_OVERRIDE_POLL_MS : MERGE_RISK_RETRY_INTERVAL_MS)) return;
    const signal = budget();
    if (!await currentHead(pr, candidate, signal)) { await heads.forget(pr, candidate); return; }
    if (lifting) {
      const login = await readOverride(autoMerge, pr, candidate, signal);
      if (!login) return;
      const decided = await publishMergeRiskDecision({ actions, autoMerge, signal, check: head.check, override: login });
      await heads.record(decided.check, decided.outcome);
      return;
    }
    await heads.record(head.check, await mergeAndReport(actions, autoMerge, head.check, signal));
  }

  /**
   * Finishes heads the suites flow left with an in-progress merge-risk check: their suites settled (passed,
   * failed or blocked) but no decision was ever recorded, because the one publish after them was lost; or the
   * pull request closed or moved on while the suites were still running (superseded). Runs in every mode,
   * bounded, and each head at most once: the claim row is written before the attempt.
   */
  async function finalizeStranded() {
    const now = options.now?.() ?? Date.now();
    for (const head of await heads.stranded(new Date(now - MERGE_RISK_STRANDED_WINDOW_MS).toISOString(), new Date(now - MERGE_RISK_STRANDED_GRACE_MS).toISOString())) {
      const { pull_request_number: pr, candidate_commit: candidate } = head;
      const suites = head.state === "passed" ? "passed" : head.state === "superseded" ? null : "failed";
      if (!await heads.claimFinalize(pr, candidate, suites ? `scored_${suites}` : "suites_did_not_settle")) continue;
      try {
        if (suites) await publish(pr, candidate, suites);
        else await actions({ kind: "merge-risk-check", pr, candidate, state: "unavailable", cause: "suites_did_not_settle" }, budget());
        console.info("Merge risk head finalized", { kind: "merge_risk_finalized", pr, suites: suites ?? "unsettled" });
      } catch (error) {
        console.warn("Merge risk head not finalized", { kind: "merge_risk_finalize_failed", pr, cause: failureCode(error) });
      }
    }
  }

  async function sweep() {
    await heads.prune().catch(error => console.warn("Merge risk heads not pruned", { kind: "merge_risk_heads_prune_failed", cause: failureCode(error) }));
    await finalizeStranded().catch(error => console.warn("Merge risk finalize failed", { kind: "merge_risk_finalize_sweep_failed", cause: failureCode(error) }));
    // Shadow never merges, and an override or a retry only matters to a merge.
    const settings = await readMergeRiskSettings(store, repository);
    if (settings.mode !== "enforce" || !options.autoMerge) return;
    for (const head of await heads.due()) {
      try { await revisit(head); }
      catch (error) {
        const cause = failureCode(error);
        if (cause === "merge_risk_pr_not_current") await heads.forget(head.pull_request_number, head.candidate_commit).catch(() => {});
        console.warn("Merge risk revisit failed", { kind: "merge_risk_revisit_failed", pr: head.pull_request_number, cause });
      }
    }
  }

  /** A late re-score never throws: a head that moved is forgotten, and any other failure is logged and reported. */
  async function contained(pr: number, candidate: string, rescore: () => Promise<MergeRiskRescore>): Promise<MergeRiskRescore> {
    try { return await rescore(); }
    catch (error) {
      const cause = failureCode(error);
      if (cause === "merge_risk_pr_not_current") { await heads.forget(pr, candidate).catch(() => {}); return "not_current"; }
      console.warn("Merge risk re-score failed", { kind: "merge_risk_rescore_failed", pr, cause });
      return "failed";
    }
  }

  return {
    rescoreCoverage: (pr, candidate) => contained(pr, candidate, () => rescoreCoverage(pr, candidate)),
    rescoreAiReview: (pr, candidate) => contained(pr, candidate, () => rescoreAiReview(pr, candidate)),
    async sweep() {
      try { await sweep(); }
      catch (error) { console.warn("Merge risk sweep failed", { kind: "merge_risk_sweep_failed", cause: failureCode(error) }); }
    },
    async onSuitesPublished(pr, candidate, state) {
      const key = `${pr}:${candidate}`;
      if (published.get(key) === state) return;
      const flightKey = `${key}:${state}`;
      const running = inFlight.get(flightKey);
      if (running) return running;
      const attempt = publish(pr, candidate, state)
        .then(() => { published.set(key, state); })
        .catch(error => { console.warn("Merge risk check failed", { kind: "merge_risk_failed", pr, state, cause: failureCode(error) }); })
        .finally(() => inFlight.delete(flightKey));
      inFlight.set(flightKey, attempt);
      return attempt;
    }
  };
}

/**
 * The review's rows on the one score. Counted (on): the adjustment moves the score by its points; shadow: the
 * raises and the adjustment are shown at zero points with what they would have done. Either way the review's
 * warnings are shown, and a review not yet finished says the score may still move.
 */
function withAiReview(result: ReturnType<typeof computeMergeRisk>, settings: { aiReview: { mode: string } }, review: Awaited<ReturnType<AiReviewStore["read"]>>,
  raises: MergeRiskRaise[], counted: boolean, reviewing: boolean): ReturnType<typeof computeMergeRisk> {
  if (settings.aiReview.mode === "off") return result;
  if (!review) return reviewing ? withReason(result, AI_REVIEW_PENDING_REASON) : result;
  const adjustment = aiReviewAdjustment(result, review);
  let next = result;
  if (counted && adjustment) next = withReason({ ...next, score: next.score + adjustment.points }, adjustment);
  else if (adjustment) next = withReason(next, { ...adjustment, signal: `${adjustment.signal}:not_counted`, points: 0, detail: `${adjustment.detail}; would move it ${adjustment.points > 0 ? "+" : ""}${adjustment.points}` });
  if (!counted) for (const raise of raises) next = withReason(next, { signal: `${raise.signal}:not_counted`, evidence: raise.evidence, points: 0,
    detail: `AI review${raise.impact !== undefined ? `; would raise impact to ${raise.impact}` : ""}${raise.floor !== undefined ? `; would raise the floor to ${raise.floor}` : ""}` });
  for (const reason of aiReviewFindingReasons(review)) next = withReason(next, reason);
  return next;
}

/** Adds a reason in the engine's order; a 0-point reason leaves the sum, and so the score, unchanged. */
function withReason(result: ReturnType<typeof computeMergeRisk>, reason: MergeRiskReason): ReturnType<typeof computeMergeRisk> {
  const reasons = [...result.reasons, reason].sort((a, b) => b.points - a.points || a.signal.localeCompare(b.signal) || a.evidence.localeCompare(b.evidence));
  return { ...result, reasons };
}

/** Wraps a suites `publish` so the merge-risk check follows each successful publication, best-effort. */
export function withMergeRisk<A extends [number, string, string, MergeRiskSuitesState, ...unknown[]]>(
  publish: (...args: A) => Promise<void>, mergeRisk: Pick<MergeRiskPublisher, "onSuitesPublished"> | undefined,
  /** Runs the follow-up later instead of inside the caller (which holds the suites lease); default: now. */
  defer?: (followUp: () => Promise<void>) => void
): (...args: A) => Promise<void> {
  if (!mergeRisk) return publish;
  return async (...args: A) => {
    // A failed suites publication throws to the flow as before and is retried there; only a published state is followed.
    await publish(...args);
    const followUp = async () => {
      try { await mergeRisk.onSuitesPublished(args[0], args[1], args[3]); }
      catch (error) { console.warn("Merge risk check failed", { kind: "merge_risk_failed", pr: args[0], cause: failureCode(error) }); }
    };
    if (defer) defer(followUp); else await followUp();
  };
}
