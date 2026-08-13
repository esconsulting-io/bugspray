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

import type { Finding, PrRun, PrRunDetail, PrRunImpact } from "../../shared/types.js";
import { prRunReplayOutcomeLabel } from "../../shared/pr-gate.js";
import { all, run, type BugsprayBindings } from "./cloudflare-storage.js";
import {
  createGitHubPullRequestComment,
  listGitHubPullRequestComments,
  updateGitHubPullRequestComment,
  type GitHubCheckRunRepository
} from "./github-app.js";
import { getPrRun, type PrGateConnection } from "./pr-gate.js";
import { getPrRunDetail } from "./pr-gate-replay.js";
import { nowIso } from "./utils.js";

/** Identifies bugspray's comment in a thread it does not otherwise own. */
export const PR_GATE_COMMENT_MARKER = "<!-- bugspray-pr-gate -->";

const MAX_ROUTES_SHOWN = 10;
const MAX_REASONS_PER_ROUTE = 3;

export type PrGateDiscoveredFinding = Pick<Finding, "id" | "title" | "url" | "severity" | "status">;

export type PrGateCommentInput = {
  prRun: PrRunDetail;
  discovered: PrGateDiscoveredFinding[];
  publicUrl: string;
};

export function buildPrGateComment({ prRun, discovered, publicUrl }: PrGateCommentInput): string {
  const runUrl = `${publicUrl.replace(/\/$/, "")}/pr-runs/${prRun.id}`;
  const lines = [
    PR_GATE_COMMENT_MARKER,
    "## Bugspray PR quality gate",
    "",
    headline(prRun),
    "",
    links(prRun, runUrl).join(" · "),
    "",
    ...impactedRoutesSection(prRun.impact),
    "",
    ...replaySection(prRun, publicUrl),
    "",
    ...explorationSection(discovered, publicUrl),
    "",
    "---",
    "",
    `Video, traces, console and network logs stay on the [bugspray run](${runUrl}). GitHub only plays video uploaded through its own attachment flow, which has no API, so this comment links to the evidence rather than embedding it.`
  ];
  return lines.join("\n");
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

function impactedRoutesSection(impact: PrRunImpact | null) {
  const lines = ["### Impacted routes"];
  if (!impact) {
    lines.push("", "Impact analysis has not reported for this run yet.");
    return lines;
  }
  if (!impact.impactedRoutes.length) {
    lines.push("", `No application route reaches this diff (coverage: \`${impact.coverage}\`), so the gate could not exercise it.`);
  } else {
    lines.push(
      "",
      `Coverage \`${impact.coverage}\` across ${impact.impactedRoutes.length} route${impact.impactedRoutes.length === 1 ? "" : "s"}.`,
      "",
      "| Route | Sweep share | Why it is at risk |",
      "| --- | --- | --- |"
    );
    for (const route of impact.impactedRoutes.slice(0, MAX_ROUTES_SHOWN)) {
      lines.push(`| \`${cell(route.path)}\` | ${Math.round(route.budgetShare * 100)}% | ${cell(justification(route.reasons))} |`);
    }
    if (impact.impactedRoutes.length > MAX_ROUTES_SHOWN) {
      lines.push("", `…and ${impact.impactedRoutes.length - MAX_ROUTES_SHOWN} more.`);
    }
  }
  if (impact.uncoveredChanges.length) {
    lines.push("", "Changed files no route can reach:");
    for (const change of impact.uncoveredChanges) lines.push(`- \`${cell(change.file)}\` — ${change.reason}`);
  }
  // A route the analysis could not resolve is absent from the table above rather than marked in
  // it, so the reviewer only learns the table is incomplete if the warnings are printed.
  if (impact.warnings.length) {
    lines.push("", "Impact analysis could not resolve, so this list may be incomplete:");
    for (const warning of impact.warnings) lines.push(`- ${cell(warning)}`);
  }
  return lines;
}

function justification(reasons: PrRunImpact["impactedRoutes"][number]["reasons"]) {
  if (!reasons.length) return "No import chain was recorded.";
  return reasons.slice(0, MAX_REASONS_PER_ROUTE).map((reason) =>
    reason.distance === 0
      ? `\`${reason.changedFile}\` is the route component`
      : `\`${reason.changedFile}\` → ${reason.chain.slice(1).map((file) => `\`${file}\``).join(" → ")}`
  ).join("<br>");
}

function replaySection(prRun: PrRunDetail, publicUrl: string) {
  const lines = ["### Regression replay (blocking)"];
  if (!prRun.replays.length) {
    lines.push("", "No known finding lives on the impacted routes, so nothing was replayed.");
    return lines;
  }
  lines.push(
    "",
    `Replayed against ${prRun.previewUrl ? `\`${prRun.previewUrl}\`` : "no preview deployment"}.`,
    "",
    "| Finding | Route | Status when selected | Replay |",
    "| --- | --- | --- | --- |"
  );
  for (const replay of prRun.replays) {
    // "Uncovered" already says there was no script; only a blocked replay needs its reason.
    const detail = replay.reason && replay.outcome !== "uncovered" ? ` — ${cell(replay.reason)}` : "";
    lines.push(
      `| [${cell(replay.findingTitle)}](${publicUrl.replace(/\/$/, "")}/findings/${replay.findingId}) ` +
      `| \`${cell(replay.routePath)}\` | ${replay.selectedStatus} | ${prRunReplayOutcomeLabel(replay.outcome)}${detail} |`
    );
  }
  return lines;
}

function explorationSection(discovered: PrGateDiscoveredFinding[], publicUrl: string) {
  const lines = ["### Exploratory sweep (advisory)"];
  if (!discovered.length) {
    lines.push("", "No new findings were reported for this run. Exploratory results never block a merge.");
    return lines;
  }
  lines.push("", `${discovered.length} new finding${discovered.length === 1 ? "" : "s"}, advisory only:`);
  for (const finding of discovered) {
    lines.push(
      `- [${cell(finding.title)}](${publicUrl.replace(/\/$/, "")}/findings/${finding.id}) ` +
      `— severity ${finding.severity}${finding.url ? ` on \`${cell(finding.url)}\`` : ""}`
    );
  }
  return lines;
}

/** Findings the advisory tier reported against this run. */
export async function listPrGateDiscoveredFindings(
  env: BugsprayBindings,
  prRunId: string
): Promise<PrGateDiscoveredFinding[]> {
  const rows = await all<{ id: string; title: string; url: string | null; severity: number; status: string }>(
    env.DB,
    `SELECT findings.id, findings.title, findings.url, findings.severity, findings.status
       FROM pr_run_findings
       JOIN findings ON findings.id = pr_run_findings.finding_id
      WHERE pr_run_findings.pr_run_id = ? AND pr_run_findings.relationship = 'discovered'
        AND findings.archived_at IS NULL
      ORDER BY findings.severity DESC, findings.id`,
    [prRunId]
  );
  return rows.map((row) => ({
    id: String(row.id),
    title: String(row.title),
    url: (row.url as string | null) ?? null,
    severity: Number(row.severity),
    status: String(row.status) as Finding["status"]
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
  const repository: GitHubCheckRunRepository = { id: prRun.repositoryId, fullName: prRun.repository };
  const existingId = await findPrGateCommentId(env, connection, prRun, repository);
  const comment = (existingId && await updateGitHubPullRequestComment(
    connection.config,
    connection.installationId,
    repository,
    existingId,
    body
  )) || await createGitHubPullRequestComment(
    connection.config,
    connection.installationId,
    repository,
    prRun.pullRequestNumber,
    body
  );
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
  repository: GitHubCheckRunRepository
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
  const comments = await listGitHubPullRequestComments(
    connection.config,
    connection.installationId,
    repository,
    prRun.pullRequestNumber
  );
  return comments.find((comment) => comment.body.includes(PR_GATE_COMMENT_MARKER))?.id ?? null;
}

function cell(value: string) {
  return value.replaceAll("|", "\\|").replaceAll("\n", " ");
}
