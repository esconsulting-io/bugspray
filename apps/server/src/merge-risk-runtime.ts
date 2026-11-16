import { failureCode } from "./automatic-pr-evidence.js";
import { computeMergeRisk, mergeRiskEligibility, routeImpactReach, type MergeRiskCoverage, type MergeRiskInput, type MergeRiskReason } from "./merge-risk.js";
import {
  MERGE_RISK_FILE_PAGES, MERGE_RISK_FILES_PER_PAGE, mergeRiskCoverageSchema, mergeRiskFilesSchema, mergeRiskPrSchema, mergeRiskResultForCheck, mergeRiskTicketForCheck,
  type MergeRiskActions, type MergeRiskPrFile, type MergeRiskTestSources
} from "./merge-risk-github.js";
import { readMergeRiskRouteImpact } from "./merge-risk-route-impact.js";
import { readMergeRiskSettings } from "./merge-risk-settings.js";
import { disableBotAutoMerge, publishMergeRiskDecision } from "./merge-risk-auto-merge.js";
import type { MergeRiskMergeActions } from "./merge-risk-merge.js";
import { verifyPlannedTicket, type LinearIssueReader } from "./merge-risk-ticket.js";
import type { SuiteRegistryStore } from "./suite-registry-store.js";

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

export type MergeRiskSuitesState = "pending" | "passed" | "failed";
export type MergeRiskPublisher = { onSuitesPublished(pr: number, candidate: string, state: MergeRiskSuitesState): Promise<void> };

export function createMergeRiskPublisher(options: {
  actions: MergeRiskActions;
  store: SuiteRegistryStore;
  /** GitHub id and full name of the repository the suites check gates. */
  repositoryId: number;
  repository: string;
  /** Throws when Linear is not connected; the ticket gate then reads `linear_unavailable`. */
  linearReader: LinearIssueReader;
  /** The merge step (merge-risk-merge.ts); without it nothing merges and no override is read. */
  autoMerge?: MergeRiskMergeActions;
  budgetMs?: number;
  coverageBudgetMs?: number;
}): MergeRiskPublisher {
  const { actions, store, repositoryId, repository, linearReader } = options;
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

  // Changed-line coverage from the head's CI artifact. Anything short of a parsed artifact is no coverage;
  // a failure or timeout is also reported, so the check can say why.
  async function readCoverage(pr: number, candidate: string, signal: AbortSignal): Promise<{ coverage: MergeRiskCoverage[] | null; source: MergeRiskTestSources["coverage"]; cause?: string }> {
    try {
      const read = mergeRiskCoverageSchema.parse(await actions({ kind: "coverage", pr, candidate },
        AbortSignal.any([signal, AbortSignal.timeout(options.coverageBudgetMs ?? MERGE_RISK_COVERAGE_BUDGET_MS)])));
      if (read.status !== "found") return { coverage: null, source: { status: read.status } };
      const changedLines = read.files.reduce((sum, f) => sum + f.changedLines, 0), coveredChangedLines = read.files.reduce((sum, f) => sum + f.coveredChangedLines, 0);
      return { coverage: read.files, source: { status: "used", files: read.files.length, changedLines, coveredChangedLines, patchless: read.patchless } };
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

  async function complete(pr: number, candidate: string, suites: "passed" | "failed", settings: Awaited<ReturnType<typeof readMergeRiskSettings>>, signal: AbortSignal) {
    const details = mergeRiskPrSchema.parse(await actions({ kind: "pr", pr }, signal));
    if (details.number !== pr || details.head.sha !== candidate) throw new Error("merge_risk_pr_not_current");
    // Test evidence only earns credit behind passed suites, so a failed run reads none of it.
    const passed = suites === "passed";
    const [{ files, truncated }, ticket, coverage] = await Promise.all([
      readFiles(pr, details.changed_files, signal),
      verifyPlannedTicket({ title: details.title, branch: details.head.ref, prCreatedAt: details.created_at }, linearReader,
        { allowedTeamKeys: settings.allowedLinearTeamKeys, signal }),
      passed ? readCoverage(pr, candidate, signal) : null
    ]);
    const route = passed ? await readRouteImpact(pr, candidate, files) : null;
    const computed = computeMergeRisk({
      files: files.map(f => ({ path: f.filename, status: f.status, additions: f.additions, deletions: f.deletions, ...(f.previous_filename ? { previousPath: f.previous_filename } : {}) })),
      suites: { state: suites },
      coverage: coverage?.coverage ?? null,
      routeImpact: route?.routeImpact ?? null,
      areaRules: settings.areaRules ?? undefined
    });
    // A 0-point reason says why coverage earned nothing when it was there to read but could not be.
    const result = coverage?.cause ? withReason(computed, { signal: "tests:coverage_unavailable", evidence: `coverage artifact not read: ${coverage.cause}`, points: 0 }) : computed;
    const tests = coverage && route ? { routeImpact: route.source, coverage: coverage.source } : undefined;
    const eligibility = mergeRiskEligibility({ score: result.score, threshold: settings.threshold, suites: { state: suites }, ticket, override: false });
    // Publishes the check, applying a human override to the threshold gate, and in enforce mode requests the merge.
    await publishMergeRiskDecision({ actions, autoMerge: options.autoMerge, signal, check: { kind: "merge-risk-check", pr, candidate, state: "completed",
      mode: settings.mode === "enforce" ? "enforce" : "shadow", threshold: settings.threshold, suites, result: mergeRiskResultForCheck(result), eligibility,
      ticket: mergeRiskTicketForCheck(ticket), files: { scored: files.length, truncated }, ...(tests ? { tests } : {}) } });
  }

  async function publish(pr: number, candidate: string, state: MergeRiskSuitesState) {
    const signal = AbortSignal.timeout(options.budgetMs ?? MERGE_RISK_BUDGET_MS);
    const settings = await readMergeRiskSettings(store, repository);
    if (settings.mode === "off") return;
    if (state === "pending") {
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

  return {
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

/** Adds a reason in the engine's order; a 0-point reason leaves the sum, and so the score, unchanged. */
function withReason(result: ReturnType<typeof computeMergeRisk>, reason: MergeRiskReason): ReturnType<typeof computeMergeRisk> {
  const reasons = [...result.reasons, reason].sort((a, b) => b.points - a.points || a.signal.localeCompare(b.signal) || a.evidence.localeCompare(b.evidence));
  return { ...result, reasons };
}

/** Wraps a suites `publish` so the merge-risk check follows each successful publication, best-effort. */
export function withMergeRisk<A extends [number, string, string, MergeRiskSuitesState, ...unknown[]]>(
  publish: (...args: A) => Promise<void>, mergeRisk: MergeRiskPublisher | undefined
): (...args: A) => Promise<void> {
  if (!mergeRisk) return publish;
  return async (...args: A) => {
    // A failed suites publication throws to the flow as before and is retried there; only a published state is followed.
    await publish(...args);
    try { await mergeRisk.onSuitesPublished(args[0], args[1], args[3]); }
    catch (error) { console.warn("Merge risk check failed", { kind: "merge_risk_failed", pr: args[0], cause: failureCode(error) }); }
  };
}
