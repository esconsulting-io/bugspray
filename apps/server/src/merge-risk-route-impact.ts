import { z } from "zod";
import type { MergeRiskInput } from "./merge-risk.js";
import type { SuiteRegistryStore } from "./suite-registry-store.js";
import { readStoredRouteImpact } from "./suite-planning-impact.js";

// Route impact for the merge risk score: the analysis the PR gate already stored for this exact
// repository, pull request and head (pr_runs.impacted_routes). It is read, never recomputed, and
// it only ever earns credit when it parses: a missing, invalid or over-budget row reads as no
// analysis, which earns none.

/** Larger than the planning budget: the score needs the file lists, not a summary to embed. */
export const MERGE_RISK_ROUTE_IMPACT_BYTES = 512 * 1024;
/** Classification given to a changed file the stored analysis never saw. */
export const NOT_ANALYZED_CLASSIFICATION = "not_analyzed";

const path = z.string().min(1).max(4096);
// Only the fields the score reads, each strictly typed; the gate's other fields are not needed here.
const storedRouteImpactSchema = z.object({
  uncoveredChanges: z.array(z.object({ file: path, classification: z.string().min(1).max(120) })).max(10_000),
  changedFiles: z.array(path).max(10_000)
});

export type MergeRiskRouteImpact =
  | { status: "used"; routeImpact: NonNullable<MergeRiskInput["routeImpact"]> }
  | { status: "missing" | "invalid" | "over_budget" };

/**
 * The stored analysis as the engine's `routeImpact`. A changed file the analysis did not list among
 * its changed files (it ran on other input) is added as uncovered, so a stale or partial analysis
 * can never credit a file it did not look at.
 */
export async function readMergeRiskRouteImpact(store: SuiteRegistryStore, target: { repositoryId: number; repository: string; pr: number; head: string },
  files: string[]): Promise<MergeRiskRouteImpact> {
  const stored = await readStoredRouteImpact(store, target, MERGE_RISK_ROUTE_IMPACT_BYTES);
  if (stored.status !== "stored") return { status: stored.status };
  let parsed: z.infer<typeof storedRouteImpactSchema>;
  try { parsed = storedRouteImpactSchema.parse(JSON.parse(stored.payload)); }
  catch (error) {
    const issues = error instanceof z.ZodError ? error.issues.slice(0, 5).map(issue => `${issue.path.join(".")}:${issue.code}`) : ["json"];
    console.warn("Stored route impact is invalid", { kind: "merge_risk_route_impact_invalid", prRun: stored.id, issues });
    return { status: "invalid" };
  }
  const analyzed = new Set(parsed.changedFiles);
  const notAnalyzed = files.filter(file => !analyzed.has(file)).map(file => ({ file, classification: NOT_ANALYZED_CLASSIFICATION }));
  return { status: "used", routeImpact: { uncoveredChanges: [...parsed.uncoveredChanges.map(({ file, classification }) => ({ file, classification })), ...notAnalyzed] } };
}
