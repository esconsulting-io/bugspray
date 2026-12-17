import { getGitHubManifestBlob } from "./github-app.js";
import { PREFLIGHT_CONFIG_PATH, preflightConfigSchema, preflightKeySchema } from "../../shared/preflight.js";
import { registryDigest } from "./suite-registry.js";
import { z } from "zod";
import type { GitHubAppConfig, GitHubRepositoryRef } from "./github-app.js";
import { actionsId as id, githubRepositoryClient, listAppCheckRuns, neutralCheckApplied, writeCheckRun, type GitHubRepositoryClient } from "./github-suite-actions.js";
import { mergeRiskEligibility, renderMergeRiskCheck, type MergeRiskResult } from "./merge-risk.js";
import { plannedTicketMessage, type PlannedTicketResult } from "./merge-risk-ticket.js";
import { COVERAGE_ARTIFACT, COVERAGE_FILE, LCOV_LIMITS, MAX_CHANGED_LINES_PER_FILE, changedLinesFromPatch, changesCoverageProducer, combineCoverage, parseLcov, sourceFilter } from "./merge-risk-coverage.js";
import { AI_REVIEW_MAX_FILES, aiReviewPathNoise } from "./ai-review-diff.js";
import { publishTicketGuidance, ticketGuidanceSchema } from "./merge-risk-guidance.js";
import { GITHUB_USER_LOGIN, MERGE_RISK_AUTO_MERGE_STATUSES, autoMergeHeadline, autoMergeSummary, renderMergeRiskMarker } from "./merge-risk-marker.js";

// GitHub side of the "Bugspray / merge risk" check: reading the pull request and its changed files, and
// publishing the check. The same operations run directly (self-hosted, with the App key) and inside the
// integration broker, which decides which tenant and repository may use them.
//
// Check output is public on the pull request, so a publish carries structured data only and the text is
// rendered here, at publish time, by renderMergeRiskCheck. No caller can put free markdown on a PR.
// The check is informational: every completed run concludes `neutral` and can never block a merge.

export const MERGE_RISK_CHECK = "Bugspray / merge risk";
/** GitHub lists at most 3000 files per pull request: 30 pages of 100. */
export const MERGE_RISK_FILES_PER_PAGE = 100;
export const MERGE_RISK_FILE_PAGES = 30;
export const MERGE_RISK_REASONS_MAX = 200;
/** The AI review reads at most AI_REVIEW_MAX_FILES files, so at most this many pages of them. */
export const AI_REVIEW_DIFF_PAGES = Math.ceil(AI_REVIEW_MAX_FILES / MERGE_RISK_FILES_PER_PAGE);

const sha = z.string().regex(/^[a-f0-9]{40}$/);
const code = z.string().regex(/^[a-z0-9_:.-]{1,120}$/);
const score = z.number().int().min(0).max(100);
// Printable text without control characters. Paths and engine evidence only; the renderer escapes markdown.
const plain = (max: number) => z.string().min(1).max(max).regex(/^[^\u0000-\u001f\u007f]+$/);
const ticketKey = z.string().regex(/^[A-Z]{2,7}-[1-9][0-9]{0,7}$/);
const linearUrl = z.string().max(400).regex(/^https:\/\/linear\.app\/[A-Za-z0-9._~%/-]{1,380}$/);

const reasonSchema = z.object({ signal: code, evidence: plain(300), points: z.number().int().min(-100).max(100), detail: plain(200).optional() }).strict();
export const mergeRiskResultSchema = z.object({
  score, impact: score, testConfidence: z.number().min(0).max(1), floor: score,
  reasons: z.array(reasonSchema).max(MERGE_RISK_REASONS_MAX)
}).strict().refine(r => r.reasons.reduce((sum, { points }) => sum + points, 0) === r.score, "Reason points must sum to the score.");

export const mergeRiskTicketSchema = z.object({
  status: z.enum(["valid", "missing_key", "not_found", "team_not_allowed", "created_after_pr", "inactive_state", "linear_unavailable"]),
  key: ticketKey.optional(), url: linearUrl.optional(), stateName: plain(60).optional(),
  source: z.enum(["title", "branch"]).optional(), ignoredBranchKey: ticketKey.optional()
}).strict();

const eligibilitySchema = z.object({ eligible: z.boolean(), failedGate: z.enum(["planned_ticket", "suites", "threshold", "ai_review"]).nullable() }).strict();
const checkTarget = { kind: z.literal("merge-risk-check"), pr: id, candidate: sha };
const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const fileCount = z.number().int().min(0).max(MERGE_RISK_FILES_PER_PAGE * MERGE_RISK_FILE_PAGES);

/**
 * Where test confidence came from, for the check text: counts, status codes and an optional receipt UUID.
 * `routeImpact.reached` of `sourceFiles` are the route-reachable source files the stored analysis
 * did not list as uncovered; `coverage` counts the changed lines lcov instruments and how many ran.
 */
export const mergeRiskTestSourcesSchema = z.object({
  routeImpact: z.union([
    z.object({ status: z.literal("used"), reached: fileCount, sourceFiles: fileCount }).strict().refine(r => r.reached <= r.sourceFiles, "Reached files cannot exceed source files."),
    z.object({ status: z.enum(["missing", "invalid", "over_budget", "unavailable"]) }).strict()
  ]),
  coverage: z.union([
    z.object({ status: z.literal("used"), receiptId: z.uuid().optional(), files: fileCount, changedLines: count, coveredChangedLines: count, patchless: fileCount }).strict()
      .refine(c => c.coveredChangedLines <= c.changedLines, "Covered lines cannot exceed changed lines."),
    z.object({ status: z.enum(["missing", "pending", "unavailable", "untrusted"]) }).strict()
  ])
}).strict();
export type MergeRiskTestSources = z.infer<typeof mergeRiskTestSourcesSchema>;
// A human override (see merge-risk-merge.ts) and, in enforce mode, what Bugspray did about auto-merge.
const overrideSchema = z.object({ login: z.string().regex(GITHUB_USER_LOGIN) }).strict();
const autoMergeSchema = z.object({ status: z.enum(MERGE_RISK_AUTO_MERGE_STATUSES), code: code.optional() }).strict();

export const mergeRiskOperationSchema = z.union([
  z.object({ kind: z.literal("pr"), pr: id }).strict(),
  z.object({ kind: z.literal("pr-files"), pr: id, page: z.number().int().min(1).max(MERGE_RISK_FILE_PAGES) }).strict(),
  // The head's changed files with their patches, for the AI review (ai-review-runtime.ts). Refused unless `candidate` is the current head.
  z.object({ kind: z.literal("pr-diff"), pr: id, candidate: sha, page: z.number().int().min(1).max(AI_REVIEW_DIFF_PAGES) }).strict(),
  z.object({ kind: z.literal("coverage-key"), pr: id, candidate: sha }).strict(),
  z.object({ kind: z.literal("coverage-lines"), pr: id, candidate: sha, merge: sha, base: sha }).strict(),
  // Changed-line coverage from the head's `bugspray-coverage` artifact: per-file counts, never patches or lcov.
  z.object({ kind: z.literal("coverage"), pr: id, candidate: sha }).strict(),
  // The registered suites are still running: no score yet.
  z.object({ ...checkTarget, state: z.literal("pending") }).strict(),
  z.object({ ...checkTarget, state: z.literal("completed"), mode: z.enum(["shadow", "enforce"]), threshold: score,
    suites: z.enum(["passed", "failed"]), result: mergeRiskResultSchema, eligibility: eligibilitySchema, ticket: mergeRiskTicketSchema,
    files: z.object({ scored: fileCount, truncated: z.boolean() }).strict(), tests: mergeRiskTestSourcesSchema.optional(),
    // A linked AI review (aiReviewLinkApplies) has not completed for this head: auto-merge waits for it.
    aiReviewAwaited: z.literal(true).optional(),
    override: overrideSchema.optional(), autoMerge: autoMergeSchema.optional() }).strict(),
  // The score could not be computed for this head; completes the check so it is not left in progress.
  z.object({ ...checkTarget, state: z.literal("unavailable"), cause: code }).strict(),
  // The sticky comment that tells the author how to link a planned Linear issue (merge-risk-guidance.ts).
  ticketGuidanceSchema
]);
export type MergeRiskOperation = z.infer<typeof mergeRiskOperationSchema>;
export type MergeRiskCheckOperation = Extract<MergeRiskOperation, { kind: "merge-risk-check" }>;
export type MergeRiskActions = (operation: MergeRiskOperation, signal: AbortSignal) => Promise<unknown>;

/** The part of a pull request the score needs. */
export const mergeRiskPrSchema = z.object({
  number: id, state: z.enum(["open", "closed"]), merged: z.boolean().optional(), title: z.string().max(1024), created_at: z.iso.datetime({ offset: true }),
  changed_files: z.number().int().min(0),
  head: z.object({ ref: z.string().max(255), sha })
});
export type MergeRiskPr = z.infer<typeof mergeRiskPrSchema>;
const prFileSchema = z.object({
  filename: z.string().min(1).max(4096), status: z.string().max(20), additions: z.number().int().min(0), deletions: z.number().int().min(0),
  previous_filename: z.string().min(1).max(4096).optional()
});
export const mergeRiskFilesSchema = z.array(prFileSchema).max(MERGE_RISK_FILES_PER_PAGE);
export type MergeRiskPrFile = z.infer<typeof mergeRiskFilesSchema>[number];
// GitHub omits `patch` for a binary file or one whose diff is too large.
const prFilesWithPatchSchema = z.array(prFileSchema.extend({ patch: z.string().optional() })).max(MERGE_RISK_FILES_PER_PAGE);

/** A page whose patches exceed this cannot fit a review (AI_REVIEW_MAX_DIFF_BYTES) and is not returned. */
export const AI_REVIEW_DIFF_PAGE_BYTES = 1024 * 1024;
/** What a `pr-diff` read returns: one page of changed files with their patches, or that the page is too large to carry. */
export const aiReviewDiffPageSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("ok"), files: prFilesWithPatchSchema }).strict(),
  z.object({ status: z.literal("too_large"), patchBytes: z.number().int().positive() }).strict()
]);
export type AiReviewDiffPage = z.infer<typeof aiReviewDiffPageSchema>;

/** What a `coverage` read returns: per-file changed-line counts, or why there are none. */
export const mergeRiskCoverageSchema = z.union([
  z.object({ status: z.enum(["missing", "pending", "untrusted"]) }).strict(),
  z.object({ status: z.literal("found"), runId: id, patchless: fileCount,
    files: z.array(z.object({ path: z.string().min(1).max(4096), changedLines: count, coveredChangedLines: count }).strict()
      .refine(f => f.coveredChangedLines <= f.changedLines, "Covered lines cannot exceed changed lines.")).max(MERGE_RISK_FILES_PER_PAGE * MERGE_RISK_FILE_PAGES) }).strict()
]);
export type MergeRiskCoverageRead = z.infer<typeof mergeRiskCoverageSchema>;

/** Bounds on the coverage artifact: the zip as downloaded, and `lcov.info` once inflated. */
export const COVERAGE_ARTIFACT_LIMITS = { archive: 4 * 1024 * 1024, file: LCOV_LIMITS.bytes };
/** How many of the newest successful runs for a head are searched for the artifact. */
const COVERAGE_RUNS = 10;

/**
 * One page of the head's changed files with their patches. Lockfile and minified patches are dropped (the
 * review strips those files by path, patch or not), which keeps the response to what a review can use.
 */
async function readDiffPage(client: GitHubRepositoryClient, operation: { pr: number; candidate: string; page: number }): Promise<AiReviewDiffPage> {
  const pr = mergeRiskPrSchema.parse(await client.json(`/pulls/${operation.pr}`));
  if (pr.number !== operation.pr || pr.state !== "open" || pr.head.sha !== operation.candidate) throw new Error("merge_risk_pr_not_current");
  const files = prFilesWithPatchSchema.parse(await client.json(`/pulls/${operation.pr}/files?per_page=${MERGE_RISK_FILES_PER_PAGE}&page=${operation.page}`, 8 * 1024 * 1024))
    .map(({ filename, status, additions, deletions, previous_filename, patch }) => ({ filename, status, additions, deletions,
      ...(previous_filename ? { previous_filename } : {}), ...(patch !== undefined && !aiReviewPathNoise(filename) ? { patch } : {}) }));
  const patchBytes = files.reduce((sum, file) => sum + new TextEncoder().encode(file.patch ?? "").length, 0);
  return patchBytes > AI_REVIEW_DIFF_PAGE_BYTES ? { status: "too_large", patchBytes } : { status: "ok", files };
}

const permissions = (kind: MergeRiskOperation["kind"]): Record<string, "read" | "write"> =>
  kind === "coverage-key" ? { contents: "read", pull_requests: "read" } :
  kind === "merge-risk-check" ? { checks: "write", pull_requests: "read" } : kind === "ticket-guidance" ? { pull_requests: "write" } : kind === "coverage" ? { actions: "read", pull_requests: "read" } : { pull_requests: "read" };

const PENDING_OUTPUT = {
  title: "Merge risk: waiting for registered suites",
  summary: "The merge risk score is computed once the Bugspray / registered suites check settles. This check is informational and never blocks a merge."
};

// Linear state names and keys are plain text in a public markdown summary.
function inline(value: string) {
  return value.replace(/[\r\n\t]+/g, " ").replace(/[`*_[\]<>|\\]/g, char => `\\${char}`).slice(0, 300);
}

/** The check's title, summary and text, rendered only from validated structured data. */
export function mergeRiskCheckOutput(operation: MergeRiskCheckOperation): { title: string; summary: string; text?: string } {
  if (operation.state === "pending") return PENDING_OUTPUT;
  if (operation.state === "unavailable") return {
    title: "Merge risk unavailable",
    summary: `Bugspray could not compute the merge risk score for this commit (cause \`${operation.cause}\`). It retries on the next update. This check is informational and never blocks a merge.`
  };
  const rendered = renderMergeRiskCheck(operation.result, operation.eligibility, { threshold: operation.threshold, override: Boolean(operation.override) });
  const ticket = plannedTicketMessage(operation.ticket as PlannedTicketResult);
  const summary = [
    rendered.summary,
    `**Planned ticket:** ${inline(ticket)}${operation.ticket.url ? ` ([Linear](${operation.ticket.url}))` : ""}`,
    operation.files.truncated ? `**Changed files:** GitHub listed only the first ${operation.files.scored}; the score covers those files and may understate the risk.` : null,
    operation.tests ? `**Test confidence from:** ${testSourcesMessage(operation.tests)}` : null,
    operation.override ? `**Human override:** @${operation.override.login} approved this commit, so the threshold gate is bypassed. The override never stands in for the ticket or suites gates.` : null,
    autoMergeSummary(operation.mode, operation.eligibility.eligible, operation.autoMerge)
  ].filter(Boolean).join("\n\n").slice(0, 65_535);
  const verdict = `${autoMergeHeadline(operation.mode, operation.autoMerge)}${operation.override ? ` · override by @${operation.override.login}` : ""}`;
  const title = operation.eligibility.eligible ? `Merge risk ${operation.result.score}/100 · ${verdict}`.slice(0, 255) : rendered.title;
  // The broker reads this marker back before it merges anything; it is always the text's last line.
  const marker = renderMergeRiskMarker({ pr: operation.pr, candidate: operation.candidate, mode: operation.mode, eligible: operation.eligibility.eligible, override: operation.override?.login ?? null });
  return { title, summary, text: `${rendered.text.slice(0, 65_535 - marker.length - 2)}\n\n${marker}` };
}

const ROUTE_IMPACT_STATUS = { missing: "no analysis stored for this head", invalid: "the stored analysis is invalid",
  over_budget: "the stored analysis is too large to read", unavailable: "the stored analysis could not be read" } as const;
const COVERAGE_STATUS = { missing: `no \`${COVERAGE_ARTIFACT}\` artifact for this head`, pending: "CI was still running for this head when scored",
  unavailable: "the artifact could not be read in time", untrusted: "ignored, this PR changes the CI that produces it" } as const;

/** e.g. "route impact: 12 of 14 source files reached; coverage: 83% of changed lines (40 of 48 instrumented, 5 files)". */
export function testSourcesMessage(tests: MergeRiskTestSources): string {
  const r = tests.routeImpact, c = tests.coverage;
  const route = r.status === "used" ? `${r.reached} of ${r.sourceFiles} source files reached` : ROUTE_IMPACT_STATUS[r.status];
  const coverage = c.status !== "used" ? COVERAGE_STATUS[c.status]
    : (c.changedLines === 0 ? "no changed line is instrumented"
      : `${Math.floor(c.coveredChangedLines / c.changedLines * 100)}% of changed lines (${c.coveredChangedLines} of ${c.changedLines} instrumented, ${c.files} files)`)
      + (c.patchless ? `; ${c.patchless} files without a GitHub patch earn none` : "");
  const label = c.status === "used" && c.receiptId ? `coverage from preflight receipt ${c.receiptId}` : "coverage";
  return `route impact: ${route}; ${label}: ${coverage}`;
}

/**
 * Changed-line coverage for the current head: the newest successful workflow run for the head SHA
 * that uploaded `bugspray-coverage` (an `lcov.info`), joined with the lines the PR's patches add.
 * Only counts leave this function. No such run while another is still going reads `pending`.
 */
async function readCoverage(client: GitHubRepositoryClient, repositoryId: number, operation: { pr: number; candidate: string }): Promise<MergeRiskCoverageRead> {
  const pr = mergeRiskPrSchema.parse(await client.json(`/pulls/${operation.pr}`));
  if (pr.number !== operation.pr || pr.head.sha !== operation.candidate) throw new Error("merge_risk_pr_not_current");
  // Only this repository's own `pull_request` runs: never a fork's, and never another event's.
  const runs = z.object({ workflow_runs: z.array(z.object({ id, head_sha: z.string(), status: z.string().nullable(), conclusion: z.string().nullable(),
    event: z.string(), path: z.string().max(4096), head_repository: z.object({ id }).nullable() })).max(100) })
    .parse(await client.json(`/actions/runs?head_sha=${operation.candidate}&per_page=100`)).workflow_runs
    .filter(r => r.head_sha === operation.candidate && r.event === "pull_request" && r.head_repository?.id === repositoryId).sort((a, b) => b.id - a.id);
  let found: { runId: number; artifactId: number; workflowPath: string } | undefined;
  for (const run of runs.filter(r => r.status === "completed" && r.conclusion === "success").slice(0, COVERAGE_RUNS)) {
    const { artifacts } = z.object({ artifacts: z.array(z.object({ id, name: z.string(), expired: z.boolean() })).max(100) })
      .parse(await client.json(`/actions/runs/${run.id}/artifacts?name=${COVERAGE_ARTIFACT}&per_page=100`));
    const artifact = artifacts.filter(a => a.name === COVERAGE_ARTIFACT && !a.expired).sort((a, b) => b.id - a.id)[0];
    // `path` can carry a ref suffix (`.github/workflows/ci.yml@refs/...`); the file is what the PR could change.
    if (artifact) { found = { runId: run.id, artifactId: artifact.id, workflowPath: run.path.split("@")[0] }; break; }
  }
  if (!found) return { status: runs.some(r => r.status !== "completed") ? "pending" : "missing" };

  const lines = await coverageLines(client, pr, found.workflowPath);
  if (!lines) return { status: "untrusted" };
  const { changed, patchless } = lines;
  const { text } = await client.artifact(found.runId, found.artifactId, COVERAGE_FILE, COVERAGE_ARTIFACT_LIMITS);
  const lcov = parseLcov(text, sourceFilter(changed.keys()));
  return { status: "found", runId: found.runId, patchless, files: combineCoverage(changed, lcov) };
}

async function coverageLines(client: GitHubRepositoryClient, pr: MergeRiskPr, workflowPath: string) {
  const changed = new Map<string, number[]>();
  let patchless = 0, listed = 0, untrusted = false;
  const pages = Math.min(MERGE_RISK_FILE_PAGES, Math.max(1, Math.ceil(pr.changed_files / MERGE_RISK_FILES_PER_PAGE)));
  for (let page = 1; page <= pages; page++) {
    const files = prFilesWithPatchSchema.parse(await client.json(`/pulls/${pr.number}/files?per_page=${MERGE_RISK_FILES_PER_PAGE}&page=${page}`, 8 * 1024 * 1024));
    listed += files.length;
    for (const file of files) {
      if ([file.filename, file.previous_filename].some(path => path !== undefined && changesCoverageProducer(path, workflowPath))) untrusted = true;
      if (file.status === "removed" || file.additions === 0) continue;
      const lines = changedLinesFromPatch(file.patch);
      if (lines === null) patchless++;
      else changed.set(file.filename, lines);
    }
    if (files.length < MERGE_RISK_FILES_PER_PAGE) break;
  }
  // A PR that changes the CI producing the artifact could have written it; so could one whose file list
  // GitHub truncated, since the unlisted files cannot be checked.
  if (untrusted || listed < pr.changed_files) return null;
  return { changed, patchless };
}

export const coverageKeySchema = z.strictObject({ key: preflightKeySchema.extend({ merge: sha, base: sha }).nullable() });
export const coverageLinesSchema = z.strictObject({ lines: z.strictObject({
  patchless: fileCount, changed: z.array(z.tuple([plain(4096), z.array(count).max(MAX_CHANGED_LINES_PER_FILE)])).max(MERGE_RISK_FILES_PER_PAGE * MERGE_RISK_FILE_PAGES)
}).nullable() });

const repo = z.object({ id }).nullable();
const receiptPr = mergeRiskPrSchema.extend({
  head: mergeRiskPrSchema.shape.head.extend({ repo }), base: z.object({ sha, repo }), merge_commit_sha: sha.nullable()
});

// GitHub's test merge may still refer to an older base or head while it is being rebuilt.
async function receiptInputs(client: GitHubRepositoryClient, repositoryId: number,
  operation: Extract<MergeRiskOperation, { kind: "coverage-key" | "coverage-lines" }>,
  manifest: (tree: string, path: string) => ReturnType<typeof getGitHubManifestBlob>) {
  const pr = receiptPr.parse(await client.json(`/pulls/${operation.pr}`));
  if (pr.number !== operation.pr || pr.head.sha !== operation.candidate) throw new Error("merge_risk_pr_not_current");
  const merge = pr.merge_commit_sha;
  if (!merge || pr.state !== "open" || pr.head.repo?.id !== repositoryId || pr.base.repo?.id !== repositoryId) return null;
  if (operation.kind === "coverage-lines") {
    if (merge !== operation.merge || pr.base.sha !== operation.base) return null;
    const lines = await coverageLines(client, pr, "");
    return lines && { patchless: lines.patchless, changed: [...lines.changed] };
  }
  // The default branch selects the manifest path. The tenant lookup independently
  // enforces the current default-branch policy, including path, checks and expiry.
  const file = await client.json(`/contents/${PREFLIGHT_CONFIG_PATH}`).catch(error => {
    if (error.message === "records_github_http_404") return null;
    throw error;
  });
  if (!file) return null;
  const { content } = z.object({ encoding: z.literal("base64"), content: z.string() }).parse(file);
  const bytes = Uint8Array.from(atob(content), c => c.charCodeAt(0));
  const policy = preflightConfigSchema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)));
  if (!policy.enabled) return null;
  const ref = z.object({ sha });
  const commit = z.object({ sha, tree: ref, parents: z.array(ref) }).parse(await client.json(`/git/commits/${merge}`));
  if (commit.sha !== merge || commit.parents.length !== 2 || commit.parents[0].sha !== pr.base.sha || commit.parents[1].sha !== pr.head.sha) return null;
  const blob = await manifest(commit.tree.sha, policy.manifestPath);
  return blob.status === "found" ? { merge, base: pr.base.sha, mergedTreeSha: commit.tree.sha, manifestDigest: await registryDigest(blob.text) } : null;
}

function assertConsistent(operation: MergeRiskCheckOperation) {
  if (operation.state !== "completed") return;
  const expected = mergeRiskEligibility({ score: operation.result.score, threshold: operation.threshold, suites: { state: operation.suites }, ticket: operation.ticket,
    override: Boolean(operation.override), aiReviewAwaited: operation.aiReviewAwaited === true });
  if (expected.eligible !== operation.eligibility.eligible || expected.failedGate !== operation.eligibility.failedGate) throw new Error("merge_risk_eligibility_inconsistent");
  // An override only exists to bypass the threshold, and only an eligible enforce-mode head reports an auto-merge outcome.
  if (operation.override && operation.result.score <= operation.threshold) throw new Error("merge_risk_eligibility_inconsistent");
  if (operation.autoMerge && (operation.mode !== "enforce" || !operation.eligibility.eligible)) throw new Error("merge_risk_eligibility_inconsistent");
}

/**
 * Publishes the check for one pull request head. There is one check per head, keyed by external id: the
 * latest run of that name from this App is updated in place; a completed run is reopened by creating a new
 * one, because GitHub cannot reset a conclusion. The pull request is re-read first, so only its current head
 * can be published (reopening also needs it open), and an accepted POST whose response was lost is observed, never repeated.
 */
export async function publishMergeRiskCheck(client: GitHubRepositoryClient, appId: string, operation: MergeRiskCheckOperation) {
  assertConsistent(operation);
  const pr = mergeRiskPrSchema.parse(await client.json(`/pulls/${operation.pr}`));
  // An auto-merge outcome may land after GitHub merged the head; a "merged" outcome needs a merged pull request.
  const outcome = operation.state === "completed" ? operation.autoMerge?.status : undefined;
  // A score or an unavailable result settles a head that was already merged or closed: the check is neutral and
  // informational, and leaving it in progress on a merged head helps nobody. Only reopening (pending) needs an
  // open pull request, and an auto-merge outcome other than a merge still needs one.
  const settlesClosed = operation.state !== "pending" && outcome === undefined;
  const open = pr.state === "open" || settlesClosed || (outcome !== undefined && pr.merged === true);
  if (pr.number !== operation.pr || pr.head.sha !== operation.candidate || !open || (outcome?.endsWith("merged") && pr.merged !== true)) throw new Error("merge_risk_pr_not_current");
  const externalId = `merge-risk:v1:${operation.pr}:${operation.candidate}`;
  const listChecks = () => listAppCheckRuns(client, appId, operation.candidate, MERGE_RISK_CHECK, externalId);
  const latest = (await listChecks())[0];
  const completed = operation.state !== "pending";
  // A run already in progress needs no write to say it is in progress.
  if (!completed && latest && latest.status !== "completed") return { accepted: true };
  // A failure to recompute never replaces a score this head already shows.
  if (operation.state === "unavailable" && latest?.status === "completed") return { accepted: true };
  const create = !latest || (!completed && latest.status === "completed");
  const body = JSON.stringify({ name: MERGE_RISK_CHECK, head_sha: operation.candidate, external_id: externalId,
    status: completed ? "completed" : "in_progress", ...(completed ? { conclusion: "neutral" } : {}), output: mergeRiskCheckOutput(operation) });
  const observed = await writeCheckRun(client, create ? undefined : latest!.id, body, async () => (await listChecks()).find(r => r.id > (latest?.id ?? 0)), "merge_risk_check_create_unknown");
  if (!neutralCheckApplied(observed, externalId, completed)) throw new Error("merge_risk_check_state_not_applied");
  return { accepted: true };
}

/**
 * Merge-risk operations for one repository, with a token scoped to it per operation (pull requests read,
 * plus checks write to publish). Which repository may be touched is the caller's decision.
 */
export function directMergeRiskActions(config: GitHubAppConfig, installationId: number, repository: GitHubRepositoryRef): MergeRiskActions {
  return async (raw, signal) => {
    const operation = mergeRiskOperationSchema.parse(raw);
    if (operation.kind === "merge-risk-check") assertConsistent(operation);
    const client = await githubRepositoryClient(config, installationId, repository, permissions(operation.kind), signal);
    switch (operation.kind) {
      case "pr": {
        const pr = mergeRiskPrSchema.parse(await client.json(`/pulls/${operation.pr}`));
        return { number: pr.number, state: pr.state, title: pr.title, created_at: pr.created_at, changed_files: pr.changed_files, head: { ref: pr.head.ref, sha: pr.head.sha } };
      }
      case "pr-files": {
        // Each entry can carry a patch of several hundred KiB; only the counts and paths leave this function.
        const files = mergeRiskFilesSchema.parse(await client.json(`/pulls/${operation.pr}/files?per_page=${MERGE_RISK_FILES_PER_PAGE}&page=${operation.page}`, 8 * 1024 * 1024));
        return files.map(({ filename, status, additions, deletions, previous_filename }) => ({ filename, status, additions, deletions, ...(previous_filename ? { previous_filename } : {}) }));
      }
      case "pr-diff": return readDiffPage(client, operation);
      case "coverage-key":
      case "coverage-lines": {
        const input = await receiptInputs(client, repository.id, operation,
          (tree, path) => getGitHubManifestBlob(config, installationId, repository, tree, path));
        return operation.kind === "coverage-key" ? { key: input } : { lines: input };
      }
      case "coverage": return readCoverage(client, repository.id, operation);
      case "merge-risk-check": return publishMergeRiskCheck(client, config.appId, operation);
      case "ticket-guidance": return publishTicketGuidance(client, config.appId, operation);
    }
  };
}

const CONTROL = /[\u0000-\u001f\u007f]+/g;
const bounded = (value: string, max: number) => {
  const flat = value.replace(CONTROL, " ").trim() || "-";
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

/** Fits an engine result to the publish schema: plain bounded strings, and at most MERGE_RISK_REASONS_MAX reasons with the same sum. */
export function mergeRiskResultForCheck(result: MergeRiskResult): z.infer<typeof mergeRiskResultSchema> {
  const reasons = result.reasons.map(({ signal, evidence, points, detail }) => ({ signal, evidence: bounded(evidence, 300), points, ...(detail ? { detail: bounded(detail, 200) } : {}) }));
  if (reasons.length > MERGE_RISK_REASONS_MAX) {
    const rest = reasons.splice(MERGE_RISK_REASONS_MAX - 1);
    reasons.push({ signal: "reasons:folded", evidence: `${rest.length} further reasons`, points: rest.reduce((sum, { points }) => sum + points, 0) });
  }
  return { score: result.score, impact: result.impact, testConfidence: result.testConfidence, floor: result.floor, reasons };
}

/** Fits a planned-ticket result to the publish schema. The issue title is never published: the check is public. */
export function mergeRiskTicketForCheck(ticket: PlannedTicketResult): z.infer<typeof mergeRiskTicketSchema> {
  const key = (value?: string) => value && ticketKey.safeParse(value).success ? value : undefined;
  const url = ticket.url && linearUrl.safeParse(ticket.url).success ? ticket.url : undefined;
  const stateName = ticket.stateName ? bounded(ticket.stateName, 60) : undefined;
  return { status: ticket.status, ...(key(ticket.key) ? { key: ticket.key } : {}), ...(url ? { url } : {}), ...(stateName ? { stateName } : {}),
    ...(ticket.source ? { source: ticket.source } : {}), ...(key(ticket.ignoredBranchKey) ? { ignoredBranchKey: ticket.ignoredBranchKey } : {}) };
}
