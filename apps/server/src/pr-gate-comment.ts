// The advisory pull request comment.
//
// One comment per pull request, rewritten in place every time the gate runs. Appending would
// turn a pull request that is triggered three times into three walls of tables, and reviewers
// stop reading a thread like that long before they stop triggering the gate.
//
// Re-triggering opens a new pr_runs row, because a run belongs to a head commit. So the comment
// is located per pull request, not per run: first from whichever earlier run recorded its id,
// and otherwise by finding bugspray's marker in the thread. The marker also covers a comment
// somebody deleted -- the gate writes a new one rather than failing.
//
// Evidence is linked, never embedded. GitHub only renders inline video for assets uploaded
// through its own browser-only attachment flow, and bugspray artifact URLs are short-lived
// signed links behind Cloudflare Access that neither a reviewer's stale tab nor GitHub's image
// proxy could fetch. The run and finding pages are where the video, trace, and logs live.
//
// Detail is linked too, for the same reason. This comment used to inline a per-route table
// carrying three file paths per row, a row for every replayed finding, the changed files no route
// reaches, and everything the analysis could not resolve. On a real pull request that is hundreds
// of lines of table in the middle of a review thread, and a reviewer scrolls past all of it. The
// run page renders every one of those lists in full and is one click away, so the comment carries
// only what changes a reviewer's next action: the verdict and why, which routes are at risk, one
// line of replay counts, and any regression by name. Nothing here is the only record of anything.

import type { Finding, PrRun, PrRunDetail, PrRunImpact, PrRunReplay, PrRunReplayOutcome } from "../../shared/types.js";
import { findingPath } from "../../shared/findings.js";
import { PR_RUN_REPLAY_OUTCOME_LABELS } from "../../shared/pr-gate.js";
import { all, run, type BugsprayBindings } from "./cloudflare-storage.js";
import type { GitHubRepositoryRef } from "./github-app.js";
import { getPrRun, type PrGateConnection } from "./pr-gate.js";
import { failedPrGateReplays, getPrRunDetail } from "./pr-gate-replay.js";
import { nowIso } from "./utils.js";

/** Identifies bugspray's comment in a thread it does not otherwise own. */
export const PR_GATE_COMMENT_MARKER = "<!-- bugspray-pr-gate -->";

/** Enough to see where the sweep's budget went, not enough to become a table again. */
const MAX_ROUTES_SHOWN = 3;

/**
 * A regression is the one result that must be legible without following a link, so each is named.
 * The cap is generous because a pull request that regresses this many findings has one problem,
 * not twelve, and the reviewer needs the list to see that.
 */
const MAX_REGRESSIONS_NAMED = 5;

/** New findings are advisory, but the run page does not list them, so the comment still does. */
const MAX_DISCOVERED_SHOWN = 5;

export type PrGateDiscoveredFinding = Pick<Finding, "publicNumber" | "title" | "severity">;

export type PrGateCommentInput = {
  prRun: PrRunDetail;
  discovered: PrGateDiscoveredFinding[];
  publicUrl: string;
};

export function buildPrGateComment({ prRun, discovered, publicUrl }: PrGateCommentInput): string {
  const base = publicUrl.replace(/\/$/, "");
  const runUrl = `${base}/pr-runs/${prRun.id}`;
  // Lead with the verdict, then distinguish execution, coverage and the independent suite gate.
  // The run page keeps the per-finding evidence and route import chains.
  return [
    PR_GATE_COMMENT_MARKER,
    verdictSentence(prRun, discovered, base),
    "",
    ...executionDetails(prRun),
    links(prRun, runUrl).join(" · ")
  ].join("\n");
}

function executionDetails(prRun: PrRunDetail): string[] {
  if (!prRun.conclusion) return [];
  const selected = prRun.replays.filter(replay => replay.selection !== "skipped");
  const skipped = prRun.replays.length - selected.length;
  const failed = failedPrGateReplays(prRun.replays).length;
  const lines = [
    `Known-finding replays: ${prRun.replays.length} candidates; ${selected.length} selected, ${failed} could not run, ${skipped} not attempted (replay cap). This retests known findings, not a full exploratory test.`,
    `Results: ${prRun.replays.filter(replay => replay.outcome === "regressed").length} regressed, ${prRun.replays.filter(replay => replay.outcome === "not_reproduced").length} not reproduced, ${prRun.replays.filter(replay => replay.outcome === "reproduced").length} already-open findings reproduced, ${prRun.replays.filter(replay => replay.outcome === "inconclusive").length - failed} other inconclusive, ${prRun.replays.filter(replay => replay.outcome === "blocked" || replay.outcome === "uncovered").length} blocked or without a usable script, ${prRun.replays.filter(replay => replay.outcome === "pending").length} pending.`,
  ];
  const warnings = prRun.impact?.warnings.length || 0;
  if (warnings) lines.push(`Separately, ${warnings} route-analysis limitation${warnings === 1 ? "" : "s"} may have excluded routes from selection. These are not discovered product bugs; see run details.`);
  lines.push("Required registered Playwright suites are a separate merge check; this replay result does not establish whether they passed.", "");
  return lines;
}

/** The whole comment, in one sentence. */
function verdictSentence(prRun: PrRunDetail, discovered: PrGateDiscoveredFinding[], base: string) {
  const routes = prRun.impact?.impactedRoutes.length || 0;
  const touches = `${routes} route${routes === 1 ? "" : "s"} this PR touches`;
  if (!prRun.conclusion) return `**Bugspray** is checking the ${touches}\u2026`;

  const regressions = prRun.replays.filter((replay) => replay.outcome === "regressed");
  if (regressions.length) {
    // The one result that blocks a merge, so it is named here and never merely counted.
    const first = regressions[0]!;
    const named = `[${inline(first.findingTitle)}](${base}${findingPath(first.findingNumber)}) is back on \`${inline(first.routePath)}\``;
    const more = regressions.length > 1 ? `, and ${regressions.length - 1} more` : "";
    return `**Bugspray** found a regression: ${named}${more}.${advisorySuffix(discovered, base)}`;
  }

  const suffix = advisorySuffix(discovered, base);
  if (prRun.conclusion === "success") {
    // Findings past the replay cap are not replays. A run may pass having skipped some -- only ones
    // that were already open, which could not have regressed -- and counting them here would tell a
    // reviewer the gate exercised findings it deliberately left alone.
    const skipped = prRun.replays.filter((replay) => replay.outcome === "skipped").length;
    const replayed = prRun.replays.length - skipped;
    const capped = skipped ? ` ${skipped} already-open finding${skipped === 1 ? "" : "s"} past the replay cap ${skipped === 1 ? "was" : "were"} not replayed.` : "";
    return replayed
      ? `**Bugspray** replayed ${replayed} known finding${replayed === 1 ? "" : "s"} across the ${touches} \u2014 no regressions.${capped}${suffix}`
      : `**Bugspray** found no known findings on the ${touches}, so there was nothing to replay.${suffix}`;
  }
  // Anything that is not a pass and not a regression could not be verified. Say why in the same
  // breath, because "no verdict" on its own tells a reviewer nothing about what to do next.
  const reason = prRun.summary?.trim().replace(/\s+/g, " ") || "it could not verify this pull request";
  return `**Bugspray** could not verify this pull request: ${reason.charAt(0).toLowerCase()}${reason.slice(1)}${/[.!?]$/.test(reason) ? "" : "."}${suffix}`;
}

/** The advisory tier never blocks, so it is a clause rather than a section. */
function advisorySuffix(discovered: PrGateDiscoveredFinding[], base: string) {
  if (!discovered.length) return "";
  const first = discovered[0]!;
  const named = `[${inline(first.title)}](${base}${findingPath(first.publicNumber)})`;
  return discovered.length === 1
    ? ` The sweep also filed ${named}.`
    : ` The sweep also filed ${discovered.length} new findings, including ${named}.`;
}

function headline(prRun: PrRun) {
  const summary = prRun.summary || "";
  if (!prRun.conclusion) {
    return `**Running** against \`${prRun.headSha.slice(0, 7)}\`. This comment is rewritten when the gate finishes.`;
  }
  const verdict: Record<string, string> = {
    success: "**Passed.**",
    failure: "**Failed.**",
    neutral: "**No verdict.**",
    cancelled: "**Cancelled.**",
    timed_out: "**Timed out.**",
    action_required: "**Action required.**"
  };
  return `${verdict[prRun.conclusion] || "**Finished.**"} ${summary}`.trim();
}

function links(prRun: PrRun, runUrl: string) {
  const entries = [`[Run details](${runUrl})`];
  if (prRun.checkRunUrl) entries.push(`[Check run](${prRun.checkRunUrl})`);
  if (prRun.previewUrl) entries.push(`[Preview deployment](${prRun.previewUrl})`);
  return entries;
}

/**
 * The routes the sweep considered at risk, by the share of its budget each was given.
 *
 * Paths only. The import chain that put a route on this list is the analysis explaining itself,
 * and it belongs where somebody who doubts the route can study it -- three file paths per route
 * across ten routes is thirty paths of prose nobody reads inside a review thread.
 */
function impactedRoutesLine(impact: PrRunImpact | null) {
  if (!impact) return "Impact analysis has not reported for this run yet.";
  if (!impact.impactedRoutes.length) {
    return `No application route reaches this diff (coverage \`${impact.coverage}\`), so the gate could not exercise it.`;
  }
  const total = impact.impactedRoutes.length;
  const ranked = [...impact.impactedRoutes]
    .sort((left, right) => right.budgetShare - left.budgetShare || left.path.localeCompare(right.path));
  const shown = ranked.slice(0, MAX_ROUTES_SHOWN)
    .map((route) => `\`${inline(route.path)}\` ${Math.round(route.budgetShare * 100)}%`)
    .join(", ");
  const rest = total > MAX_ROUTES_SHOWN ? `, and ${total - MAX_ROUTES_SHOWN} more` : "";
  return `Coverage \`${impact.coverage}\` across ${total} impacted route${total === 1 ? "" : "s"}: ${shown}${rest}.`;
}

/**
 * One line of counts for the whole selection.
 *
 * A row per finding said nothing a count does not, until one of them regressed -- and that one is
 * named separately, above this line, where it cannot be missed.
 */
function replayLine(replays: PrRunReplay[]) {
  if (!replays.length) return "No known finding lives on the impacted routes, so nothing was replayed.";
  const counts = new Map<PrRunReplayOutcome, number>();
  for (const replay of replays) counts.set(replay.outcome, (counts.get(replay.outcome) || 0) + 1);
  // Drawn from the shared vocabulary so the comment, the check run and the run page keep naming
  // each verdict the same way; lowercased because here they read mid-sentence.
  const breakdown = (Object.keys(PR_RUN_REPLAY_OUTCOME_LABELS) as PrRunReplayOutcome[])
    .filter((outcome) => counts.has(outcome))
    .map((outcome) => `${counts.get(outcome)} ${PR_RUN_REPLAY_OUTCOME_LABELS[outcome].toLowerCase()}`)
    .join(", ");
  return `${replays.length} finding${replays.length === 1 ? "" : "s"} replayed: ${breakdown}.`;
}

/**
 * A regression is what this tier exists to find and the only result that blocks a merge, so it is
 * named in the comment itself rather than counted and linked.
 */
function regressionLines(replays: PrRunReplay[], base: string) {
  const regressions = replays.filter((replay) => replay.outcome === "regressed");
  if (!regressions.length) return [];
  const lines = regressions.slice(0, MAX_REGRESSIONS_NAMED).map((replay) =>
    `**Regressed:** [${inline(replay.findingTitle)}](${base}${findingPath(replay.findingNumber)}) on \`${inline(replay.routePath)}\``
  );
  if (regressions.length > MAX_REGRESSIONS_NAMED) {
    lines.push(`**Regressed:** and ${regressions.length - MAX_REGRESSIONS_NAMED} more.`);
  }
  return [...lines, ""];
}

/**
 * Kept because it qualifies the verdict: something the analysis could not resolve means a finding
 * the gate should have replayed may be missing from the counts above it. What it could not resolve
 * is on the run page.
 */
function unresolvedLine(impact: PrRunImpact | null) {
  const warnings = impact?.warnings.length || 0;
  if (!warnings) return [];
  return [
    `${warnings} thing${warnings === 1 ? "" : "s"} the impact analysis could not resolve mean${warnings === 1 ? "s" : ""} ` +
    "a finding the gate should have replayed may be missing from these counts."
  ];
}

/** Advisory, and never on the run page, so the comment is where a new finding is reported. */
function discoveredLines(discovered: PrGateDiscoveredFinding[], base: string) {
  if (!discovered.length) return [];
  const shown = discovered.slice(0, MAX_DISCOVERED_SHOWN)
    .map((finding) => `[${inline(finding.title)}](${base}${findingPath(finding.publicNumber)}) (severity ${finding.severity})`)
    .join(", ");
  const rest = discovered.length > MAX_DISCOVERED_SHOWN
    ? `, and ${discovered.length - MAX_DISCOVERED_SHOWN} more`
    : "";
  return [
    `${discovered.length} new finding${discovered.length === 1 ? "" : "s"} from the advisory sweep, which never blocks a merge: ${shown}${rest}.`
  ];
}

/** Findings the advisory tier reported against this run. */
export async function listPrGateDiscoveredFindings(
  env: BugsprayBindings,
  prRunId: string
): Promise<PrGateDiscoveredFinding[]> {
  const rows = await all<{ public_number: number; title: string; severity: number }>(
    env.DB,
    `SELECT findings.public_number, findings.title, findings.severity
       FROM pr_run_findings
       JOIN findings ON findings.id = pr_run_findings.finding_id
      WHERE pr_run_findings.pr_run_id = ? AND pr_run_findings.relationship = 'discovered'
        AND findings.archived_at IS NULL
      ORDER BY findings.severity DESC, findings.id`,
    [prRunId]
  );
  return rows.map((row) => ({
    publicNumber: Number(row.public_number),
    title: String(row.title),
    severity: Number(row.severity)
  }));
}

/**
 * Writes the gate's comment for this pull request, editing the existing one when there is one.
 */
export async function publishPrGateComment(
  env: BugsprayBindings,
  connection: PrGateConnection,
  prRun: PrRun
): Promise<PrRun> {
  if (!await isNewestPrGateRun(env, prRun)) return prRun;
  const detail = await getPrRunDetail(env, prRun.id);
  if (!detail) return prRun;
  const body = buildPrGateComment({
    prRun: detail,
    discovered: await listPrGateDiscoveredFindings(env, prRun.id),
    publicUrl: env.QA_SUITE_PUBLIC_URL
  });
  const repository: GitHubRepositoryRef = { id: prRun.repositoryId, fullName: prRun.repository };
  const existingId = await findPrGateCommentId(env, connection, prRun, repository);
  const comment = (existingId && await connection.github.updateComment(repository, existingId, body))
    || await connection.github.createComment(repository, prRun.pullRequestNumber, body);
  await run(
    env.DB,
    "UPDATE pr_runs SET comment_id = ?, comment_url = ?, updated_at = ? WHERE id = ?",
    [comment.id, comment.url, nowIso(), prRun.id]
  );
  return (await getPrRun(env, prRun.id)) || prRun;
}

/**
 * Whether this run is the pull request's current one, and so the one the comment describes.
 *
 * One comment per pull request means every run of that pull request writes to the same place, so
 * whichever finishes last wins. A run superseded by a force push is cancelled, but its replays
 * are already in flight and report back afterwards -- without this, the last straggler from a
 * commit nobody is reviewing would publish its verdict over the current head's.
 */
async function isNewestPrGateRun(env: BugsprayBindings, prRun: PrRun): Promise<boolean> {
  const newer = await all<{ id: string }>(
    env.DB,
    `SELECT id FROM pr_runs
      WHERE repository_id = ? AND pull_request_number = ?
        AND (created_at > ? OR (created_at = ? AND id > ?))
      LIMIT 1`,
    [prRun.repositoryId, prRun.pullRequestNumber, prRun.createdAt, prRun.createdAt, prRun.id]
  );
  return !newer.length;
}

/**
 * The comment id for this pull request. Earlier runs of the same pull request recorded it, and a
 * thread scan recovers it when they did not -- after a restore, or the first time a pull request
 * that already carries a comment is triggered again.
 */
async function findPrGateCommentId(
  env: BugsprayBindings,
  connection: PrGateConnection,
  prRun: PrRun,
  repository: GitHubRepositoryRef
): Promise<number | null> {
  const rows = await all<{ comment_id: number }>(
    env.DB,
    `SELECT comment_id FROM pr_runs
      WHERE repository_id = ? AND pull_request_number = ? AND comment_id IS NOT NULL
      ORDER BY created_at DESC
      LIMIT 1`,
    [prRun.repositoryId, prRun.pullRequestNumber]
  );
  const recorded = Number(rows[0]?.comment_id || 0);
  if (recorded > 0) return recorded;
  const comments = await connection.github.listComments(repository, prRun.pullRequestNumber);
  return comments.find((comment) => comment.body.includes(PR_GATE_COMMENT_MARKER))?.id ?? null;
}

/**
 * Flattens a value onto the single line it is rendered on. A finding title carrying a newline
 * would otherwise break the sentence it sits in and, with a `#` after it, open a heading.
 */
function inline(value: string) {
  return value.replaceAll(/\s+/g, " ").trim();
}
