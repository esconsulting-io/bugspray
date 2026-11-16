import { z } from "zod";
import type { GitHubAppConfig, GitHubRepositoryRef } from "./github-app.js";
import { boundedBytes } from "./github-actions-artifact.js";
import { actionsId as id, githubRepositoryClient, type GitHubRepositoryClient } from "./github-suite-actions.js";
import { mergeRiskEligibility, renderMergeRiskCheck, type MergeRiskResult } from "./merge-risk.js";
import { plannedTicketMessage, type PlannedTicketResult } from "./merge-risk-ticket.js";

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

const eligibilitySchema = z.object({ eligible: z.boolean(), failedGate: z.enum(["planned_ticket", "suites", "threshold"]).nullable() }).strict();
const checkTarget = { kind: z.literal("merge-risk-check"), pr: id, candidate: sha };

export const mergeRiskOperationSchema = z.union([
  z.object({ kind: z.literal("pr"), pr: id }).strict(),
  z.object({ kind: z.literal("pr-files"), pr: id, page: z.number().int().min(1).max(MERGE_RISK_FILE_PAGES) }).strict(),
  // The registered suites are still running: no score yet.
  z.object({ ...checkTarget, state: z.literal("pending") }).strict(),
  z.object({ ...checkTarget, state: z.literal("completed"), mode: z.enum(["shadow", "enforce"]), threshold: score,
    suites: z.enum(["passed", "failed"]), result: mergeRiskResultSchema, eligibility: eligibilitySchema, ticket: mergeRiskTicketSchema,
    files: z.object({ scored: z.number().int().min(0).max(MERGE_RISK_FILES_PER_PAGE * MERGE_RISK_FILE_PAGES), truncated: z.boolean() }).strict() }).strict(),
  // The score could not be computed for this head; completes the check so it is not left in progress.
  z.object({ ...checkTarget, state: z.literal("unavailable"), cause: code }).strict()
]);
export type MergeRiskOperation = z.infer<typeof mergeRiskOperationSchema>;
export type MergeRiskCheckOperation = Extract<MergeRiskOperation, { kind: "merge-risk-check" }>;
export type MergeRiskActions = (operation: MergeRiskOperation, signal: AbortSignal) => Promise<unknown>;

/** The part of a pull request the score needs. */
export const mergeRiskPrSchema = z.object({
  number: id, state: z.enum(["open", "closed"]), title: z.string().max(1024), created_at: z.iso.datetime({ offset: true }),
  changed_files: z.number().int().min(0),
  head: z.object({ ref: z.string().max(255), sha })
});
export type MergeRiskPr = z.infer<typeof mergeRiskPrSchema>;
export const mergeRiskFilesSchema = z.array(z.object({
  filename: z.string().min(1).max(4096), status: z.string().max(20), additions: z.number().int().min(0), deletions: z.number().int().min(0),
  previous_filename: z.string().min(1).max(4096).optional()
})).max(MERGE_RISK_FILES_PER_PAGE);
export type MergeRiskPrFile = z.infer<typeof mergeRiskFilesSchema>[number];

const permissions = (kind: MergeRiskOperation["kind"]): Record<string, "read" | "write"> =>
  kind === "merge-risk-check" ? { checks: "write", pull_requests: "read" } : { pull_requests: "read" };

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
  const rendered = renderMergeRiskCheck(operation.result, operation.eligibility, { threshold: operation.threshold });
  const ticket = plannedTicketMessage(operation.ticket as PlannedTicketResult);
  const summary = [
    rendered.summary,
    `**Planned ticket:** ${inline(ticket)}${operation.ticket.url ? ` ([Linear](${operation.ticket.url}))` : ""}`,
    operation.files.truncated ? `**Changed files:** GitHub listed only the first ${operation.files.scored}; the score covers those files and may understate the risk.` : null,
    operation.mode === "enforce"
      ? "Enforce mode is saved for this repository, but nothing merges automatically yet: this check is informational and never blocks a merge."
      : "Shadow mode: this check is informational and never blocks a merge."
  ].filter(Boolean).join("\n\n").slice(0, 65_535);
  return { title: rendered.title, summary, text: rendered.text };
}

function assertConsistent(operation: MergeRiskCheckOperation) {
  if (operation.state !== "completed") return;
  const expected = mergeRiskEligibility({ score: operation.result.score, threshold: operation.threshold, suites: { state: operation.suites }, ticket: operation.ticket, override: false });
  if (expected.eligible !== operation.eligibility.eligible || expected.failedGate !== operation.eligibility.failedGate) throw new Error("merge_risk_eligibility_inconsistent");
}

/**
 * Publishes the check for one pull request head. There is one check per head, keyed by external id: the
 * latest run of that name from this App is updated in place; a completed run is reopened by creating a new
 * one, because GitHub cannot reset a conclusion. The pull request is re-read first, so only its current open
 * head can be published, and an accepted POST whose response was lost is observed, never repeated.
 */
export async function publishMergeRiskCheck(client: GitHubRepositoryClient, appId: string, operation: MergeRiskCheckOperation) {
  assertConsistent(operation);
  const pr = mergeRiskPrSchema.parse(await client.json(`/pulls/${operation.pr}`));
  if (pr.number !== operation.pr || pr.state !== "open" || pr.head.sha !== operation.candidate) throw new Error("merge_risk_pr_not_current");
  const externalId = `merge-risk:v1:${operation.pr}:${operation.candidate}`;
  const listChecks = async () => z.object({ check_runs: z.array(z.object({ id, name: z.string(), external_id: z.string().nullable(),
    status: z.enum(["queued", "in_progress", "completed"]), conclusion: z.string().nullable(), app: z.object({ id }) })).max(100) })
    .parse(await client.json(`/commits/${operation.candidate}/check-runs?check_name=${encodeURIComponent(MERGE_RISK_CHECK)}&app_id=${encodeURIComponent(appId)}&filter=latest&per_page=100`))
    .check_runs.filter(r => r.name === MERGE_RISK_CHECK && r.app.id === Number(appId) && r.external_id === externalId).sort((a, b) => b.id - a.id);
  const latest = (await listChecks())[0];
  const completed = operation.state !== "pending";
  // A run already in progress needs no write to say it is in progress.
  if (!completed && latest && latest.status !== "completed") return { accepted: true };
  // A failure to recompute never replaces a score this head already shows.
  if (operation.state === "unavailable" && latest?.status === "completed") return { accepted: true };
  const create = !latest || (!completed && latest.status === "completed");
  const body = JSON.stringify({ name: MERGE_RISK_CHECK, head_sha: operation.candidate, external_id: externalId,
    status: completed ? "completed" : "in_progress", ...(completed ? { conclusion: "neutral" } : {}), output: mergeRiskCheckOutput(operation) });
  let observed: { id: number; status: string; conclusion: string | null; external_id: string | null } | undefined;
  try {
    const response = await client.read(create ? "/check-runs" : `/check-runs/${latest!.id}`, { method: create ? "POST" : "PATCH", headers: { "Content-Type": "application/json" }, body });
    observed = z.object({ id, status: z.string(), conclusion: z.string().nullable(), external_id: z.string().nullable() }).parse(JSON.parse(new TextDecoder().decode(await boundedBytes(response, 1024 * 1024))));
  } catch (error) {
    if (!create) throw error;
    observed = (await listChecks()).find(r => r.id > (latest?.id ?? 0));
    if (!observed) throw new Error("merge_risk_check_create_unknown");
  }
  if (observed.external_id !== externalId || (completed ? observed.status !== "completed" || observed.conclusion !== "neutral" : observed.status !== "in_progress" || observed.conclusion !== null)) {
    throw new Error("merge_risk_check_state_not_applied");
  }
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
      case "merge-risk-check": return publishMergeRiskCheck(client, config.appId, operation);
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
