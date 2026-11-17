import { z } from "zod";
import type { GitHubAppConfig, GitHubRepositoryRef } from "./github-app.js";
import { actionsId as id, githubRepositoryClient, listAppCheckRuns, neutralCheckApplied, writeCheckRun, type GitHubRepositoryClient } from "./github-suite-actions.js";
import { mergeRiskPrSchema } from "./merge-risk-github.js";
import { failureCode } from "./automatic-pr-evidence.js";

// GitHub side of the "Bugspray / AI review" check: a second-opinion model review of a pull request's diff,
// published beside "Bugspray / merge risk". The same publish runs directly (self-hosted, with the App key)
// and inside the integration broker, which decides which tenant and repository may use it.
//
// The tenant supplies the check's output (title, summary, text, annotations) and nothing else: the check
// name, the conclusion and the external id are fixed here. Every completed run concludes `neutral`, so the
// AI review can never pass or fail a pull request by itself.

export const AI_REVIEW_CHECK = "Bugspray / AI review";
/** GitHub accepts at most 50 annotations per check-run request; further ones are appended by PATCH. */
export const AI_REVIEW_ANNOTATION_BATCH = 50;
export const AI_REVIEW_ANNOTATIONS_MAX = 200;
/** GitHub's limits on check output: title, summary and text characters, and one annotation message's bytes. */
export const AI_REVIEW_LIMITS = { title: 255, summary: 65_535, text: 65_535, annotationTitle: 255, messageBytes: 64 * 1024, path: 4096 };
/** The broker reads at most this much of an AI review request; the publisher fits the operation inside it. */
export const AI_REVIEW_REQUEST_MAX_BYTES = 512 * 1024;
/** Room left in the request for the broker envelope (installation and repository) around the operation. */
const ENVELOPE_BYTES = 2 * 1024;
/** The most an AI review publish may take, end to end. */
export const AI_REVIEW_BUDGET_MS = 20_000;

const sha = z.string().regex(/^[a-f0-9]{40}$/);
// One line of printable text; and markdown, which may span lines but carries no other control characters.
const line = (max: number) => z.string().min(1).max(max).regex(/^[^\u0000-\u001f\u007f]+$/);
const markdown = (max: number) => z.string().max(max).regex(/^[^\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]*$/);
const utf8Bytes = (value: string) => new TextEncoder().encode(value).length;
// A repository-relative file path: no leading slash, no empty, `.` or `..` segment, no backslash or control character.
const repositoryPath = z.string().min(1).max(AI_REVIEW_LIMITS.path)
  .refine(path => !/[\u0000-\u001f\u007f\\]/.test(path) && path.split("/").every(segment => segment !== "" && segment !== "." && segment !== ".."), "A repository-relative path is required.");
const lineNumber = z.number().int().min(1).max(10_000_000);

export const aiReviewAnnotationSchema = z.object({
  path: repositoryPath, start_line: lineNumber, end_line: lineNumber,
  annotation_level: z.enum(["failure", "warning", "notice"]),
  title: line(AI_REVIEW_LIMITS.annotationTitle).optional(),
  message: z.string().min(1).refine(message => utf8Bytes(message) <= AI_REVIEW_LIMITS.messageBytes, "The message exceeds GitHub's 64 KB limit.")
}).strict().refine(a => a.end_line >= a.start_line, "end_line must not precede start_line.");
export type AiReviewAnnotation = z.infer<typeof aiReviewAnnotationSchema>;

/** The check output a tenant may publish: what the engine's renderAiReviewCheck produces. */
export const aiReviewOutputSchema = z.object({
  title: line(AI_REVIEW_LIMITS.title),
  summary: markdown(AI_REVIEW_LIMITS.summary).min(1),
  text: markdown(AI_REVIEW_LIMITS.text).optional(),
  annotations: z.array(aiReviewAnnotationSchema).max(AI_REVIEW_ANNOTATIONS_MAX)
}).strict();
export type AiReviewRendered = z.infer<typeof aiReviewOutputSchema>;

const target = { pullNumber: id, headSha: sha };
/** One publish of the check for a pull request head. No name, conclusion, external id or link: the broker fixes those. */
export const aiReviewOperationSchema = z.discriminatedUnion("status", [
  z.object({ ...target, status: z.literal("in_progress") }).strict(),
  z.object({ ...target, status: z.literal("completed"), output: aiReviewOutputSchema }).strict()
]);
export type AiReviewOperation = z.infer<typeof aiReviewOperationSchema>;
export type AiReviewActions = (operation: AiReviewOperation, signal: AbortSignal) => Promise<unknown>;
export const aiReviewPublishedSchema = z.object({ accepted: z.literal(true), checkRunId: id, annotations: z.number().int().min(0).max(AI_REVIEW_ANNOTATIONS_MAX) }).strict();
export type AiReviewPublished = z.infer<typeof aiReviewPublishedSchema>;

const IN_PROGRESS_OUTPUT = {
  title: "AI review in progress",
  summary: "Bugspray is reviewing this commit's diff with a second-opinion model. This check is informational and never blocks a merge."
};

/** Splits annotations into GitHub's per-request batches; there is always a first batch, possibly empty. */
export function annotationBatches(annotations: AiReviewAnnotation[]): AiReviewAnnotation[][] {
  const batches: AiReviewAnnotation[][] = [];
  for (let start = 0; start < annotations.length; start += AI_REVIEW_ANNOTATION_BATCH) batches.push(annotations.slice(start, start + AI_REVIEW_ANNOTATION_BATCH));
  return batches.length ? batches : [[]];
}

/**
 * Publishes the check for one pull request head. There is one run per head (external id
 * `ai-review:v1:<sha>`): `in_progress` creates it, or leaves a run already in progress alone; `completed`
 * completes that run in place. A run already completed is replaced by a new one, because GitHub can neither
 * reset a conclusion nor remove annotations, and shows only the latest run of a name per commit. The first
 * write carries the first 50 annotations and each further 50 is appended by PATCH. The pull request is
 * re-read first, so only its current open head can be published, and an accepted POST whose response was
 * lost is observed, never repeated.
 */
export async function publishAiReviewCheck(client: GitHubRepositoryClient, appId: string, operation: AiReviewOperation): Promise<AiReviewPublished> {
  const pr = mergeRiskPrSchema.parse(await client.json(`/pulls/${operation.pullNumber}`));
  if (pr.number !== operation.pullNumber || pr.state !== "open" || pr.head.sha !== operation.headSha) throw new Error("ai_review_pr_not_current");
  const externalId = `ai-review:v1:${operation.headSha}`;
  const listChecks = () => listAppCheckRuns(client, appId, operation.headSha, AI_REVIEW_CHECK, externalId);
  const latest = (await listChecks())[0];
  const open = latest && latest.status !== "completed" ? latest : undefined;
  const completed = operation.status === "completed";
  // A run already in progress needs no write to say it is in progress.
  if (!completed && open) return { accepted: true, checkRunId: open.id, annotations: 0 };
  const output = completed ? { title: operation.output.title, summary: operation.output.summary, ...(operation.output.text ? { text: operation.output.text } : {}) } : IN_PROGRESS_OUTPUT;
  const [firstBatch, ...rest] = completed ? annotationBatches(operation.output.annotations) : [[]];
  const body = JSON.stringify({ name: AI_REVIEW_CHECK, head_sha: operation.headSha, external_id: externalId,
    status: completed ? "completed" : "in_progress", ...(completed ? { conclusion: "neutral" } : {}),
    output: { ...output, ...(firstBatch.length ? { annotations: firstBatch } : {}) } });
  const observed = await writeCheckRun(client, open?.id, body, async () => (await listChecks()).find(r => r.id > (latest?.id ?? 0)), "ai_review_check_create_unknown");
  if (!neutralCheckApplied(observed, externalId, completed)) throw new Error("ai_review_check_state_not_applied");
  for (const batch of rest) {
    // GitHub appends the annotations of each update; title and summary are required on every output.
    const appended = await writeCheckRun(client, observed.id, JSON.stringify({ output: { ...output, annotations: batch } }), async () => undefined, "ai_review_check_update_unknown");
    if (!neutralCheckApplied(appended, externalId, true)) throw new Error("ai_review_check_state_not_applied");
  }
  return { accepted: true, checkRunId: observed.id, annotations: completed ? operation.output.annotations.length : 0 };
}

/** AI review publishes for one repository, with a token scoped to it (checks write, pull requests read). Which repository is the caller's decision. */
export function directAiReviewActions(config: GitHubAppConfig, installationId: number, repository: GitHubRepositoryRef): AiReviewActions {
  return async (raw, signal) => {
    const operation = aiReviewOperationSchema.parse(raw);
    const client = await githubRepositoryClient(config, installationId, repository, { checks: "write", pull_requests: "read" }, signal);
    return publishAiReviewCheck(client, config.appId, operation);
  };
}

const operationBytes = (operation: AiReviewOperation) => utf8Bytes(JSON.stringify({ operation }));

/**
 * Fits a completed publish inside the broker's request limit: the text goes first, then annotations from
 * the end, then the summary is cut. Usually a no-op; `trimmed` says whether anything was dropped.
 */
export function fitAiReviewOperation(operation: AiReviewOperation, maxBytes = AI_REVIEW_REQUEST_MAX_BYTES - ENVELOPE_BYTES): { operation: AiReviewOperation; trimmed: boolean } {
  if (operation.status !== "completed" || operationBytes(operation) <= maxBytes) return { operation, trimmed: false };
  const { text: _text, ...output } = operation.output;
  const fitted = { ...operation, output: { ...output, annotations: [...output.annotations] } };
  while (fitted.output.annotations.length && operationBytes(fitted) > maxBytes) fitted.output.annotations.pop();
  const over = operationBytes(fitted) - maxBytes;
  if (over > 0) {
    // Each code point dropped saves at least one byte and the ellipsis costs three; whole code points keep it valid UTF-16.
    const chars = Array.from(fitted.output.summary);
    fitted.output.summary = `${chars.slice(0, Math.max(1, chars.length - over - 3)).join("")}…`;
  }
  return { operation: fitted, trimmed: true };
}

export type AiReviewPr = { number: number; headSha: string };
export type AiReviewPublishOutcome = { ok: true; checkRunId: number; annotations: number; trimmed: boolean } | { ok: false; cause: string };
export type AiReviewPublisher = {
  /** Opens (or keeps) the head's run in progress while the review runs. */
  publishInProgress(pr: AiReviewPr): Promise<AiReviewPublishOutcome>;
  /** Completes the head's run, neutral, with the rendered review. */
  publishResult(pr: AiReviewPr, rendered: AiReviewRendered): Promise<AiReviewPublishOutcome>;
};

/**
 * The tenant side of the check. It is informational and must never break or delay the PR gate, so nothing
 * here throws: each publish runs under one time budget and every failure comes back as a stable cause code
 * (and is logged), for the caller to record.
 */
export function createAiReviewPublisher(options: { actions: AiReviewActions; budgetMs?: number }): AiReviewPublisher {
  async function publish(raw: unknown): Promise<AiReviewPublishOutcome> {
    const parsed = aiReviewOperationSchema.safeParse(raw);
    if (!parsed.success) return failed(raw, "ai_review_operation_invalid");
    const { operation, trimmed } = fitAiReviewOperation(parsed.data);
    try {
      const published = aiReviewPublishedSchema.parse(await options.actions(operation, AbortSignal.timeout(options.budgetMs ?? AI_REVIEW_BUDGET_MS)));
      return { ok: true, checkRunId: published.checkRunId, annotations: published.annotations, trimmed };
    } catch (error) {
      return failed(raw, failureCode(error));
    }
  }
  function failed(raw: unknown, cause: string): AiReviewPublishOutcome {
    const { pullNumber: pr, status } = (raw ?? {}) as { pullNumber?: unknown; status?: unknown };
    console.warn("AI review check not published", { kind: "ai_review_publish_failed", pr, status, cause });
    return { ok: false, cause };
  }
  return {
    publishInProgress: pr => publish({ pullNumber: pr.number, headSha: pr.headSha, status: "in_progress" }),
    publishResult: (pr, rendered) => publish({ pullNumber: pr.number, headSha: pr.headSha, status: "completed", output: rendered })
  };
}
