import assert from "node:assert/strict";
import {
  labelOutcomes,
  parseArgs,
  renderSummaryMarkdown,
  scorePr,
  scoreRows,
  summarize,
  type BacktestCommit,
  type BacktestPr,
  type BacktestRaw,
} from "./merge-risk-backtest.js";

// Fixture-only checks of the backtest's labelling and summary logic. No network.

const day = (n: number) => new Date(Date.UTC(2026, 0, 1) + n * 24 * 60 * 60 * 1000).toISOString();
const file = (path: string, extra: Partial<BacktestPr["files"][number]> = {}) => ({ path, status: "modified", additions: 10, deletions: 2, ...extra });
const pr = (number: number, mergedDay: number, title: string, files: BacktestPr["files"], headRef = `feature/${number}`): BacktestPr => ({
  number,
  title,
  headRef,
  mergedAt: day(mergedDay),
  mergeCommitSha: `${number}`.padStart(40, "a"),
  files,
  filesTruncated: false,
});

const prs: BacktestPr[] = [
  pr(1, 0, "Add login rate limit", [file("apps/server/src/auth.ts")]),
  pr(2, 1, "Rework dashboard cards", [file("src/dashboard/Cards.tsx"), file("pnpm-lock.yaml")]),
  pr(3, 2, "Revert \"Add login rate limit (#1)\"", [file("apps/server/src/auth.ts")]),
  // A fix by branch name, 2 days after #2, touching one of its files.
  pr(4, 3, "Tidy card spacing", [file("src/dashboard/Cards.tsx")], "fix/card-spacing"),
  // Shares only the lockfile with #2: not a fix of #2.
  pr(5, 4, "fix: bump lodash", [file("pnpm-lock.yaml")]),
  pr(6, 5, "Add billing page", [file("src/billing/Page.tsx")]),
  // A fix touching #6's file, but 9 days later: outside the window.
  pr(7, 14, "Bugfix billing totals", [file("src/billing/Page.tsx")]),
  // "prefix" and "debug" are not fix words.
  pr(8, 15, "Prefix debug output", [file("src/billing/Page.tsx")]),
  pr(9, 16, "Add search", [file("src/search/Index.tsx")]),
  pr(10, 17, "Add exports", [file("migrations/0010_exports.sql")]),
  // Strict: a fix-titled PR one day later sharing a behaviour-changing file.
  pr(11, 20, "Add exports view", [file("src/exports/View.tsx"), file("src/exports/View.test.tsx")]),
  pr(12, 21, "fix: exports view crash", [file("src/exports/View.tsx")]),
  // Not strict: the only shared file is a test.
  pr(13, 22, "Add notes", [file("src/notes/Notes.tsx"), file("src/notes/Notes.test.tsx")]),
  pr(14, 23, "Fix flaky notes test", [file("src/notes/Notes.test.tsx")]),
];
const commits: BacktestCommit[] = [
  // A direct revert commit on main naming #9 by its merge commit SHA only.
  { sha: "f".repeat(40), subject: "Revert search", body: `This reverts commit ${prs[8].mergeCommitSha}.`, committedAt: day(18) },
  // A squash of revert PR #3: its own trailing (#3) must not mark #3 as reverted.
  { sha: "e".repeat(40), subject: "Revert \"Add login rate limit (#1)\" (#3)", body: "", committedAt: day(2) },
];

const outcomes = labelOutcomes(prs, commits);
const label = (n: number) => outcomes.get(n)!.label;
assert.equal(label(1), "reverted", "a revert naming #1 labels it reverted");
assert.match(outcomes.get(1)!.evidence.join("\n"), /names #1/);
assert.equal(label(3), "clean", "a revert never reverts itself");
assert.equal(label(2), "followed_by_fix", "a fix-branch PR touching the same file within 7 days");
assert.match(outcomes.get(2)!.evidence[0], /^fix #4 2\.0d later touches src\/dashboard\/Cards\.tsx/);
assert.equal(label(5), "clean");
assert.equal(label(6), "clean", "a fix after the 7-day window does not count, and 'prefix'/'debug' are not fix words");
assert.equal(label(9), "reverted", "a revert commit naming the merge commit SHA");
assert.equal(label(10), "clean");
const strict = (n: number) => outcomes.get(n)!.strictBad;
assert.equal(strict(1), true, "a revert is strict-bad");
assert.equal(strict(2), false, "a fix named only by its branch is not strict");
assert.equal(label(11), "followed_by_fix");
assert.equal(strict(11), true, "a fix-titled PR within 3 days on a shipped file is strict");
assert.match(outcomes.get(11)!.strictEvidence[0], /^fix #12 1\.0d later touches src\/exports\/View\.tsx/);
assert.equal(label(13), "followed_by_fix");
assert.equal(strict(13), false, "a shared test file is not strict evidence");

// A hub file (touched by more than 5 sampled PRs) is not strict evidence.
const hub = [1, 2, 3, 4, 5].map((n) => pr(40 + n, n, `Feature ${n}`, [file("src/App.tsx")]));
const hubOutcomes = labelOutcomes([...hub, pr(50, 6, "fix: app shell", [file("src/App.tsx")])], []);
assert.equal(hubOutcomes.get(45)!.label, "followed_by_fix");
assert.equal(hubOutcomes.get(45)!.strictBad, false);
const notHub = labelOutcomes([pr(45, 5, "Feature", [file("src/App.tsx")]), pr(50, 6, "fix: app shell", [file("src/App.tsx")])], []);
assert.equal(notHub.get(45)!.strictBad, true);

// Revert by exact title, and a later PR never labels an earlier-merged revert of itself.
const byTitle = labelOutcomes([pr(20, 0, "Ship widgets (#20)", [file("a.ts")]), pr(21, 1, "Revert \"Ship widgets\"", [file("a.ts")])], []);
assert.equal(byTitle.get(20)!.label, "reverted");
assert.match(byTitle.get(20)!.evidence[0], /names its title/);
const early = labelOutcomes([pr(30, 5, "Thing", [file("a.ts")]), pr(31, 1, "Revert #30", [file("a.ts")])], []);
assert.equal(early.get(30)!.label, "clean", "a revert merged before the PR cannot revert it");

// Scoring and summary.
const raw: BacktestRaw = { repo: "acme/web", defaultBranch: "main", fetchedAt: day(30), prs, commits };
const rows = scoreRows(raw);
const row = (n: number) => rows.find((r) => r.number === n)!;
assert.equal(row(10).floor, 50, "a migration keeps its floor");
assert.equal(row(10).score, 70);
assert.equal(row(9).score, 20, "plain source at T=0 scores its impact");
assert.equal(row(9).counterfactual.score, 0, "route impact with nothing uncovered exercises plain source");
assert.equal(row(9).counterfactual.testConfidence, 1);
assert.equal(row(10).counterfactual.score, 70, "a migration is backend: the route sweep cannot exercise it");
assert.ok(rows.every((r) => !r.labelWindowOpen), "every fixture PR merged more than 7 days before fetch");
assert.ok(row(1).signals.includes("area:auth"));

const summary = summarize("acme/web", rows);
assert.deepEqual(summary.counts, { reverted: 2, followed_by_fix: 3, clean: 9 });
assert.equal(summary.strictBad, 3);
assert.equal(summary.live.label.histogram.reduce((n, h) => n + h.total, 0), rows.length);
assert.equal(summary.live.label.histogram.length, 10);
assert.equal(summary.live.strict.histogram.reduce((n, h) => n + h.bad, 0), 3);
const at = (t: number) => summary.live.label.rates.find((r) => r.threshold === t)!;
// Live scores: #1 auth 60, #2 source+deps 40+..., #9 20, #10 70 ...
const under20 = rows.filter((r) => r.score <= 20);
assert.equal(at(20).passShare, under20.length / rows.length);
const badUnder20 = under20.filter((r) => r.label !== "clean").length;
assert.equal(at(20).badRateUnder, under20.length ? badUnder20 / under20.length : 0);
assert.equal(at(20).badSlipShare + at(20).badCaughtShare, 1);
assert.equal(at(20).revertedUnder, under20.filter((r) => r.label === "reverted").length);
assert.ok(summary.live.label.auc !== null && summary.live.label.auc >= 0 && summary.live.label.auc <= 1);
const authSignal = summary.signals.find((s) => s.signal === "area:auth")!;
assert.equal(authSignal.bad, 1, "#1 is reverted, so strict-bad");
assert.equal(summary.recommendation.threshold, 5, "20 would let reverted #9 through");
assert.match(summary.recommendation.reasoning.join("\n"), /lets 1 more reverted PR/);
// A revert scoring under every threshold is a rule gap, not a reason to refuse every threshold.
const gapRows = rows.map((r) => (r.number === 9 ? { ...r, score: 0 } : r));
const gap = summarize("acme/web", gapRows);
assert.match(gap.recommendation.reasoning[1] ?? "", /#9 \(score 0\) was reverted yet scores at or under every candidate threshold/);
assert.ok(gap.ruleSuggestions.some((x) => x.startsWith("Reverted #9 scores 0")));
assert.ok(summary.recommendation.reasoning.length > 0);

const markdown = renderSummaryMarkdown(summary, { fetchedAt: raw.fetchedAt, defaultBranch: "main", rows });
for (const heading of ["## Score distribution", "## Threshold rates: live, bad label", "## Threshold rates: live, strict flag", "## Threshold rates: counterfactual, strict flag", "## Top signals among bad PRs", "## Recommendation"]) {
  assert.ok(markdown.includes(heading), `summary has ${heading}`);
}
for (const t of [5, 30, 60]) assert.match(markdown, new RegExp(`^\\| ${t} \\|`, "m"));

// Partial route credit: a coverage emulation of route reach at a given credit.
const mixed = pr(60, 0, "Mixed", [file("src/a.tsx", { additions: 100 }), file("server/b.ts", { additions: 100 }), file("src/a.test.tsx")]);
const viaRoute = scorePr(mixed, 1).counterfactual;
const viaCoverageAtOne = scorePr({ ...mixed }, 0.999999).counterfactual;
assert.equal(viaCoverageAtOne.score, viaRoute.score, "the coverage emulation at ~1 matches real route impact");
assert.equal(viaCoverageAtOne.testConfidence, viaRoute.testConfidence);
const half = scorePr(mixed, 0.5).counterfactual;
const none = scorePr(mixed, 0).counterfactual;
assert.ok(half.score > viaRoute.score && half.score < none.score, "half credit sits between full and none");
// Weights: source 20 exercised at 0.5, backend 25 not at all -> T = 10 / 45.
assert.equal(half.testConfidence, Math.round((10 / 45) * 100) / 100);
assert.equal(none.score, scorePr(mixed).live.score, "zero credit is the live score");
const halfRows = scoreRows(raw, 0.5);
assert.equal(halfRows.find((r) => r.number === 9)!.counterfactual.score, 10, "plain source at half credit scores half its impact");
const halfSummary = summarize("acme/web", halfRows, 0.5);
assert.equal(halfSummary.routeCredit, 0.5);
assert.ok(halfSummary.counterfactualRecommendation.reasoning.length > 0);
assert.match(renderSummaryMarkdown(halfSummary, { fetchedAt: raw.fetchedAt, defaultBranch: "main", rows: halfRows }), /### Counterfactual \(route credit 0\.5\): threshold/);

// Empty input never divides by zero.
const empty = summarize("acme/empty", []);
assert.equal(empty.recommendation.threshold, null);
assert.equal(empty.live.label.rates[0].passShare, 0);
assert.equal(empty.live.strict.auc, null);

// Arguments.
assert.deepEqual(parseArgs(["--repo", "a/b", "--repo", "c/d", "--limit", "50", "--out", "/tmp/x"]), { repos: ["a/b", "c/d"], limit: 50, out: "/tmp/x", fromRaw: false, routeCredit: 1 });
assert.equal(parseArgs(["--repo", "a/b", "--out", "x", "--route-credit", "0.5"]).routeCredit, 0.5);
assert.throws(() => parseArgs(["--repo", "a/b", "--out", "x", "--route-credit", "1.5"]), /--route-credit/);
assert.throws(() => parseArgs(["--repo", "a/b"]), /--out/);
assert.throws(() => parseArgs(["--repo", "nope", "--out", "x"]), /owner\/name/);
assert.throws(() => parseArgs(["--repo", "a/b", "--limit", "0", "--out", "x"]), /--limit/);

console.log("merge risk backtest self-check passed");
