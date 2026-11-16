// Backtest of the merge risk score over a repository's past merged pull requests.
//
//   pnpm merge-risk:backtest --repo owner/name [--repo ...] [--limit 300] --out <dir>
//
// Read-only. It lists the last N pull requests merged into the default branch, fetches each one's
// changed files, scores it with the live engine (computeMergeRisk, default area rules), labels what
// happened to it afterwards from git and GitHub history, and writes per-repository JSON results plus
// a markdown summary. The output names private pull request titles and paths: write it outside the
// repository and never commit it.
//
// Every pull request is scored twice:
//   live            suites passed, no coverage, no route impact analysis -- today's conditions, so
//                   test confidence T is 0 and the score is max(floor, impact).
//   counterfactual  suites passed and a route impact analysis that left nothing uncovered, so every
//                   route-reachable `source` file counts as exercised at --route-credit (default 1,
//                   the engine today). That is the best T the route sweep can earn; backend, config
//                   and dependency files still need coverage. A credit below 1 is emulated without
//                   touching the engine: each route-reachable file gets changed-line coverage equal to
//                   the credit (and no route impact), which the engine reads as exercised = credit.
// The `floor` field is the score with T = 1 everywhere (full changed-line coverage).
//
// Outcome labels, each cheap and explainable:
//   reverted         a later merged pull request, or a commit on the default branch, whose title or
//                    subject starts with "Revert" and names this pull request's number (#N), its exact
//                    title, or its merge commit SHA (the "This reverts commit <sha>" form git writes).
//   followed_by_fix  within 7 days after this merge, another merged pull request whose title or branch
//                    reads as a fix (a word starting fix/hotfix/bug/regression) and that touches at
//                    least one of the same files. Lockfiles are ignored for the overlap: every
//                    dependency bump touches them, so they say nothing about this change. Noisy.
//   clean            everything else.
//
// followed_by_fix saturates on high-throughput repositories (most PRs touch a file some later "fix"
// PR also touches), and it rewards size: a PR touching more files overlaps more later PRs. So every
// PR also gets a second, stricter flag, reported alongside the labels above and used to recommend
// a threshold:
//   strictBad        reverted, or followed within 3 days by a PR whose *title* (not branch) reads as
//                    a fix and that shares a file which (a) can change shipped behaviour -- not test,
//                    docs, CI or lockfile by the changed-file taxonomy, and not a self-check -- and
//                    (b) is not a hub: at most 5 of the sampled PRs touch it.
//
// Pass --route-credit <0..1> to give route reach partial credit in the counterfactual.
// Pass --from-raw to re-score a previously fetched `<repo>.raw.json` without any network calls.

import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { DEFAULT_CHANGED_FILE_RULES } from "../apps/server/src/changed-file-taxonomy.js";
import { computeMergeRisk, type MergeRiskFile, type MergeRiskResult } from "../apps/server/src/merge-risk.js";
import { runCommandLine } from "./command-line.js";

export type BacktestPr = {
  number: number;
  title: string;
  headRef: string;
  mergedAt: string;
  mergeCommitSha: string | null;
  files: MergeRiskFile[];
  // GitHub's pull request files API stops at 3000 files; we stop earlier (see MAX_FILE_PAGES).
  filesTruncated: boolean;
};

export type BacktestCommit = { sha: string; subject: string; body: string; committedAt: string };

export type BacktestRaw = {
  repo: string;
  defaultBranch: string;
  fetchedAt: string;
  prs: BacktestPr[];
  commits: BacktestCommit[];
};

export type OutcomeLabel = "reverted" | "followed_by_fix" | "clean";

export type Outcome = { label: OutcomeLabel; evidence: string[]; strictBad: boolean; strictEvidence: string[] };

export type ScoredRow = {
  number: number;
  title: string;
  mergedAt: string;
  files: number;
  filesTruncated: boolean;
  changedLines: number;
  label: OutcomeLabel;
  labelEvidence: string[];
  strictBad: boolean;
  strictEvidence: string[];
  // Merged less than FIX_WINDOW_DAYS before the fetch: a fix or revert may still be coming.
  labelWindowOpen: boolean;
  score: number;
  impact: number;
  testConfidence: number;
  floor: number;
  topReasons: { signal: string; evidence: string; points: number }[];
  // Every signal that contributed points to the live score.
  signals: string[];
  counterfactual: { score: number; testConfidence: number };
};

export const FIX_WINDOW_DAYS = 7;
export const THRESHOLDS = [5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55, 60];
const DAY_MS = 24 * 60 * 60 * 1000;
const FIX_WORD = /(^|[^a-z])(fix|hotfix|bug|regression)/i;
export const STRICT_FIX_WINDOW_DAYS = 3;
export const STRICT_HUB_MAX_PRS = 5;
const SELF_CHECK = /[-.]self-check\./;
const LOCKFILE = /(^|\/)(pnpm-lock\.yaml|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|bun\.lockb?|Cargo\.lock|poetry\.lock|go\.sum)$/;

// --- Labelling (pure) ---

function trailingPrNumber(subject: string): number | null {
  const match = /\(#(\d+)\)\s*$/.exec(subject);
  return match ? Number(match[1]) : null;
}

function normalizedTitle(title: string): string {
  return title.replace(/\s*\(#\d+\)\s*$/, "").trim().toLowerCase();
}

/** The quoted subject a revert names: `Revert "Add x (#12)" (#15)` -> `add x`. */
function revertedTitle(subject: string): string {
  const inner = subject.replace(/^revert\s*:?\s*/i, "").replace(/\s*\(#\d+\)\s*$/, "").trim();
  const unquoted = /^"(.*)"$/s.exec(inner)?.[1] ?? inner;
  return normalizedTitle(unquoted);
}

type RevertSource = { kind: "pr" | "commit"; id: string; selfNumber: number | null; subject: string; body: string; at: number };

function revertSources(prs: BacktestPr[], commits: BacktestCommit[]): RevertSource[] {
  const sources: RevertSource[] = [];
  for (const pr of prs) {
    if (/^revert\b/i.test(pr.title.trim())) {
      sources.push({ kind: "pr", id: `#${pr.number}`, selfNumber: pr.number, subject: pr.title.trim(), body: "", at: Date.parse(pr.mergedAt) });
    }
  }
  for (const commit of commits) {
    if (/^revert\b/i.test(commit.subject.trim())) {
      sources.push({
        kind: "commit",
        id: commit.sha.slice(0, 7),
        selfNumber: trailingPrNumber(commit.subject),
        subject: commit.subject.trim(),
        body: commit.body,
        at: Date.parse(commit.committedAt),
      });
    }
  }
  return sources;
}

function namesPr(source: RevertSource, pr: BacktestPr): string | null {
  if (source.selfNumber === pr.number) return null;
  if (!(Date.parse(pr.mergedAt) < source.at)) return null;
  const subjectWithoutSelf = source.selfNumber === null ? source.subject : source.subject.replace(/\s*\(#\d+\)\s*$/, "");
  if (new RegExp(`#${pr.number}(?!\\d)`).test(subjectWithoutSelf)) return `names #${pr.number}`;
  if (revertedTitle(source.subject) === normalizedTitle(pr.title)) return "names its title";
  if (pr.mergeCommitSha && source.body.includes(`This reverts commit ${pr.mergeCommitSha}`)) return "names its merge commit";
  return null;
}

function pathsOf(pr: BacktestPr): string[] {
  return pr.files.flatMap((f) => (f.previousPath ? [f.path, f.previousPath] : [f.path]));
}

/** Whether a changed path can alter shipped behaviour: not test, docs, CI, lockfile or self-check. */
function shipsBehaviour(path: string): boolean {
  if (LOCKFILE.test(path) || SELF_CHECK.test(path)) return false;
  const rule = DEFAULT_CHANGED_FILE_RULES.find(({ pattern }) => pattern.test(path));
  return !rule?.nonBlocking;
}

/** Labels every pull request. Pure: the same history always yields the same labels. */
export function labelOutcomes(prs: BacktestPr[], commits: BacktestCommit[]): Map<number, Outcome> {
  const reverts = revertSources(prs, commits);
  const byMerge = [...prs].sort((a, b) => Date.parse(a.mergedAt) - Date.parse(b.mergedAt));
  const outcomes = new Map<number, Outcome>();
  // How many sampled PRs touch each path: a file most PRs touch is a hub, not evidence of a fix.
  const touches = new Map<string, number>();
  for (const pr of prs) for (const p of new Set(pathsOf(pr))) touches.set(p, (touches.get(p) ?? 0) + 1);
  for (const pr of byMerge) {
    const reverted = reverts.flatMap((source) => {
      const why = namesPr(source, pr);
      return why ? [`reverted by ${source.kind} ${source.id} (${why}): ${source.subject}`] : [];
    });
    const merged = Date.parse(pr.mergedAt);
    const files = new Set(pathsOf(pr).filter((p) => !LOCKFILE.test(p)));
    const fixes: string[] = [];
    const strictFixes: string[] = [];
    for (const later of byMerge) {
      const at = Date.parse(later.mergedAt);
      if (later.number === pr.number || at <= merged || at - merged > FIX_WINDOW_DAYS * DAY_MS) continue;
      if (!FIX_WORD.test(later.title) && !FIX_WORD.test(later.headRef)) continue;
      const shared = pathsOf(later).filter((p) => files.has(p));
      if (shared.length === 0) continue;
      const days = ((at - merged) / DAY_MS).toFixed(1);
      fixes.push(`fix #${later.number} ${days}d later touches ${shared[0]}${shared.length > 1 ? ` (+${shared.length - 1})` : ""}: ${later.title}`);
      const strictShared = shared.filter((p) => shipsBehaviour(p) && (touches.get(p) ?? 0) <= STRICT_HUB_MAX_PRS);
      if (at - merged <= STRICT_FIX_WINDOW_DAYS * DAY_MS && FIX_WORD.test(later.title) && strictShared.length > 0) {
        strictFixes.push(`fix #${later.number} ${days}d later touches ${strictShared[0]} (touched by ${touches.get(strictShared[0])} sampled PRs): ${later.title}`);
      }
    }
    if (reverted.length > 0) {
      const evidence = [...new Set(reverted)];
      outcomes.set(pr.number, { label: "reverted", evidence, strictBad: true, strictEvidence: evidence });
    } else {
      outcomes.set(pr.number, { label: fixes.length > 0 ? "followed_by_fix" : "clean", evidence: fixes, strictBad: strictFixes.length > 0, strictEvidence: strictFixes });
    }
  }
  return outcomes;
}

// --- Scoring ---

// Coverage granularity for emulating partial route credit: covered / total = credit to 0.001.
const CREDIT_LINES = 1000;

/** Route-reachable files: those the engine's route sweep can exercise (taxonomy `source`). */
function routeReachable(path: string): boolean {
  return !DEFAULT_CHANGED_FILE_RULES.some(({ pattern }) => pattern.test(path));
}

export function scorePr(pr: BacktestPr, routeCredit = 1): { live: MergeRiskResult; counterfactual: MergeRiskResult } {
  const live = computeMergeRisk({ files: pr.files, suites: { state: "passed" } });
  const counterfactual =
    routeCredit === 1
      ? computeMergeRisk({ files: pr.files, suites: { state: "passed" }, routeImpact: { uncoveredChanges: [] } })
      : computeMergeRisk({
          files: pr.files,
          suites: { state: "passed" },
          coverage: pr.files
            .filter((f) => routeReachable(f.path))
            .map((f) => ({ path: f.path, changedLines: CREDIT_LINES, coveredChangedLines: Math.round(CREDIT_LINES * routeCredit) })),
        });
  return { live, counterfactual };
}

export function scoreRows(raw: BacktestRaw, routeCredit = 1): ScoredRow[] {
  const outcomes = labelOutcomes(raw.prs, raw.commits);
  const fetched = Date.parse(raw.fetchedAt);
  return raw.prs.map((pr) => {
    const { live, counterfactual } = scorePr(pr, routeCredit);
    const outcome: Outcome = outcomes.get(pr.number) ?? { label: "clean", evidence: [], strictBad: false, strictEvidence: [] };
    return {
      number: pr.number,
      title: pr.title,
      mergedAt: pr.mergedAt,
      files: pr.files.length,
      filesTruncated: pr.filesTruncated,
      changedLines: pr.files.reduce((sum, f) => sum + f.additions + f.deletions, 0),
      label: outcome.label,
      labelEvidence: outcome.evidence,
      strictBad: outcome.strictBad,
      strictEvidence: outcome.strictEvidence,
      labelWindowOpen: fetched - Date.parse(pr.mergedAt) < FIX_WINDOW_DAYS * DAY_MS,
      score: live.score,
      impact: live.impact,
      testConfidence: live.testConfidence,
      floor: live.floor,
      topReasons: live.reasons.filter((r) => r.points !== 0).slice(0, 3).map(({ signal, evidence, points }) => ({ signal, evidence, points })),
      signals: [...new Set(live.reasons.filter((r) => r.points !== 0).map((r) => r.signal))].sort(),
      counterfactual: { score: counterfactual.score, testConfidence: counterfactual.testConfidence },
    };
  });
}

// --- Summary (pure) ---

export type ThresholdRate = {
  threshold: number;
  // Share of all PRs at or under the threshold: what would auto-merge.
  passShare: number;
  // Of the PRs at or under the threshold, the share that went bad.
  badRateUnder: number;
  // Of all bad PRs, the share at or under the threshold (slipped through) and above it (caught).
  badSlipShare: number;
  badCaughtShare: number;
  // The same for reverts alone, the cleaner label.
  revertedUnder: number;
  revertedCaughtShare: number | null;
};

export type ScoreView = {
  histogram: { bucket: string; total: number; bad: number }[];
  rates: ThresholdRate[];
  // Probability a random bad PR outscores a random clean one (ties count half). 0.5 = no signal.
  auc: number | null;
  meanScore: { bad: number | null; clean: number | null };
};

/** One score (live or counterfactual) judged against both definitions of a bad outcome. */
export type ScoreViews = { label: ScoreView; strict: ScoreView };

export type SignalRow = {
  signal: string;
  // Against the strict flag, which does not reward size the way followed_by_fix does.
  bad: number;
  clean: number;
  badShare: number;
  cleanShare: number;
  lift: number | null;
  // Share of PRs labelled reverted or followed_by_fix that carry the signal.
  labelBadShare: number;
};

export type BacktestSummary = {
  repo: string;
  total: number;
  counts: Record<OutcomeLabel, number>;
  strictBad: number;
  windowOpen: number;
  truncated: number;
  live: ScoreViews;
  counterfactual: ScoreViews;
  signals: SignalRow[];
  recommendation: { threshold: number | null; reasoning: string[] };
  // The same rule applied to the counterfactual score.
  counterfactualRecommendation: { threshold: number | null; reasoning: string[] };
  routeCredit: number;
  ruleSuggestions: string[];
};

type BadOf = (row: ScoredRow) => boolean;
const labelBad: BadOf = (row) => row.label !== "clean";
const strictBad: BadOf = (row) => row.strictBad;
const share = (part: number, whole: number) => (whole === 0 ? 0 : part / whole);
const mean = (values: number[]) => (values.length === 0 ? null : values.reduce((a, b) => a + b, 0) / values.length);

function auc(bad: number[], clean: number[]): number | null {
  if (bad.length === 0 || clean.length === 0) return null;
  let wins = 0;
  for (const b of bad) for (const c of clean) wins += b > c ? 1 : b === c ? 0.5 : 0;
  return wins / (bad.length * clean.length);
}

function scoreView(rows: ScoredRow[], scoreOf: (row: ScoredRow) => number, isBad: BadOf): ScoreView {
  const histogram = Array.from({ length: 10 }, (_, i) => {
    const lo = i * 10;
    const hi = i === 9 ? 100 : lo + 9;
    const inBucket = rows.filter((r) => scoreOf(r) >= lo && scoreOf(r) <= hi);
    return { bucket: `${lo}-${hi}`, total: inBucket.length, bad: inBucket.filter(isBad).length };
  });
  const bad = rows.filter(isBad);
  const clean = rows.filter((r) => !isBad(r));
  const reverted = rows.filter((r) => r.label === "reverted");
  const rates = THRESHOLDS.map((threshold) => {
    const under = rows.filter((r) => scoreOf(r) <= threshold);
    const badUnder = under.filter(isBad).length;
    const revertedUnder = under.filter((r) => r.label === "reverted").length;
    return {
      threshold,
      passShare: share(under.length, rows.length),
      badRateUnder: share(badUnder, under.length),
      badSlipShare: share(badUnder, bad.length),
      badCaughtShare: bad.length === 0 ? 0 : 1 - share(badUnder, bad.length),
      revertedUnder,
      revertedCaughtShare: reverted.length === 0 ? null : 1 - share(revertedUnder, reverted.length),
    };
  });
  return { histogram, rates, auc: auc(bad.map(scoreOf), clean.map(scoreOf)), meanScore: { bad: mean(bad.map(scoreOf)), clean: mean(clean.map(scoreOf)) } };
}

function scoreViews(rows: ScoredRow[], scoreOf: (row: ScoredRow) => number): ScoreViews {
  return { label: scoreView(rows, scoreOf, labelBad), strict: scoreView(rows, scoreOf, strictBad) };
}

function signalTable(rows: ScoredRow[]): SignalRow[] {
  const bad = rows.filter(strictBad);
  const clean = rows.filter((r) => !strictBad(r));
  const labelled = rows.filter(labelBad);
  const names = [...new Set(rows.flatMap((r) => r.signals))];
  return names
    .map((signal) => {
      const has = (r: ScoredRow) => r.signals.includes(signal);
      const b = bad.filter(has).length;
      const c = clean.filter(has).length;
      const badShare = share(b, bad.length);
      const cleanShare = share(c, clean.length);
      return { signal, bad: b, clean: c, badShare, cleanShare, lift: cleanShare === 0 ? null : badShare / cleanShare, labelBadShare: share(labelled.filter(has).length, labelled.length) };
    })
    .sort((a, b) => b.bad - a.bad || a.signal.localeCompare(b.signal));
}

// Recommendation rule, applied to the live score against the strict flag. The threshold must keep
// the auto-merged set measurably cleaner than the repo as a whole, and must not let a revert through:
//   1. Candidates are thresholds below the migration floor (the engine sets it "above any sensible
//      auto-merge threshold on purpose"), that let no more reverted PRs through than the lowest
//      threshold already does -- a revert scoring under every threshold is a rule gap, not something
//      a threshold can fix, and is reported as such -- and whose strict bad rate among PRs at or under
//      it is at most RECOMMEND_BAD_RATE_RATIO of the repo's overall strict rate.
//   2. Of those, pick the one that lets the most PRs through (ties: the lower threshold).
//   3. If none qualifies, recommend the lowest threshold that adds no revert, and say the score does
//      not yet separate outcomes for this repo.
const RECOMMEND_BAD_RATE_RATIO = 0.5;
const MAX_RECOMMENDED_THRESHOLD = 45;
// Smallest bad-PR sample that says anything at all about a threshold.
const MIN_BAD_FOR_RECOMMENDATION = 5;

function pct(value: number | null): string {
  return value === null ? "n/a" : `${Math.round(value * 100)}%`;
}

function recommend(rows: ScoredRow[], views: ScoreViews, scoreOf: (row: ScoredRow) => number): BacktestSummary["recommendation"] {
  const view = views.strict;
  const bad = rows.filter(strictBad).length;
  const overall = share(bad, rows.length);
  const reasoning: string[] = [];
  if (rows.length === 0) return { threshold: null, reasoning: ["No merged pull requests to evaluate."] };
  if (bad < MIN_BAD_FOR_RECOMMENDATION) {
    reasoning.push(`Only ${bad} strict-bad PRs out of ${rows.length}: too few to tune against, so this leans on the pass share alone.`);
  }
  const labelAt = (t: number) => views.label.rates.find((r) => r.threshold === t)!;
  const unreachable = view.rates[0]?.revertedUnder ?? 0;
  if (unreachable > 0) {
    const low = rows.filter((r) => r.label === "reverted" && scoreOf(r) <= view.rates[0].threshold).map((r) => `#${r.number} (score ${scoreOf(r)})`);
    reasoning.push(`${low.join(", ")} was reverted yet scores at or under every candidate threshold: no threshold can catch it, so it is treated as a missing rule (see below), not a reason to stay in shadow.`);
  }
  const candidates = view.rates.filter((r) => r.threshold <= MAX_RECOMMENDED_THRESHOLD && r.revertedUnder <= unreachable && r.passShare > 0);
  const qualifying = candidates.filter((r) => bad === 0 || r.badRateUnder <= overall * RECOMMEND_BAD_RATE_RATIO);
  const best = [...qualifying].sort((a, b) => b.passShare - a.passShare || a.threshold - b.threshold)[0];
  if (best) {
    reasoning.push(
      `At ${best.threshold}, ${pct(best.passShare)} of PRs would auto-merge; ${pct(best.badRateUnder)} of those are strict-bad against ${pct(overall)} overall, ` +
        `${best.revertedUnder > 0 ? "it adds no revert beyond the unreachable one(s)" : "no reverted PR is at or under it"}, and ${pct(best.badCaughtShare)} of strict-bad PRs stay above it.`
    );
    reasoning.push(
      `Against the noisy followed_by_fix label the same threshold gives a ${pct(labelAt(best.threshold).badRateUnder)} bad rate under it (vs ${pct(share(rows.filter(labelBad).length, rows.length))} overall) and catches ${pct(labelAt(best.threshold).badCaughtShare)}.`
    );
    const next = view.rates.find((r) => r.threshold > best.threshold && r.passShare > best.passShare);
    if (next) {
      reasoning.push(
        next.threshold > MAX_RECOMMENDED_THRESHOLD
          ? `Higher thresholds (${next.threshold}+ passes ${pct(next.passShare)}) would sit at or above the migration floor and let whole sensitive areas through on impact alone.`
          : `The next step up (${next.threshold}) would pass ${pct(next.passShare)} but ${next.revertedUnder > unreachable ? `lets ${next.revertedUnder - unreachable} more reverted PR(s) through` : `raises the strict bad rate under it to ${pct(next.badRateUnder)}`}.`
      );
    }
    return { threshold: best.threshold, reasoning };
  }
  const fallback = candidates[0];
  reasoning.push(
    `No threshold up to ${MAX_RECOMMENDED_THRESHOLD} keeps the auto-merged set at or below ${Math.round(RECOMMEND_BAD_RATE_RATIO * 100)}% of the overall strict bad rate (${pct(overall)}) without letting a revert through: ` +
      `the live score does not separate outcomes well enough here (AUC ${view.auc === null ? "n/a" : view.auc.toFixed(2)}).`
  );
  if (fallback) {
    reasoning.push(`The most conservative useful setting is ${fallback.threshold}: it passes ${pct(fallback.passShare)} with a ${pct(fallback.badRateUnder)} strict bad rate and adds no revert.`);
    return { threshold: fallback.threshold, reasoning };
  }
  reasoning.push("Every threshold that passes anything also passes a reverted PR; keep auto-merge in shadow mode.");
  return { threshold: null, reasoning };
}

// Suggestions are observations, never applied: the engine and settings are changed elsewhere.
function ruleSuggestions(rows: ScoredRow[], signals: SignalRow[]): string[] {
  const suggestions: string[] = [];
  for (const s of signals) {
    if (s.signal.startsWith("tests:") || s.signal === "impact:capped") continue;
    if (s.bad >= 3 && s.lift !== null && s.lift >= 1.5) {
      suggestions.push(`\`${s.signal}\` appears in ${pct(s.badShare)} of strict-bad PRs vs ${pct(s.cleanShare)} of the rest (lift ${s.lift.toFixed(1)}): consider raising its weight.`);
    } else if (s.clean >= 10 && s.lift !== null && s.lift <= 0.67 && s.signal.startsWith("area:")) {
      suggestions.push(`\`${s.signal}\` appears in ${pct(s.cleanShare)} of other PRs but only ${pct(s.badShare)} of strict-bad ones (lift ${s.lift.toFixed(1)}): it may be over-weighted or its pattern too broad.`);
    }
  }
  for (const r of rows.filter((x) => x.label === "reverted" && x.score <= 30)) {
    suggestions.push(`Reverted #${r.number} scores ${r.score} (${r.signals.join(", ") || "no impactful files"}): whatever it touched needs a rule. Its evidence: ${r.labelEvidence[0]}`);
  }
  const lowBad = rows.filter((r) => strictBad(r) && r.score <= 30);
  if (lowBad.length > 0) {
    const families = new Map<string, number>();
    for (const r of lowBad) for (const s of r.signals) families.set(s, (families.get(s) ?? 0) + 1);
    const top = [...families.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3);
    suggestions.push(`${lowBad.length} strict-bad PR(s) score 30 or under; their most common signals are ${top.map(([s, n]) => `\`${s}\` (${n})`).join(", ") || "none"}. Inspect them in the JSON for a missing area rule.`);
  }
  return suggestions;
}

export function summarize(repo: string, rows: ScoredRow[], routeCredit = 1): BacktestSummary {
  const counts: Record<OutcomeLabel, number> = { reverted: 0, followed_by_fix: 0, clean: 0 };
  for (const r of rows) counts[r.label] += 1;
  const live = scoreViews(rows, (r) => r.score);
  const counterfactual = scoreViews(rows, (r) => r.counterfactual.score);
  const signals = signalTable(rows);
  return {
    repo,
    total: rows.length,
    counts,
    strictBad: rows.filter(strictBad).length,
    windowOpen: rows.filter((r) => r.labelWindowOpen).length,
    truncated: rows.filter((r) => r.filesTruncated).length,
    live,
    counterfactual,
    signals,
    recommendation: recommend(rows, live, (r) => r.score),
    counterfactualRecommendation: recommend(rows, counterfactual, (r) => r.counterfactual.score),
    routeCredit,
    ruleSuggestions: ruleSuggestions(rows, signals),
  };
}

export function distributionLine(view: ScoreView): string {
  return view.histogram.map((h) => `${h.bucket}: ${h.total}`).join(" · ");
}

function rateTable(view: ScoreView, bad: string): string[] {
  return [
    `| Threshold | PRs at or under | ${bad} rate at or under | ${bad} slipping through | ${bad} caught above | Reverts at or under | Reverts caught |`,
    "| ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...view.rates.map(
      (r) => `| ${r.threshold} | ${pct(r.passShare)} | ${pct(r.badRateUnder)} | ${pct(r.badSlipShare)} | ${pct(r.badCaughtShare)} | ${r.revertedUnder} | ${pct(r.revertedCaughtShare)} |`
    ),
  ];
}

const fmtAuc = (view: ScoreView) => (view.auc === null ? "n/a" : view.auc.toFixed(2));

export function renderSummaryMarkdown(summary: BacktestSummary, meta: { fetchedAt: string; defaultBranch: string; rows: ScoredRow[] }): string {
  const s = summary;
  const bad = s.counts.reverted + s.counts.followed_by_fix;
  const histogramRows = s.live.label.histogram.map(
    (h, i) => `| ${h.bucket} | ${h.total} | ${h.bad} | ${s.live.strict.histogram[i].bad} | ${s.counterfactual.label.histogram[i].total} | ${s.counterfactual.strict.histogram[i].bad} |`
  );
  const badRows = meta.rows
    .filter(strictBad)
    .sort((a, b) => a.score - b.score)
    .slice(0, 15)
    .map((r) => `| #${r.number} | ${r.label} | ${r.score} | ${r.counterfactual.score} | ${r.topReasons.map((x) => `${x.signal} ${x.points > 0 ? "+" : ""}${x.points}`).join(", ") || "none"} |`);
  return [
    `# Merge risk backtest: ${s.repo}`,
    "",
    `${s.total} PRs merged into \`${meta.defaultBranch}\`, fetched ${meta.fetchedAt}. Labels: ${s.counts.reverted} reverted, ${s.counts.followed_by_fix} followed by a fix (noisy), ${s.counts.clean} clean (${pct(share(bad, s.total))} bad). ` +
      `Strict flag: ${s.strictBad} (${pct(share(s.strictBad, s.total))}).`,
    `${s.windowOpen} PRs merged within the last ${FIX_WINDOW_DAYS} days, so their label window is still open. ${s.truncated} PRs had their file list truncated.`,
    "",
    "**Live** = suites passed, no coverage, no route impact (T = 0, score = max(floor, impact)). " +
      `**Counterfactual** = route impact left nothing uncovered, so every route-reachable \`source\` file is exercised at route credit ${s.routeCredit}.`,
    `**Bad** = reverted or followed_by_fix. **Strict** = reverted, or a fix-titled PR within ${STRICT_FIX_WINDOW_DAYS} days sharing a behaviour-changing file touched by at most ${STRICT_HUB_MAX_PRS} sampled PRs.`,
    "",
    "## Score distribution",
    "",
    "| Bucket | Live PRs | Live bad | Live strict | Counterfactual PRs | Counterfactual strict |",
    "| --- | ---: | ---: | ---: | ---: | ---: |",
    ...histogramRows,
    "",
    `Separation (AUC, 0.5 = none): live ${fmtAuc(s.live.label)} (bad) / ${fmtAuc(s.live.strict)} (strict); counterfactual ${fmtAuc(s.counterfactual.label)} / ${fmtAuc(s.counterfactual.strict)}. ` +
      `Mean live score: strict-bad ${s.live.strict.meanScore.bad?.toFixed(1) ?? "n/a"}, rest ${s.live.strict.meanScore.clean?.toFixed(1) ?? "n/a"}.`,
    "",
    "## Threshold rates: live, bad label",
    "",
    ...rateTable(s.live.label, "Bad"),
    "",
    "## Threshold rates: live, strict flag",
    "",
    ...rateTable(s.live.strict, "Strict"),
    "",
    "## Threshold rates: counterfactual, bad label",
    "",
    ...rateTable(s.counterfactual.label, "Bad"),
    "",
    "## Threshold rates: counterfactual, strict flag",
    "",
    ...rateTable(s.counterfactual.strict, "Strict"),
    "",
    "## Top signals among bad PRs",
    "",
    "A signal counts for a PR when it contributed points to the live score. Lift compares strict-bad PRs with the rest; followed_by_fix favours large PRs by construction, so its shares are shown but not used for lift.",
    "",
    "| Signal | Strict-bad PRs | Share of strict-bad | Share of rest | Lift | Share of bad (label) |",
    "| --- | ---: | ---: | ---: | ---: | ---: |",
    ...s.signals.slice(0, 12).map((x) => `| \`${x.signal}\` | ${x.bad} | ${pct(x.badShare)} | ${pct(x.cleanShare)} | ${x.lift === null ? "n/a" : x.lift.toFixed(2)} | ${pct(x.labelBadShare)} |`),
    "",
    "## Lowest-scoring strict-bad PRs",
    "",
    "| PR | Label | Live | Counterfactual | Top reasons |",
    "| --- | --- | ---: | ---: | --- |",
    ...badRows,
    "",
    "## Recommendation",
    "",
    `**Threshold: ${s.recommendation.threshold ?? "none (stay in shadow)"}**`,
    "",
    ...s.recommendation.reasoning.map((r) => `- ${r}`),
    "",
    `### Counterfactual (route credit ${s.routeCredit}): threshold ${s.counterfactualRecommendation.threshold ?? "none (stay in shadow)"}`,
    "",
    ...s.counterfactualRecommendation.reasoning.map((r) => `- ${r}`),
    "",
    "### Rule and weight changes the data suggests (not applied)",
    "",
    ...(s.ruleSuggestions.length > 0 ? s.ruleSuggestions.map((r) => `- ${r}`) : ["- None stand out at this sample size."]),
    "",
  ].join("\n");
}

// --- GitHub (read-only) ---

const MAX_FILE_PAGES = 10; // 1000 files per PR
const MAX_COMMIT_PAGES = 40; // 4000 commits on the default branch
const MAX_REQUESTS = 3000;
const MAX_RATE_LIMIT_WAIT_MS = 15 * 60 * 1000;

type GitHubClient = { rest: <T>(pathAndQuery: string) => Promise<T>; graphql: <T>(query: string, variables: Record<string, unknown>) => Promise<T>; requests: () => number };

function githubToken(): string {
  const fromEnv = process.env.GITHUB_TOKEN?.trim();
  if (fromEnv) return fromEnv;
  try {
    return execFileSync("gh", ["auth", "token"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    throw new Error("No GitHub credentials: set GITHUB_TOKEN or sign in with `gh auth login`.");
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function createClient(): GitHubClient {
  const token = githubToken();
  let count = 0;
  async function call(url: string, init: RequestInit = {}): Promise<unknown> {
    for (let attempt = 0; ; attempt++) {
      if (++count > MAX_REQUESTS) throw new Error(`Stopped after ${MAX_REQUESTS} GitHub requests; lower --limit.`);
      const response = await fetch(url, {
        ...init,
        headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "merge-risk-backtest", ...init.headers },
      });
      const remaining = Number(response.headers.get("x-ratelimit-remaining") ?? "1000");
      const reset = Number(response.headers.get("x-ratelimit-reset") ?? "0") * 1000;
      if (response.status === 403 || response.status === 429) {
        const retryAfter = Number(response.headers.get("retry-after") ?? "0") * 1000;
        const wait = retryAfter || (remaining === 0 ? reset - Date.now() + 1000 : 60_000 * (attempt + 1));
        if (wait > MAX_RATE_LIMIT_WAIT_MS || attempt >= 4) throw new Error(`GitHub rate limit: ${response.status} ${await response.text()}`);
        console.error(`Rate limited; waiting ${Math.ceil(wait / 1000)}s.`);
        await sleep(wait);
        continue;
      }
      if (response.status >= 500 && attempt < 3) {
        await sleep(2000 * 2 ** attempt);
        continue;
      }
      if (!response.ok) throw new Error(`GitHub ${response.status} for ${url}: ${(await response.text()).slice(0, 300)}`);
      // Be polite as the budget runs low: slow down rather than hit the wall.
      if (remaining < 200) await sleep(1000);
      return response.json();
    }
  }
  return {
    rest: async <T>(pathAndQuery: string) => (await call(`https://api.github.com${pathAndQuery}`)) as T,
    graphql: async <T>(query: string, variables: Record<string, unknown>) => {
      const body = (await call("https://api.github.com/graphql", { method: "POST", body: JSON.stringify({ query, variables }) })) as { data?: T; errors?: unknown };
      if (body.errors || !body.data) throw new Error(`GitHub GraphQL error: ${JSON.stringify(body.errors).slice(0, 300)}`);
      return body.data;
    },
    requests: () => count,
  };
}

const MERGED_PRS_QUERY = `query($owner: String!, $name: String!, $base: String!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: MERGED, baseRefName: $base, first: 100, after: $after, orderBy: { field: CREATED_AT, direction: DESC }) {
      pageInfo { hasNextPage endCursor }
      nodes { number title headRefName mergedAt mergeCommit { oid } }
    }
  }
}`;

type PrNode = { number: number; title: string; headRefName: string; mergedAt: string; mergeCommit: { oid: string } | null };

async function mapLimited<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await fn(items[index]);
      }
    })
  );
  return results;
}

async function fetchRaw(client: GitHubClient, repo: string, limit: number): Promise<BacktestRaw> {
  const [owner, name] = repo.split("/");
  const fetchedAt = new Date().toISOString();
  const { default_branch: defaultBranch } = await client.rest<{ default_branch: string }>(`/repos/${owner}/${name}`);

  // Ordered by creation, so over-fetch by a page: a PR opened long ago may have merged recently.
  const nodes: PrNode[] = [];
  let after: string | null = null;
  for (let page = 0; page < Math.ceil(limit / 100) + 1; page++) {
    type Page = { repository: { pullRequests: { pageInfo: { hasNextPage: boolean; endCursor: string }; nodes: PrNode[] } } };
    const data: Page = await client.graphql<Page>(MERGED_PRS_QUERY, { owner, name, base: defaultBranch, after });
    nodes.push(...data.repository.pullRequests.nodes);
    if (!data.repository.pullRequests.pageInfo.hasNextPage) break;
    after = data.repository.pullRequests.pageInfo.endCursor;
  }
  const chosen = nodes.sort((a, b) => Date.parse(b.mergedAt) - Date.parse(a.mergedAt)).slice(0, limit);
  console.error(`${repo}: ${chosen.length} merged PRs; fetching files.`);

  type RestFile = { filename: string; status: string; additions: number; deletions: number; previous_filename?: string };
  const prs = await mapLimited(chosen, 4, async (node) => {
    const files: MergeRiskFile[] = [];
    let truncated = false;
    for (let page = 1; ; page++) {
      if (page > MAX_FILE_PAGES) {
        truncated = true;
        break;
      }
      const batch = await client.rest<RestFile[]>(`/repos/${owner}/${name}/pulls/${node.number}/files?per_page=100&page=${page}`);
      files.push(...batch.map((f) => ({ path: f.filename, status: f.status, additions: f.additions, deletions: f.deletions, ...(f.previous_filename ? { previousPath: f.previous_filename } : {}) })));
      if (batch.length < 100) break;
    }
    return { number: node.number, title: node.title, headRef: node.headRefName, mergedAt: node.mergedAt, mergeCommitSha: node.mergeCommit?.oid ?? null, files, filesTruncated: truncated } satisfies BacktestPr;
  });

  // Commits on the default branch since the oldest merge, for reverts that never went through a PR.
  const since = chosen.length > 0 ? chosen[chosen.length - 1].mergedAt : fetchedAt;
  type RestCommit = { sha: string; commit: { message: string; committer: { date: string } | null } };
  const commits: BacktestCommit[] = [];
  for (let page = 1; page <= MAX_COMMIT_PAGES; page++) {
    const batch = await client.rest<RestCommit[]>(`/repos/${owner}/${name}/commits?sha=${encodeURIComponent(defaultBranch)}&since=${since}&per_page=100&page=${page}`);
    for (const c of batch) {
      const [subject, ...rest] = c.commit.message.split("\n");
      commits.push({ sha: c.sha, subject, body: rest.join("\n").trim(), committedAt: c.commit.committer?.date ?? fetchedAt });
    }
    if (batch.length < 100) break;
  }
  console.error(`${repo}: ${commits.length} default-branch commits; ${client.requests()} requests so far.`);
  return { repo, defaultBranch, fetchedAt, prs, commits };
}

// --- CLI ---

export function parseArgs(argv: string[]): { repos: string[]; limit: number; out: string; fromRaw: boolean; routeCredit: number } {
  const repos: string[] = [];
  let limit = 300;
  let out = "";
  let fromRaw = false;
  let routeCredit = 1;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${arg} needs a value`);
      return v;
    };
    if (arg === "--repo") repos.push(value());
    else if (arg === "--limit") limit = Number(value());
    else if (arg === "--out") out = value();
    else if (arg === "--from-raw") fromRaw = true;
    else if (arg === "--route-credit") routeCredit = Number(value());
    else throw new Error(`Unknown argument ${arg}. Usage: --repo owner/name [--repo ...] [--limit 300] --out <dir> [--from-raw] [--route-credit 0..1]`);
  }
  if (repos.length === 0) throw new Error("Pass at least one --repo owner/name.");
  for (const repo of repos) if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error(`Invalid repository ${repo}; use owner/name.`);
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new Error("--limit must be an integer from 1 through 1000.");
  if (!out) throw new Error("Pass --out <dir>. Results name private PR titles and paths: keep them outside the repository.");
  if (!Number.isFinite(routeCredit) || routeCredit < 0 || routeCredit > 1) throw new Error("--route-credit must be a number from 0 through 1.");
  return { repos, limit, out, fromRaw, routeCredit };
}

async function main() {
  const { repos, limit, out, fromRaw, routeCredit } = parseArgs(process.argv.slice(2));
  await mkdir(out, { recursive: true });
  const client = fromRaw ? null : createClient();
  const overview: string[] = ["# Merge risk backtest overview", "", "| Repo | PRs | Bad (label) | Strict-bad | Live distribution | Pass / strict caught @10 | @20 | @30 | @40 | Recommended (live) | Recommended (counterfactual) |", "| --- | ---: | ---: | ---: | --- | --- | --- | --- | --- | ---: | ---: |"];
  for (const repo of repos) {
    const slug = repo.replace("/", "__");
    const rawPath = path.join(out, `${slug}.raw.json`);
    const raw: BacktestRaw = fromRaw ? JSON.parse(await readFile(rawPath, "utf8")) : await fetchRaw(client!, repo, limit);
    if (!fromRaw) await writeFile(rawPath, JSON.stringify(raw));
    const rows = scoreRows(raw, routeCredit);
    const summary = summarize(repo, rows, routeCredit);
    await writeFile(path.join(out, `${slug}.results.json`), JSON.stringify({ repo, defaultBranch: raw.defaultBranch, fetchedAt: raw.fetchedAt, summary, prs: rows }, null, 2));
    const markdownPath = path.join(out, `${slug}.summary.md`);
    await writeFile(markdownPath, renderSummaryMarkdown(summary, { fetchedAt: raw.fetchedAt, defaultBranch: raw.defaultBranch, rows }));
    const at = (t: number) => {
      const r = summary.live.strict.rates.find((x) => x.threshold === t)!;
      return `${pct(r.passShare)} / ${pct(r.badCaughtShare)}`;
    };
    overview.push(`| ${repo} | ${summary.total} | ${summary.counts.reverted + summary.counts.followed_by_fix} | ${summary.strictBad} | ${distributionLine(summary.live.label)} | ${at(10)} | ${at(20)} | ${at(30)} | ${at(40)} | ${summary.recommendation.threshold ?? "none"} | ${summary.counterfactualRecommendation.threshold ?? "none"} |`);
    console.error(`${repo}: wrote ${markdownPath}`);
  }
  await writeFile(path.join(out, "overview.md"), overview.join("\n") + "\n");
}

await runCommandLine(import.meta.url, main);
