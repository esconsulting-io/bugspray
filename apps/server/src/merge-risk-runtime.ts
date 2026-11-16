import { failureCode } from "./automatic-pr-evidence.js";
import { computeMergeRisk, mergeRiskEligibility } from "./merge-risk.js";
import {
  MERGE_RISK_FILE_PAGES, MERGE_RISK_FILES_PER_PAGE, mergeRiskFilesSchema, mergeRiskPrSchema, mergeRiskResultForCheck, mergeRiskTicketForCheck,
  type MergeRiskActions, type MergeRiskPrFile
} from "./merge-risk-github.js";
import { readMergeRiskSettings } from "./merge-risk-settings.js";
import { verifyPlannedTicket, type LinearIssueReader } from "./merge-risk-ticket.js";
import type { SuiteRegistryStore } from "./suite-registry-store.js";

// The tenant side of the "Bugspray / merge risk" check. It follows the registered-suites check: while the
// suites run the check is in progress with no score; once they settle it completes with one score. It is
// informational in every mode and must never break or delay the suites flow, so every failure here is
// caught and logged with a stable code, and the whole step runs under one time budget.

/** The most the merge-risk step may add to a suites publication. */
export const MERGE_RISK_BUDGET_MS = 20_000;

export type MergeRiskSuitesState = "pending" | "passed" | "failed";
export type MergeRiskPublisher = { onSuitesPublished(pr: number, candidate: string, state: MergeRiskSuitesState): Promise<void> };

export function createMergeRiskPublisher(options: {
  actions: MergeRiskActions;
  store: SuiteRegistryStore;
  /** GitHub full name of the repository the suites check gates. */
  repository: string;
  /** Throws when Linear is not connected; the ticket gate then reads `linear_unavailable`. */
  linearReader: LinearIssueReader;
  budgetMs?: number;
}): MergeRiskPublisher {
  const { actions, store, repository, linearReader } = options;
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

  async function complete(pr: number, candidate: string, suites: "passed" | "failed", settings: Awaited<ReturnType<typeof readMergeRiskSettings>>, signal: AbortSignal) {
    const details = mergeRiskPrSchema.parse(await actions({ kind: "pr", pr }, signal));
    if (details.number !== pr || details.head.sha !== candidate) throw new Error("merge_risk_pr_not_current");
    const [{ files, truncated }, ticket] = await Promise.all([
      readFiles(pr, details.changed_files, signal),
      verifyPlannedTicket({ title: details.title, branch: details.head.ref, prCreatedAt: details.created_at }, linearReader,
        { allowedTeamKeys: settings.allowedLinearTeamKeys, signal })
    ]);
    // TODO(merge-risk): pass `coverage` (CI changed-line coverage) and `routeImpact` (route impact analysis)
    // once they are available for automatic PRs; without them a passing suite earns no test confidence.
    const result = computeMergeRisk({
      files: files.map(f => ({ path: f.filename, status: f.status, additions: f.additions, deletions: f.deletions, ...(f.previous_filename ? { previousPath: f.previous_filename } : {}) })),
      suites: { state: suites },
      areaRules: settings.areaRules ?? undefined
    });
    const eligibility = mergeRiskEligibility({ score: result.score, threshold: settings.threshold, suites: { state: suites }, ticket, override: false });
    // TODO(merge-risk enforce): when settings.mode === "enforce" && eligibility.eligible, this is where auto-merge
    // would be requested. It needs GitHub App permissions Bugspray does not hold (contents/pull_requests write),
    // so `enforce` is stored but nothing acts on it yet.
    await actions({ kind: "merge-risk-check", pr, candidate, state: "completed", mode: settings.mode === "enforce" ? "enforce" : "shadow",
      threshold: settings.threshold, suites, result: mergeRiskResultForCheck(result), eligibility, ticket: mergeRiskTicketForCheck(ticket),
      files: { scored: files.length, truncated } }, signal);
  }

  async function publish(pr: number, candidate: string, state: MergeRiskSuitesState) {
    const signal = AbortSignal.timeout(options.budgetMs ?? MERGE_RISK_BUDGET_MS);
    const settings = await readMergeRiskSettings(store, repository);
    if (settings.mode === "off") return;
    if (state === "pending") { await actions({ kind: "merge-risk-check", pr, candidate, state: "pending" }, signal); return; }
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
