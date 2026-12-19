import { z } from "zod";
import { GITHUB_MERGE_METHODS, type GitHubMergeContext, type GitHubMergeResult } from "../../shared/github-pull-request.js";
import { HttpError } from "./validation.js";

export const mergeSubmissionSchema = z.object({ expectedHeadSha: z.string().regex(/^[a-f0-9]{40}$/), expectedPullRequestUrl: z.string().url().max(2048), reviewer: z.string().min(1).max(100), method: z.enum(GITHUB_MERGE_METHODS), bypassRules: z.boolean() }).strict();
export const mergeRequestIdSchema = z.string().uuid();
export type GitHubUserMergeOperation = { kind: "merge-context"; requestId?: string } | { kind: "merge"; sha: string; method: (typeof GITHUB_MERGE_METHODS)[number]; bypassRules: boolean };
export type GitHubUserRequest = (url: string, token?: string, body?: unknown, method?: "GET" | "POST" | "PUT") => Promise<unknown>;
const resultSchema = z.object({ status: z.enum(["pending", "merged", "enqueued", "failed"]), details: z.object({ uuid: mergeRequestIdSchema.optional(), message: z.string().max(8000).optional() }) });

/** Merge as the human, with GitHub owning branch rules, overrides, methods, and merge queues. */
export async function githubUserMerge({ request, apiUrl, base, repository, number, token, login, operation }: {
  request: GitHubUserRequest; apiUrl: string; base: string; repository: string; number: number; token: string; login: string; operation: GitHubUserMergeOperation;
}): Promise<{ mergeContext?: GitHubMergeContext; mergeResult?: GitHubMergeResult }> {
  const repo = z.object({ permissions: z.object({ push: z.boolean() }), allow_merge_commit: z.boolean(), allow_squash_merge: z.boolean(), allow_rebase_merge: z.boolean() }).parse(await request(`${apiUrl}/repos/${repository}`, token));
  const [owner, name] = repository.split("/");
  const response = z.object({ data: z.object({ repository: z.object({ pullRequest: z.object({ headRefOid: z.string().regex(/^[a-f0-9]{40}$/), state: z.enum(["OPEN", "CLOSED", "MERGED"]), isDraft: z.boolean(), mergeable: z.enum(["MERGEABLE", "CONFLICTING", "UNKNOWN"]), mergeStateStatus: z.string(), viewerCanMergeAsAdmin: z.boolean(), mergeQueueEntry: z.object({ id: z.string() }).nullable() }) }) }).nullish(), errors: z.array(z.unknown()).optional() })
    .parse(await request(`${apiUrl}/graphql`, token, { query: `query PersonalMerge($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){headRefOid state isDraft mergeable mergeStateStatus viewerCanMergeAsAdmin mergeQueueEntry{id}}}}`, variables: { owner, name, number } }));
  if (response.errors?.length || !response.data) throw new HttpError(409, "GitHub could not report your merge permissions. Try refreshing.");
  const pr = response.data.repository.pullRequest;
  const methods = GITHUB_MERGE_METHODS.filter(method => method === "merge" ? repo.allow_merge_commit : method === "squash" ? repo.allow_squash_merge : repo.allow_rebase_merge);
  const writable = repo.permissions.push || pr.viewerCanMergeAsAdmin;
  // Do not reproduce branch protection policy here: GitHub validates the human's actual request.
  const canMerge = writable && (["CLEAN", "HAS_HOOKS", "UNSTABLE"].includes(pr.mergeStateStatus) || pr.viewerCanMergeAsAdmin) && methods.length > 0 && pr.state === "OPEN" && !pr.isDraft && pr.mergeable !== "CONFLICTING" && pr.mergeable !== "UNKNOWN" && !pr.mergeQueueEntry;
  let reason = !writable ? "Your GitHub account does not have permission to merge this PR." : !methods.length ? "This repository has no enabled merge methods."
    : pr.mergeQueueEntry ? "This PR is in GitHub’s merge queue." : pr.state !== "OPEN" ? "This PR is closed or merged." : pr.isDraft ? "Mark this PR ready for review before merging."
    : pr.mergeable === "CONFLICTING" ? "Resolve merge conflicts before merging." : pr.mergeable === "UNKNOWN" ? "GitHub is calculating mergeability."
    : ["CLEAN", "HAS_HOOKS"].includes(pr.mergeStateStatus) ? null : "GitHub will check required reviews, checks, and branch rules when you merge.";
  let mergeResult: GitHubMergeResult | undefined;
  if (operation.kind === "merge-context" && operation.requestId) {
    const result = resultSchema.parse(await request(`${base}/merge-async/${mergeRequestIdSchema.parse(operation.requestId)}`, token));
    mergeResult = { status: result.status, ...(result.details.uuid ? { requestId: result.details.uuid } : {}), message: result.details.message };
    if (result.status === "failed") reason = result.details.message || "GitHub refused the merge. Check the PR’s requirements.";
  }
  if (operation.kind === "merge-context") return { mergeContext: { login, headSha: pr.headRefOid, canMerge, canBypass: pr.viewerCanMergeAsAdmin, methods, reason, queued: Boolean(pr.mergeQueueEntry) }, ...(mergeResult ? { mergeResult } : {}) };
  if (pr.headRefOid !== operation.sha) throw new HttpError(409, "The PR commit changed. Refresh and confirm the current commit before merging.");
  if (pr.state === "MERGED") return { mergeResult: { status: "merged" } };
  if (operation.bypassRules && !pr.viewerCanMergeAsAdmin) throw new HttpError(403, "Your GitHub account cannot override this PR’s branch rules.");
  if (!canMerge) throw new HttpError(409, reason || "GitHub is blocking this merge.");
  if (!methods.includes(operation.method)) throw new HttpError(409, "This merge method is no longer enabled in the repository.");
  const result = resultSchema.parse(await request(`${base}/merge-async`, token, { sha: operation.sha, merge_method: operation.method, merge_action: "default", bypass_rules: operation.bypassRules }, "PUT"));
  if (result.status === "pending" && !result.details.uuid) throw new HttpError(502, "GitHub did not identify the pending merge request. Refresh the PR on GitHub.");
  return { mergeResult: { status: result.status, ...(result.details.uuid ? { requestId: result.details.uuid } : {}), message: result.details.message } };
}
