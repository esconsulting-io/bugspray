// The merge risk score: one deterministic 0-100 number per pull request, published as the
// "Bugspray / merge risk" check.
//
//   risk = max(F, round(I x (1 - T)))
//
// I, impact (0-100), is how bad a mistake in this change would be: what it touches, how
// widely, how reversibly, and how much of it there is. T, test confidence (0-1), is the
// impact-weighted share of the changed surface that a passing test actually exercised. F,
// the floor, is the minimum some changes keep however well they are tested, because a
// one-way schema migration is not made reversible by a green suite.
//
// It fails closed in the same way as changed-file-taxonomy.ts: a file counts as exercised
// only when there is positive evidence that a passing test reached it, and an absent input
// (no route impact analysis, no coverage artifact, suites not passed) is never read as a pass.
//
// Every point is traced to a reason, and the reasons' points sum to the score exactly, so the
// check text can explain the number without anybody opening Bugspray. Positive reasons build
// impact; one negative reason subtracts what test confidence earned back; a floor reason adds
// back whatever the floor reinstates.
//
// This module is pure and imports only the taxonomy, so the Worker and the local server can
// both run it. It never calls a model: an LLM layer may later raise impact or the floor through
// `raises`, which by construction can only increase the score.
//
// All weights below are starting values chosen by judgment, not measurement. A backtest over
// past pull requests is expected to tune them; change the constants, not the formula.

import { DEFAULT_CHANGED_FILE_RULES, type ChangedFileRule } from "./changed-file-taxonomy.js";

/**
 * A sensitive area of a repository. `pattern` is a RegExp source matched against the
 * repo-relative path; `impact` and `floor` are 0-100. Kept structurally identical to the stored
 * per-repo override type in apps/shared/merge-risk-settings.ts.
 */
export type MergeRiskAreaRule = { id: string; pattern: string; impact: number; floor?: number; reason: string };

export type MergeRiskFile = {
  path: string;
  // GitHub's pull request file status: added, removed, modified, renamed, copied, changed, unchanged.
  status: string;
  additions: number;
  deletions: number;
  previousPath?: string;
};

export type MergeRiskSuiteState = "passed" | "failed" | "missing";

export type MergeRiskCoverage = { path: string; changedLines: number; coveredChangedLines: number };

/** An externally supplied raise, e.g. from a later LLM review. It can only ever increase I or F. */
export type MergeRiskRaise = { signal: string; evidence: string; impact?: number; floor?: number };

export type MergeRiskInput = {
  files: MergeRiskFile[];
  suites: { state: MergeRiskSuiteState };
  // Changed-line coverage from a CI coverage artifact, when the repository uploads one.
  coverage?: MergeRiskCoverage[] | null;
  // The route impact analysis's uncovered changes (RouteImpactAnalysis.uncoveredChanges is
  // assignable as-is). Null or absent means the analysis did not run, which proves nothing.
  routeImpact?: { uncoveredChanges: { file: string; classification: string }[] } | null;
  // Replaces DEFAULT_MERGE_RISK_AREA_RULES entirely when given; it does not merge with them.
  areaRules?: MergeRiskAreaRule[];
  raises?: MergeRiskRaise[];
};

export type MergeRiskReason = { signal: string; evidence: string; points: number; detail?: string };

export type MergeRiskResult = {
  score: number;
  impact: number;
  testConfidence: number;
  floor: number;
  // Sorted by points descending; their points sum to `score`.
  reasons: MergeRiskReason[];
};

// Shared prefix for areas whose names also show up in documentation, tests, examples and vendored
// archives: an `auth.md`, a `session.test.ts`, a Python `tests/unit/test_runtime_auth.py`, an
// `.env.sample` or a load-test fixture cannot change shipped behaviour, so it must not inherit the
// area's weight. A backtest over 300 merged agentflow PRs found these alone put `area:auth` on a
// quarter of them. Lockfiles, Dockerfiles and workflows need no such guard; their names are unambiguous.
const NOT_DOCS_OR_TESTS =
  "^(?!.*(\\.mdx?$|\\.(spec|test)\\.|[-.]self-check\\.|(^|/)(__tests__|__mocks__|docs|e2e|cypress|tests?|benchmarks?|fixtures?|vendor)/|" +
  "(^|/)(test_[^/]*|[^/]*_test|conftest)\\.py$|\\.(example|sample|template)$|\\.tgz$))";

/**
 * The floor every high-risk area keeps however well tested: above any auto-merge threshold a repository
 * should run with, so "high risk" always means a human reads it. Ordinary changes have no floor and land
 * wherever impact and test evidence put them.
 */
export const HIGH_RISK_FLOOR = 50;

/**
 * Sensitive areas, matched against every changed path (and a rename's previous path). Every
 * matching rule is considered and the highest impact wins, so the order never hides a match.
 * Starting weights: a backtest will tune them.
 */
export const DEFAULT_MERGE_RISK_AREA_RULES: MergeRiskAreaRule[] = [
  {
    id: "migration",
    // `migrations/`, `broker-migrations/`, `prisma/migrations/`, `db/migrate/`, and SQL anywhere.
    pattern: "(^|/)([a-z0-9_-]*migrations?|db/migrate)/|\\.sql$",
    impact: 70,
    // Above any sensible auto-merge threshold on purpose: a schema migration is one-way once it
    // has run against production data, and a passing suite against a fresh database says nothing
    // about the rows already there.
    floor: HIGH_RISK_FLOOR,
    reason: "Schema migrations are one-way once applied to production data.",
  },
  {
    id: "auth",
    pattern:
      NOT_DOCS_OR_TESTS +
      // `auth` and `authorization`, but not `author`/`authoring` (agents that author resources); `token` but not `tokenizer`; a
      // bare `session` is a chat or runtime session far more often than a sign-in one, so only its
      // cookie, token and store forms count.
      ".*((^|/)\\.env(\\.[^/]*)?$|(auth(?!or(?!i[sz]))|oauth|permission|sessions?[-_](cookie|token|store)|access|rbac|acl|login|password|credential|secret|token(?!iz))[^/]*$)",
    impact: 60,
    floor: HIGH_RISK_FLOOR,
    reason: "Authentication, authorization, tenant access and secrets decide who can see or do what.",
  },
  {
    id: "payments",
    // Not `checkout`: in these repositories it is a git checkout or a prompt-preparation checkout far more
    // often than a payment one, and a real payment checkout sits beside billing, payment or stripe code.
    pattern: NOT_DOCS_OR_TESTS + ".*(billing|payment|invoice|stripe|subscription|pricing|refund|payout)",
    impact: 60,
    floor: HIGH_RISK_FLOOR,
    reason: "Billing and payment code moves money; mistakes reach customers' accounts.",
  },
  {
    id: "ci-release",
    // Only workflows whose name says they ship. An ordinary CI workflow is non-blocking in the
    // taxonomy; one that deploys or publishes decides what reaches production.
    pattern: "^\\.github/workflows/[^/]*(deploy|release|publish|production)[^/]*\\.ya?ml$",
    impact: 55,
    floor: HIGH_RISK_FLOOR,
    reason: "Release and deploy workflows decide what reaches production.",
  },
  {
    id: "ci-workflow",
    // Any other workflow. Its name says nothing about what its jobs do: a job added to `ci.yml`
    // can deploy, request deployments or publish as easily as one in `release.yml`, and a PR that
    // only did that was reverted while scoring 0. Below ci-release, so a named release workflow
    // keeps its higher weight; both match it and the higher impact wins.
    pattern: "^\\.github/workflows/[^/]+\\.ya?ml$",
    impact: 25,
    reason: "CI workflows run with repository credentials and can deploy or publish whatever their name says.",
  },
  {
    id: "infrastructure",
    pattern:
      "(^|/)(infra|infrastructure|terraform|deploy|deployment|charts?|helm|k8s)/|\\.tf$|" +
      "(^|/)(Dockerfile[^/]*|docker-compose[^/]*\\.ya?ml|compose\\.ya?ml|wrangler\\.(jsonc?|toml)|fly\\.toml|vercel\\.json|netlify\\.toml|Procfile)$",
    impact: 50,
    floor: HIGH_RISK_FLOOR,
    reason: "Infrastructure and deploy configuration change what every route runs on.",
  },
  {
    id: "dependencies",
    pattern: "(^|/)(package\\.json|pnpm-lock\\.yaml|pnpm-workspace\\.yaml|package-lock\\.json|npm-shrinkwrap\\.json|yarn\\.lock|bun\\.lockb?|\\.npmrc|\\.nvmrc)$",
    impact: 40,
    // High risk too: the backtest found dependency changes in 72% of bugspray's PRs that needed a quick fix
    // against 30% of the rest, the strongest single signal there.
    floor: HIGH_RISK_FLOOR,
    reason: "Dependency manifests and lockfiles change code that nobody in the diff wrote.",
  },
];

// Impact of a changed file no area rule matched, by its taxonomy classification. Non-blocking
// classifications (test, docs, ci) are 0 because the taxonomy already established they cannot
// alter shipped behaviour; it is not restated here.
const CLASSIFICATION_IMPACT: Record<string, number> = {
  // No taxonomy rule matched: application source, which the route graph may reach.
  source: 20,
  backend: 25,
  infrastructure: 35,
  "build-config": 30,
  assets: 10,
};
// A blocking classification this table does not list, e.g. a taxonomy rule added later. Fails
// closed at the backend weight rather than at zero.
const UNLISTED_BLOCKING_IMPACT = 25;
// Classifications a passing registered suite can reach through the route graph. Everything else
// (backend, infrastructure, build-config, assets) is unexercised unless coverage says otherwise.
const SUITE_EXERCISABLE_CLASSIFICATIONS = new Set(["source"]);
// Exercise credit for a source file a passing route sweep reached, when no coverage says more. Reaching
// a route is not running the changed lines: a backtest over 300 merged PRs each on snc-spa, bugspray
// and agentflow found full credit (1) cut the strict-label AUC for PRs that later needed a fix from
// 0.70 to 0.54, 0.80 to 0.72 and 0.74 to 0.63, because most of those PRs were plain source changes
// the sweep "reached". Changed-line coverage keeps full strength; each file takes the higher of the two.
const ROUTE_REACH_CREDIT = 0.5;

// A second sensitive area compounds the first, but a PR touching auth and payments is not twice
// as bad as one touching either: each further area adds this share of its own impact.
const SECONDARY_AREA_SHARE = 0.25;
// Diff size: the first SIZE_FREE_LINES impactful changed lines are free; every doubling past
// that adds SIZE_POINTS_PER_DOUBLING, up to SIZE_POINTS_MAX (800+ lines reaches the cap).
const SIZE_FREE_LINES = 50;
const SIZE_POINTS_PER_DOUBLING = 5;
const SIZE_POINTS_MAX = 20;
// Breadth: each distinct top-level surface beyond the first adds BREADTH_POINTS_PER_SURFACE.
const BREADTH_POINTS_PER_SURFACE = 3;
const BREADTH_POINTS_MAX = 15;
// Reversibility: deleting or renaming impactful files breaks callers that a revert of this PR
// alone may not restore (caches, external links, stored references).
const REMOVAL_POINTS_PER_FILE = 2;
const REMOVAL_POINTS_MAX = 10;

type CompiledAreaRule = MergeRiskAreaRule & { regex: RegExp };

type FileAssessment = {
  file: MergeRiskFile;
  classification: string;
  area: CompiledAreaRule | null;
  floorRule: CompiledAreaRule | null;
  weight: number;
  exercised: number;
};

function assertScore(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 100) {
    throw new Error(`merge risk: ${label} must be a number from 0 through 100`);
  }
  return value;
}

function assertCount(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new Error(`merge risk: ${label} must be a non-negative integer`);
  }
  return value;
}

function compileAreaRules(rules: MergeRiskAreaRule[]): CompiledAreaRule[] {
  return rules.map((rule) => {
    assertScore(rule.impact, `area rule ${rule.id} impact`);
    if (rule.floor !== undefined) assertScore(rule.floor, `area rule ${rule.id} floor`);
    let regex: RegExp;
    try {
      regex = new RegExp(rule.pattern);
    } catch (error) {
      throw new Error(`merge risk: area rule ${rule.id} has an invalid pattern: ${(error as Error).message}`);
    }
    return { ...rule, regex };
  });
}

function taxonomyClassification(path: string, rules: ChangedFileRule[]): { id: string; nonBlocking: boolean } {
  const rule = rules.find(({ pattern }) => pattern.test(path));
  return rule ? { id: rule.id, nonBlocking: rule.nonBlocking } : { id: "source", nonBlocking: false };
}

function highest(rules: CompiledAreaRule[], key: "impact" | "floor"): CompiledAreaRule | null {
  let best: CompiledAreaRule | null = null;
  for (const rule of rules) {
    if ((rule[key] ?? 0) > ((best?.[key]) ?? 0)) best = rule;
  }
  return best;
}

function surfaceOf(path: string): string {
  const segments = path.split("/");
  if (segments.length === 1) return "(root)";
  // `apps/server/...` and `packages/ui/...` are separate surfaces; `migrations/0001.sql` is one.
  return segments.length > 2 ? segments.slice(0, 2).join("/") : segments[0];
}

function assessFiles(input: MergeRiskInput, areaRules: CompiledAreaRule[]): FileAssessment[] {
  const coverage = new Map<string, MergeRiskCoverage>();
  for (const entry of input.coverage ?? []) {
    assertCount(entry.changedLines, `coverage for ${entry.path} changedLines`);
    assertCount(entry.coveredChangedLines, `coverage for ${entry.path} coveredChangedLines`);
    coverage.set(entry.path, entry);
  }
  const uncovered = input.routeImpact ? new Set(input.routeImpact.uncoveredChanges.map(({ file }) => file)) : null;
  const suitesPassed = input.suites.state === "passed";

  return input.files.map((file) => {
    assertCount(file.additions, `${file.path} additions`);
    assertCount(file.deletions, `${file.path} deletions`);
    const taxonomy = taxonomyClassification(file.path, DEFAULT_CHANGED_FILE_RULES);
    const paths = file.previousPath ? [file.path, file.previousPath] : [file.path];
    const matches = areaRules.filter(({ regex }) => paths.some((path) => regex.test(path)));
    const area = highest(matches, "impact");
    const floorRule = highest(matches, "floor");
    const classificationImpact = taxonomy.nonBlocking ? 0 : (CLASSIFICATION_IMPACT[taxonomy.id] ?? UNLISTED_BLOCKING_IMPACT);
    const weight = Math.max(classificationImpact, area?.impact ?? 0);

    // Exercise evidence, 0-1. Nothing counts unless the registered suites passed.
    let exercised = 0;
    if (suitesPassed) {
      // A passing route sweep reached it: route-reachable source the analysis did not list as uncovered.
      if (uncovered && SUITE_EXERCISABLE_CLASSIFICATIONS.has(taxonomy.id) && !uncovered.has(file.path)) exercised = ROUTE_REACH_CREDIT;
      // Changed-line coverage from CI raises confidence for any file, including backend code.
      const lines = coverage.get(file.path);
      if (lines && lines.changedLines > 0) {
        exercised = Math.max(exercised, Math.min(1, lines.coveredChangedLines / lines.changedLines));
      }
    }
    return { file, classification: taxonomy.id, area, floorRule, weight, exercised };
  });
}

/**
 * Of `paths`, the route-reachable source files (the only ones route impact can credit) and how
 * many of them the analysis did not list as uncovered. For the check text; scoring is computeMergeRisk's.
 */
export function routeImpactReach(paths: string[], routeImpact: { uncoveredChanges: { file: string }[] }): { reached: number; sourceFiles: number } {
  const uncovered = new Set(routeImpact.uncoveredChanges.map(({ file }) => file));
  const source = paths.filter((path) => SUITE_EXERCISABLE_CLASSIFICATIONS.has(taxonomyClassification(path, DEFAULT_CHANGED_FILE_RULES).id));
  return { reached: source.filter((path) => !uncovered.has(path)).length, sourceFiles: source.length };
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

export function computeMergeRisk(input: MergeRiskInput): MergeRiskResult {
  const areaRules = compileAreaRules(input.areaRules ?? DEFAULT_MERGE_RISK_AREA_RULES);
  const raises = input.raises ?? [];
  for (const raise of raises) {
    if (raise.impact !== undefined) assertScore(raise.impact, `raise ${raise.signal} impact`);
    if (raise.floor !== undefined) assertScore(raise.floor, `raise ${raise.signal} floor`);
  }
  const assessed = assessFiles(input, areaRules);
  const impactful = assessed.filter(({ weight }) => weight > 0);
  const reasons: MergeRiskReason[] = [];

  // --- Impact ---
  // Primary: the single most impactful file. Ties break on path so the reason is deterministic.
  const primary = [...impactful].sort((a, b) => b.weight - a.weight || a.file.path.localeCompare(b.file.path))[0];
  if (primary) {
    reasons.push(
      primary.area && primary.area.impact >= primary.weight
        ? { signal: `area:${primary.area.id}`, evidence: primary.file.path, points: primary.weight, detail: primary.area.reason }
        : { signal: `change:${primary.classification}`, evidence: primary.file.path, points: primary.weight }
    );
  }
  // Secondary: every other distinct sensitive area, represented by its first file.
  const seenAreas = new Set(primary?.area && primary.area.impact >= primary.weight ? [primary.area.id] : []);
  for (const entry of [...impactful].sort((a, b) => (b.area?.impact ?? 0) - (a.area?.impact ?? 0) || a.file.path.localeCompare(b.file.path))) {
    if (!entry.area || seenAreas.has(entry.area.id)) continue;
    seenAreas.add(entry.area.id);
    const points = Math.round(entry.area.impact * SECONDARY_AREA_SHARE);
    if (points > 0) reasons.push({ signal: `area:${entry.area.id}`, evidence: entry.file.path, points, detail: entry.area.reason });
  }
  // Size.
  const lines = impactful.reduce((sum, { file }) => sum + file.additions + file.deletions, 0);
  if (lines > SIZE_FREE_LINES) {
    const points = Math.min(SIZE_POINTS_MAX, Math.round(SIZE_POINTS_PER_DOUBLING * Math.log2(lines / SIZE_FREE_LINES)));
    if (points > 0) reasons.push({ signal: "size", evidence: `${lines} changed lines in ${impactful.length} files`, points });
  }
  // Breadth.
  const surfaces = [...new Set(impactful.map(({ file }) => surfaceOf(file.path)))].sort();
  if (surfaces.length > 1) {
    const points = Math.min(BREADTH_POINTS_MAX, BREADTH_POINTS_PER_SURFACE * (surfaces.length - 1));
    reasons.push({ signal: "breadth", evidence: `${surfaces.length} surfaces: ${surfaces.slice(0, 5).join(", ")}${surfaces.length > 5 ? ", ..." : ""}`, points });
  }
  // Reversibility.
  const removed = impactful.filter(({ file }) => file.status === "removed" || file.status === "renamed");
  if (removed.length > 0) {
    const points = Math.min(REMOVAL_POINTS_MAX, REMOVAL_POINTS_PER_FILE * removed.length);
    reasons.push({ signal: "removal", evidence: `${removed.length} files removed or renamed, e.g. ${removed[0].file.previousPath ?? removed[0].file.path}`, points });
  }
  let impact = reasons.reduce((sum, { points }) => sum + points, 0);
  if (impact > 100) {
    reasons.push({ signal: "impact:capped", evidence: "impact is capped at 100", points: 100 - impact });
    impact = 100;
  }
  // Raises can only increase impact: the largest one sets a minimum.
  const impactRaise = raises.reduce<MergeRiskRaise | null>((best, raise) => ((raise.impact ?? 0) > (best?.impact ?? 0) ? raise : best), null);
  if (impactRaise && (impactRaise.impact ?? 0) > impact) {
    reasons.push({ signal: `raise:${impactRaise.signal}`, evidence: impactRaise.evidence, points: (impactRaise.impact ?? 0) - impact });
    impact = impactRaise.impact ?? 0;
  }

  // --- Test confidence ---
  // Impact-weighted share of the changed surface a passing test exercised. With nothing weighted
  // there is nothing exercised, so it is 0 -- fail closed, never a vacuous 1.
  const totalWeight = impactful.reduce((sum, { weight }) => sum + weight, 0);
  const testConfidence = totalWeight === 0 ? 0 : round2(impactful.reduce((sum, { weight, exercised }) => sum + weight * exercised, 0) / totalWeight);
  const tested = Math.round(impact * (1 - testConfidence));
  if (input.suites.state !== "passed") {
    reasons.push({ signal: `tests:suites_${input.suites.state}`, evidence: `registered suites ${input.suites.state}; no test confidence`, points: 0 });
  } else if (tested < impact) {
    const exercisedFiles = impactful.filter(({ exercised }) => exercised > 0).length;
    reasons.push({
      signal: "tests:confidence",
      evidence: `${Math.round(testConfidence * 100)}% of impact-weighted change exercised (${exercisedFiles} of ${impactful.length} files)`,
      points: tested - impact,
    });
  }
  if (input.suites.state === "passed" && !input.routeImpact && impactful.length > 0) {
    reasons.push({ signal: "tests:route_impact_missing", evidence: "no route impact analysis; suites credited only through coverage", points: 0 });
  }

  // --- Floor ---
  const areaFloor = assessed.reduce<FileAssessment | null>((best, entry) => ((entry.floorRule?.floor ?? 0) > (best?.floorRule?.floor ?? 0) ? entry : best), null);
  const floorRaise = raises.reduce<MergeRiskRaise | null>((best, raise) => ((raise.floor ?? 0) > (best?.floor ?? 0) ? raise : best), null);
  const fromArea = areaFloor?.floorRule?.floor ?? 0;
  const fromRaise = floorRaise?.floor ?? 0;
  const floor = Math.max(fromArea, fromRaise);
  if (floor > tested) {
    reasons.push(
      fromRaise > fromArea && floorRaise
        ? { signal: `floor:raise:${floorRaise.signal}`, evidence: floorRaise.evidence, points: floor - tested }
        : {
            signal: `floor:${areaFloor!.floorRule!.id}`,
            evidence: areaFloor!.file.path,
            points: floor - tested,
            detail: areaFloor!.floorRule!.reason,
          }
    );
  }

  const score = Math.max(floor, tested);
  reasons.sort((a, b) => b.points - a.points || a.signal.localeCompare(b.signal) || a.evidence.localeCompare(b.evidence));
  return { score, impact, testConfidence, floor, reasons };
}

export type MergeRiskGate = "planned_ticket" | "suites" | "threshold" | "ai_review";

export type MergeRiskEligibility = { eligible: boolean; failedGate: MergeRiskGate | null };

/**
 * Whether a pull request may auto-merge. Gates run in order: a valid planned ticket, then passed
 * registered suites, then the score at or under the threshold, then (only when the repository links the
 * AI review to merge risk) a completed AI review. A human override bypasses only the threshold gate; it
 * never stands in for a ticket, a passing suite or an awaited review.
 */
export function mergeRiskEligibility({
  score,
  threshold,
  suites,
  ticket,
  override,
  aiReviewAwaited = false,
}: {
  score: number;
  threshold: number;
  suites: { state: MergeRiskSuiteState };
  ticket: { status: "valid" | string };
  override: boolean;
  /** A linked AI review has not completed for this head (ai-review.ts aiReviewAwaited). */
  aiReviewAwaited?: boolean;
}): MergeRiskEligibility {
  if (ticket.status !== "valid") return { eligible: false, failedGate: "planned_ticket" };
  if (suites.state !== "passed") return { eligible: false, failedGate: "suites" };
  if (score > threshold && !override) return { eligible: false, failedGate: "threshold" };
  if (aiReviewAwaited) return { eligible: false, failedGate: "ai_review" };
  return { eligible: true, failedGate: null };
}

export type MergeRiskCheckOutput = { title: string; summary: string; text: string };

// GitHub's check run limits. The title is cut far shorter by GitHub's UI, but 255 is the API's.
const CHECK_TITLE_MAX = 255;
const CHECK_OUTPUT_MAX = 65_535;
// Enough rows to explain any score; the rest are summarised in one line. 500 rows of paths would
// be unreadable long before they hit GitHub's limit.
const DEFAULT_MAX_RENDERED_REASONS = 40;
const EVIDENCE_MAX = 160;

const GATE_LABEL: Record<MergeRiskGate, string> = {
  planned_ticket: "no valid planned ticket",
  suites: "registered suites did not pass",
  threshold: "score above threshold",
  ai_review: "waiting for AI review",
};

// Check output is public on the PR and rendered as markdown: neutralise table, code and HTML syntax.
// Shared with the AI review check (ai-review.ts), whose model text is just as untrusted.
export function cell(value: string, max = EVIDENCE_MAX): string {
  const flat = value.replace(/[\r\n\t]+/g, " ").replace(/`/g, "'").replace(/\|/g, "\\|").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function signed(points: number): string {
  return points > 0 ? `+${points}` : String(points);
}

/**
 * The band a reader sees beside the number. high: at or above HIGH_RISK_FLOOR, which every high-risk area
 * reaches, so a human always reads it. low: at or under the repository's auto-merge threshold. medium: between,
 * an ordinary change with too little test evidence or too much breadth to merge on its own. Without a
 * threshold, everything under the high band is low.
 */
export function mergeRiskBand(score: number, threshold?: number): "low" | "medium" | "high" {
  if (score >= HIGH_RISK_FLOOR) return "high";
  return threshold === undefined || score <= threshold ? "low" : "medium";
}

function failedGateLabel(failedGate: MergeRiskGate | null, opts: { threshold?: number; ticketStatus?: string }): string {
  if (failedGate === "threshold" && opts.threshold !== undefined) return `score above threshold ${opts.threshold}`;
  if (failedGate === "planned_ticket") {
    if (opts.ticketStatus === "linear_not_connected") return "Linear not connected";
    if (opts.ticketStatus === "linear_unavailable") return "Linear unavailable";
  }
  return GATE_LABEL[failedGate ?? "threshold"];
}

export function renderMergeRiskCheck(
  result: MergeRiskResult,
  eligibility: MergeRiskEligibility,
  opts: { threshold?: number; override?: boolean; maxReasons?: number; ticketStatus?: string } = {}
): MergeRiskCheckOutput {
  const threshold = opts.threshold;
  // Waiting for the AI review is not a human decision: the head merges once the review completes clean.
  const verdict = eligibility.eligible
    ? `eligible for auto-merge${opts.override && threshold !== undefined && result.score > threshold ? " (human override)" : ""}`
    : eligibility.failedGate === "ai_review" ? GATE_LABEL.ai_review
    : `needs human review: ${failedGateLabel(eligibility.failedGate, opts)}`;
  const title = `Merge risk ${result.score}/100 (${mergeRiskBand(result.score, threshold)}) · ${verdict}`.slice(0, CHECK_TITLE_MAX);

  // The AI review's adjustment (ai-review.ts aiReviewAdjustment) is the one reason applied after the formula.
  const ai = result.reasons.find(reason => reason.signal === "ai:adjustment")?.points ?? 0;
  const formula = `max(floor ${result.floor}, round(impact ${result.impact} × (1 − test confidence ${Math.round(result.testConfidence * 100)}%)))`;
  const summary = [
    `**Merge risk ${result.score}/100** = ${ai ? `${formula} ${ai > 0 ? "+" : "−"} AI review ${Math.abs(ai)}` : formula}`,
    threshold !== undefined ? `Auto-merge threshold: ${threshold}.` : null,
    eligibility.eligible ? "Eligible for auto-merge."
      : eligibility.failedGate === "ai_review" ? "Waiting for AI review: auto-merge waits for the AI review of this commit, which can still move the score."
      : `Needs human review: ${verdict.replace(/^needs human review: /, "")}.`,
  ]
    .filter(Boolean)
    .join("\n\n")
    .slice(0, CHECK_OUTPUT_MAX);

  const limit = Math.max(1, opts.maxReasons ?? DEFAULT_MAX_RENDERED_REASONS);
  const shown = result.reasons.slice(0, limit);
  const hidden = result.reasons.slice(limit);
  const rows = shown.map(({ signal, evidence, points, detail }) => `| ${signed(points)} | \`${cell(signal)}\` | ${cell(evidence)}${detail ? ` — ${cell(detail)}` : ""} |`);
  if (hidden.length > 0) {
    const rest = hidden.reduce((sum, { points }) => sum + points, 0);
    rows.push(`| ${signed(rest)} | … | ${hidden.length} more reasons not shown |`);
  }
  const text = (
    result.reasons.length === 0
      ? "No risk signals: nothing in this change carries impact."
      : ["| Points | Signal | Evidence |", "| ---: | --- | --- |", ...rows, "", `Points sum to the score (${result.score}).`].join("\n")
  ).slice(0, CHECK_OUTPUT_MAX);

  return { title, summary, text };
}
