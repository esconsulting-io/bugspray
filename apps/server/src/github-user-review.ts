import { z } from "zod";
import { githubUserMerge, type GitHubUserMergeOperation } from "./github-user-merge.js";
import type { GitHubMergeContext, GitHubMergeResult } from "../../shared/github-pull-request.js";
import { EDITABLE_GITHUB_PR_STATES, type EditableGitHubPrState, type GitHubPrStateChange, githubPullRequestIdentity, GITHUB_REVIEW_BODY_MAX_LENGTH, type GitHubReviewSubmission } from "../../shared/github-pull-request.js";
import { boundedBytes } from "./github-actions-artifact.js";
import { lookupGitHubRepository, type GitHubAppConfig } from "./github-app.js";
import { HttpError } from "./validation.js";

/** GitHub requires text for comments and change requests; approval text is optional. */
export const reviewSubmissionSchema = z.object({ event: z.enum(["COMMENT", "APPROVE", "REQUEST_CHANGES"]), body: z.string().max(GITHUB_REVIEW_BODY_MAX_LENGTH) }).strict()
  .refine(review => review.event === "APPROVE" || review.body.trim().length > 0, "A comment is required for Comment or Request changes.");
export const githubReviewTargetSchema = z.object({ installationId: z.number().int().positive(), token: z.string().min(1).max(2000), url: z.string().url().max(2048), login: z.string().min(1).max(100) });
export const stateChangeFields = { expectedState: z.enum(EDITABLE_GITHUB_PR_STATES), state: z.enum(EDITABLE_GITHUB_PR_STATES) };
type GitHubReviewTarget = z.infer<typeof githubReviewTargetSchema>;
export type GitHubReviewOperation = { kind: "config"; flow?: { state: string; challenge: string } }
  | { kind: "exchange"; code: string; verifier: string; redirectUri: string; flowState?: string }
  | { kind: "user"; token: string } | ({ kind: "context" } & GitHubReviewTarget)
  | ({ kind: "state"; sha: string } & GitHubPrStateChange & GitHubReviewTarget)
  | ({ kind: "submit"; sha: string; review: GitHubReviewSubmission } & GitHubReviewTarget)
  | (GitHubUserMergeOperation & GitHubReviewTarget);
export type GitHubReviewResult = { state?: EditableGitHubPrState; clientId?: string; brokerFlow?: { state: string; redirectUri: string }; token?: string; expiresIn?: number; login?: string; reviewUrl?: string; headSha?: string; isAuthor?: boolean; mergeContext?: GitHubMergeContext; mergeResult?: GitHubMergeResult };

/** Reject malformed caller input without logging OAuth codes or personal tokens in validation details. */
export function parseReviewInput<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new HttpError(400, "Invalid GitHub review request.");
  return result.data;
}

/** User credentials never become installation credentials; GitHub enforces the user's repository permissions. */
export async function githubUserReview(config: { clientId: string; clientSecret: string; apiUrl: string; app?: GitHubAppConfig | null }, operation: GitHubReviewOperation): Promise<GitHubReviewResult> {
  if (!config.clientId || !config.clientSecret) throw new HttpError(409, "Personal GitHub authorization is not configured for this deployment.");
  if (operation.kind === "config") return { clientId: config.clientId };
  async function request(url: string, token?: string, body?: unknown, method?: "GET" | "POST" | "PUT") {
    const response = await fetch(url, { method: method ?? (body ? "POST" : "GET"), redirect: "error", signal: AbortSignal.timeout(30_000),
      headers: { Accept: url === "https://github.com/login/oauth/access_token" ? "application/json" : "application/vnd.github+json", "X-GitHub-Api-Version": "2026-03-10", "User-Agent": "Bugspray", ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { "Content-Type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}) });
    const value: unknown = JSON.parse(new TextDecoder().decode(await boundedBytes(response, 128 * 1024)));
    // A revoked GitHub token does not mean the user's Bugspray session is invalid.
    if (!response.ok && !(url.endsWith("/merge-async") && response.status === 409)) {
      const failure = z.object({ message: z.string().max(8000) }).safeParse(value);
      throw new HttpError(response.status === 403 ? 403 : 409, response.status === 401 ? "Reconnect your GitHub account." : failure.success ? `GitHub: ${failure.data.message}` : "GitHub refused this action. Check your account permissions and the PR’s requirements.");
    }
    return value;
  }
  if (operation.kind === "exchange") {
    const result = z.object({ access_token: z.string().min(1).max(2000), expires_in: z.number().positive().optional() }).safeParse(await request("https://github.com/login/oauth/access_token", undefined,
      { client_id: config.clientId, client_secret: config.clientSecret, code: operation.code, code_verifier: operation.verifier, redirect_uri: operation.redirectUri }));
    if (!result.success) throw new HttpError(401, "GitHub authorization failed. Connect your account again.");
    return { token: result.data.access_token, expiresIn: Math.min(result.data.expires_in ?? 3600, 3600) };
  }
  const user = z.object({ login: z.string().min(1).max(100) }).parse(await request(`${config.apiUrl}/user`, operation.token));
  if (operation.kind === "user") return user;
  if (user.login !== operation.login) throw new HttpError(409, "The GitHub reviewer changed. Reconnect your account.");
  const identity = githubPullRequestIdentity(operation.url);
  if (!identity) throw new HttpError(400, "Invalid linked GitHub pull request.");
  if (!config.app) throw new HttpError(409, "Connect the GitHub installation before managing a PR.");
  const repository = await lookupGitHubRepository(config.app, operation.installationId, identity.repository);
  const base = `${config.apiUrl}/repos/${identity.repository}/pulls/${identity.number}`;
  if (operation.kind === "merge-context" || operation.kind === "merge") return githubUserMerge({ request, apiUrl: config.apiUrl, base, repository: identity.repository, number: identity.number, token: operation.token, login: user.login, operation });
  if (operation.kind === "state") {
    const schema = z.object({
      number: z.literal(identity.number), node_id: z.string().min(1), merged: z.boolean(), draft: z.boolean(),
      state: z.enum(["open", "closed"]), head: z.object({ sha: z.string() }), base: z.object({ repo: z.object({ id: z.literal(repository.id) }) })
    });
    return changeState(operation, async () => schema.parse(await request(base, operation.token)),
      (query, id) => request(config.apiUrl + "/graphql", operation.token, { query, variables: { id } }));
  }
  const pr = z.object({ state: z.string(), draft: z.boolean(), head: z.object({ sha: z.string() }), user: z.object({ login: z.string() }) }).parse(await request(base, operation.token));
  if (pr.state !== "open" || pr.draft) throw new HttpError(409, "Reviews require an open PR that is ready for review.");
  const isAuthor = pr.user.login.toLowerCase() === user.login.toLowerCase();
  if (operation.kind === "context") return { login: user.login, headSha: pr.head.sha, isAuthor };
  const submission = parseReviewInput(reviewSubmissionSchema, operation.review);
  if (isAuthor && submission.event !== "COMMENT") throw new HttpError(409, "Pull request authors can only leave a comment on their own PR.");
  if (pr.head.sha !== operation.sha) throw new HttpError(409, "The PR commit changed. Refresh before reviewing.");
  const states = { COMMENT: "COMMENTED", APPROVE: "APPROVED", REQUEST_CHANGES: "CHANGES_REQUESTED" } as const;
  const review = z.object({ state: z.literal(states[submission.event]), commit_id: z.literal(operation.sha), user: z.object({ login: z.literal(user.login) }), html_url: z.string().url() })
    .parse(await request(`${base}/reviews`, operation.token, { ...submission, commit_id: operation.sha }));
  return { login: user.login, reviewUrl: review.html_url };
}

/** Every read and mutation uses the same verified user, including the second step of a reopen. */
async function changeState({ sha: candidate, expectedState, state: desiredState }: GitHubPrStateChange & { sha: string },
  read: () => Promise<{ node_id: string; merged: boolean; draft: boolean; state: string; head: { sha: string } }>,
  mutate: (query: string, id: string) => Promise<unknown>) {
  const details = await read();
  function changed(): never { throw new HttpError(409, "The PR status changed. Refresh before trying again."); }
  const stage = (pr: typeof details) => pr.merged ? "merged" : pr.state === "closed" ? "closed" : pr.draft ? "draft" : "open";
  if (details.merged) throw new HttpError(409, "Merged pull requests cannot change status.");
  if (details.head.sha !== candidate) throw new HttpError(409, "The PR commit changed. Refresh before continuing.");
  let current = stage(details);
  if (current === desiredState) return { state: desiredState };
  if (current !== expectedState) changed();

  async function change(mutation: "closePullRequest" | "reopenPullRequest" | "convertPullRequestToDraft" | "markPullRequestReadyForReview") {
    const latest = await read();
    if (latest.node_id !== details.node_id) changed();
    if (latest.merged) throw new HttpError(409, "Merged pull requests cannot change status.");
    if (latest.head.sha !== candidate) throw new HttpError(409, "The PR commit changed. Refresh before continuing.");
    if (stage(latest) !== current) changed();
    const result = await mutate(`mutation($id: ID!) { change: ${mutation}(input: { pullRequestId: $id }) { pullRequest { id state isDraft headRefOid } } }`, details.node_id);
    const response = z.object({ data: z.unknown().optional(), errors: z.array(z.object({ type: z.string().optional() })).optional() }).parse(result);
    if (response.errors?.some(error => error.type === "FORBIDDEN")) throw new HttpError(403, "GitHub denied the status change. Check your account and app permissions.");
    if (response.errors?.length) throw new HttpError(409, "GitHub refused the status change. Refresh the PR before trying again.");
    const parsed = z.object({ change: z.object({ pullRequest: z.object({ id: z.literal(details.node_id), state: z.enum(["OPEN", "CLOSED", "MERGED"]), isDraft: z.boolean(), headRefOid: z.literal(candidate) }) }) }).safeParse(response.data);
    if (!parsed.success) changed();
    const pr = parsed.data!.change.pullRequest;
    if (pr.state === "MERGED") throw new HttpError(409, "Merged pull requests cannot change status.");
    current = pr.state === "CLOSED" ? "closed" : pr.isDraft ? "draft" : "open";
  }
  // Reopening preserves the old draft flag; a second operation may be needed. Callers refresh even on failure.
  if (current === "closed" && desiredState !== "closed") await change("reopenPullRequest");
  if (current !== desiredState) await change(desiredState === "closed" ? "closePullRequest" : desiredState === "draft" ? "convertPullRequestToDraft" : "markPullRequestReadyForReview");
  if (current !== desiredState) changed();
  return { state: desiredState };
}
