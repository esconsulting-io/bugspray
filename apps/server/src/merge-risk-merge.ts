import { githubPullRequestIdentity, type EditableGitHubPrState, type GitHubPrStateChange } from "../../shared/github-pull-request.js";
import type { LinkedPullRequestReadiness, PullRequestChecks, PullRequestCheckDetails, PullRequestDiff } from "../../shared/types.js";
import { z } from "zod";
import { DEFAULT_CHANGED_FILE_RULES } from "./changed-file-taxonomy.js";
import { AUTOMATIC_PR_CHECK } from "../../shared/automatic-pr.js";
import { createInstallationToken, lookupGitHubRepository, type GitHubAppConfig, type GitHubRepositoryRef } from "./github-app.js";
import { boundedBytes } from "./github-actions-artifact.js";
import { RECORDS_CI_LEAF_MS } from "./records-ci-timing.js";
import { MERGE_RISK_CHECK } from "./merge-risk-github.js";
import { AUTO_MERGE_PERMISSION_MISSING, AUTO_MERGE_REQUIRES_BRANCH_PROTECTION, GITHUB_USER_LOGIN, parseMergeRiskMarker } from "./merge-risk-marker.js";

// The merge step of the "Bugspray / merge risk" check, and the human override that bypasses its threshold
// gate. It is its own set of operations, with its own broker route, so the reading and publishing
// operations in merge-risk-github.ts keep their minimal permissions: only `auto-merge` and
// `auto-merge-disable` ask for a token with contents and pull requests write.
//
// Trust boundary. The tenant decides that a head is eligible (ticket, suites, score, override) and publishes
// that decision in the merge-risk check; the broker then runs `auto-merge`. The broker does not take the
// tenant's word for anything. Before it merges it re-reads from GitHub, with its own token:
//   - the pull request: open, not a draft, based on the repository's default branch, not from a fork, and
//     its head still the candidate;
//   - the latest "Bugspray / merge risk" check run from this App on that head: completed, neutral, bound to
//     this pull request and head by its external id, and carrying the eligibility marker
//     (merge-risk-marker.ts) for enforce mode with eligible=true; when the marker names a human override,
//     the override is verified again here;
//   - the latest "Bugspray / registered suites" check run from this App on that head: bound to this pull
//     request and head, concluded success.
// It cannot verify the Linear ticket or the score arithmetic: those inputs live in the tenant. Its guarantee
// is therefore "only a head this App has already published as eligible in enforce mode and suites-green" --
// a tenant can make Bugspray merge nothing that Bugspray's own checks do not already show as mergeable.
//
// Mechanism. By default Bugspray enables GitHub's native auto-merge (squash, bound to the head with
// expectedHeadOid), so GitHub merges only once branch protection is satisfied. When the repository does not
// allow auto-merge, or the pull request is not in a state auto-merge accepts (for example it is already
// mergeable, "clean"), it may fall back to the REST merge endpoint with `sha` = candidate, so a different
// commit can never be merged. A pull request already merged, or with auto-merge already enabled, is left
// alone: Bugspray never merges twice.
//
// The merge-risk check completes when the registered suites settle, not when all of the repository's CI
// does, so the REST fallback must never get around that CI. It merges only when the base branch requires
// status checks and GitHub reports the pull request `clean` (every required check passed, nothing blocking).
// Required checks are read with endpoints the App's existing permissions cover (metadata/contents read):
// `GET /branches/{base}` for classic branch protection (its `protection.required_status_checks`), and
// `GET /rules/branches/{base}` for rulesets (a `required_status_checks` rule). The dedicated
// `/branches/{base}/protection` endpoints need Administration read, which the App does not hold. With no
// required checks it fails closed with `auto_merge_requires_branch_protection`; anything but `clean` (after
// one re-read of GitHub's lazily computed `unknown`) fails with `auto_merge_not_mergeable`.
//
// GitHub keeps native auto-merge enabled when a collaborator pushes a new commit, so a head Bugspray did
// not score could merge. `auto-merge-disable` closes that gap: the tenant calls it when a new head starts
// (and when a head is not eligible), and it disables auto-merge only when this App enabled it.
//
// Both write operations need the App's `contents: write` permission, which an org owner must grant. Until
// then the token request fails, and that and every other GitHub permission refusal become the one stable
// code `auto_merge_permission_missing`.

const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const sha = z.string().regex(/^[a-f0-9]{40}$/);

export const mergeRiskMergeOperationSchema = z.discriminatedUnion("kind", [
  // Whether a write-permission human approved exactly this head. Read-only.
  z.object({ kind: z.literal("override"), pr: id, candidate: sha }).strict(),
  // Re-verify the head from GitHub, then enable auto-merge or merge it.
  z.object({ kind: z.literal("auto-merge"), pr: id, candidate: sha }).strict(),
  // Disable auto-merge this App enabled earlier, because the head moved or is no longer eligible.
  z.object({ kind: z.literal("auto-merge-disable"), pr: id }).strict()
]);
export type MergeRiskMergeOperation = z.infer<typeof mergeRiskMergeOperationSchema>;
export type MergeRiskMergeActions = (operation: MergeRiskMergeOperation, signal: AbortSignal) => Promise<unknown>;

export const mergeRiskOverrideResultSchema = z.object({ login: z.string().regex(GITHUB_USER_LOGIN).nullable() }).strict();
export const mergeRiskAutoMergeResultSchema = z.object({ status: z.enum(["enabled", "already_enabled", "merged", "already_merged"]), mechanism: z.enum(["auto_merge", "merge", "none"]) }).strict();
export const mergeRiskDisableResultSchema = z.object({ status: z.enum(["disabled", "not_enabled", "not_ours"]) }).strict();
export type MergeRiskAutoMergeResult = z.infer<typeof mergeRiskAutoMergeResultSchema>;

export const mergeRiskMergePermissions = (kind: MergeRiskMergeOperation["kind"]): Record<string, "read" | "write"> =>
  kind === "override" ? { pull_requests: "read" }
    : kind === "auto-merge" ? { contents: "write", pull_requests: "write", checks: "read" }
      : { contents: "write", pull_requests: "write" };

/** Most reviews read when looking for an override, and most collaborator permission lookups. */
export const OVERRIDE_REVIEW_PAGES = 5;
export const OVERRIDE_PERMISSION_LOOKUPS = 10;
/** How long to wait before re-reading a mergeable_state GitHub has not computed yet. */
export const MERGEABLE_STATE_RETRY_MS = 1_000;
const OVERRIDE_PERMISSIONS = new Set(["admin", "maintain", "write"]);

const prSchema = z.object({
  number: id, node_id: z.string().min(1).max(200), state: z.enum(["open", "closed"]), draft: z.boolean().optional(), merged: z.boolean().optional(),
  head: z.object({ sha, repo: z.object({ id }).nullable() }),
  base: z.object({ ref: z.string().min(1).max(255), repo: z.object({ id }) }),
  auto_merge: z.object({ enabled_by: z.object({ login: z.string(), type: z.string() }).nullable().optional() }).nullable().optional(),
  mergeable_state: z.string().max(40).nullable().optional()
});
const branchSchema = z.object({ protection: z.object({ enabled: z.boolean().optional(), required_status_checks: z.object({
  enforcement_level: z.string().optional(), contexts: z.array(z.string()).optional(), checks: z.array(z.object({ context: z.string() })).optional()
}).nullable().optional() }).nullable().optional() });
const branchRulesSchema = z.array(z.object({ type: z.string(), parameters: z.object({
  required_status_checks: z.array(z.object({ context: z.string() })).optional() }).optional() })).max(500);
const reviewsSchema = z.array(z.object({
  id, state: z.string().max(40), commit_id: z.string().nullable().optional(),
  user: z.object({ login: z.string().max(60), type: z.string().max(40) }).nullable()
})).max(100);
const checkRunsSchema = z.object({ check_runs: z.array(z.object({
  id, name: z.string(), external_id: z.string().nullable(), status: z.string(), conclusion: z.string().nullable(), app: z.object({ id }).nullable(),
  output: z.object({ text: z.string().nullable().optional() }).optional()
})).max(100) });

class MergeRiskMergeError extends Error {}
const fail = (code: string): never => { throw new MergeRiskMergeError(code); };

type MergeClient = Awaited<ReturnType<typeof mergeClient>>;
async function mergeClient(config: GitHubAppConfig, installationId: number, repository: GitHubRepositoryRef, permissions: Record<string, "read" | "write">, signal: AbortSignal) {
  let token: string;
  try { token = await createInstallationToken(config, installationId, { repositoryId: repository.id, permissions }); }
  catch (error) {
    // GitHub answers a token request for permissions the installation was not granted with 422.
    const status = (error as { httpStatus?: unknown }).httpStatus;
    if (permissions.contents === "write" && (status === 422 || status === 403)) fail(AUTO_MERGE_PERMISSION_MISSING);
    throw error;
  }
  const request = (url: string, init?: RequestInit) => fetch(url, { ...init, signal: AbortSignal.any([signal, AbortSignal.timeout(RECORDS_CI_LEAF_MS)]), redirect: "manual",
    headers: { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "Bugspray-Merge-Risk", Authorization: `Bearer ${token}`, ...init?.headers } });
  const decode = async (response: Response) => JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await boundedBytes(response, 1024 * 1024))) as unknown;
  /** A repository-relative REST call. Returns the status and the parsed body, whatever the status. */
  async function rest(path: string, init?: RequestInit) {
    const response = await request(`${config.apiUrl}/repos/${repository.fullName}${path}`, init);
    return { status: response.status, body: await decode(response).catch(() => null) };
  }
  async function json(path: string) {
    const { status, body } = await rest(path);
    if (status < 200 || status >= 300) fail(status === 403 && permissions.contents === "write" ? AUTO_MERGE_PERMISSION_MISSING : `merge_risk_github_http_${status}`);
    return body;
  }
  async function graphql(query: string, variables: Record<string, unknown>) {
    const response = await request(`${config.apiUrl}/graphql`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ query, variables }) });
    const body = await decode(response).catch(() => null) as { data?: unknown; errors?: { type?: string; message?: string }[] } | null;
    return { status: response.status, data: body?.data ?? null, errors: Array.isArray(body?.errors) ? body.errors : [] };
  }
  return { rest, json, graphql };
}

/**
 * The login of a human with write, maintain or admin permission whose latest review approves exactly
 * `candidate`, or null. A user's latest approving, change-requesting or dismissed review is their verdict;
 * approvals of an older commit, bot reviews and read-only or triage users never count.
 */
export async function findMergeRiskOverride(client: Pick<MergeClient, "json">, pr: number, candidate: string): Promise<string | null> {
  const verdicts = new Map<string, z.infer<typeof reviewsSchema>[number]>();
  for (let page = 1; page <= OVERRIDE_REVIEW_PAGES; page++) {
    const reviews = reviewsSchema.parse(await client.json(`/pulls/${pr}/reviews?per_page=100&page=${page}`));
    for (const review of reviews) {
      if (review.user && ["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(review.state)) verdicts.set(review.user.login.toLowerCase(), review);
    }
    if (reviews.length < 100) break;
  }
  const approvals = [...verdicts.values()]
    .filter(r => r.state === "APPROVED" && r.commit_id === candidate && r.user?.type === "User" && GITHUB_USER_LOGIN.test(r.user.login))
    .sort((a, b) => b.id - a.id);
  for (const review of approvals.slice(0, OVERRIDE_PERMISSION_LOOKUPS)) {
    const login = review.user!.login;
    const { permission } = z.object({ permission: z.string() }).parse(await client.json(`/collaborators/${encodeURIComponent(login)}/permission`));
    if (OVERRIDE_PERMISSIONS.has(permission)) return login;
  }
  return null;
}

async function latestCheckRun(client: MergeClient, appId: string, candidate: string, name: string) {
  const runs = checkRunsSchema.parse(await client.json(`/commits/${candidate}/check-runs?check_name=${encodeURIComponent(name)}&app_id=${encodeURIComponent(appId)}&filter=latest&per_page=100`)).check_runs;
  return runs.filter(r => r.name === name && r.app?.id === Number(appId)).sort((a, b) => b.id - a.id)[0];
}

/** Re-reads everything the merge relies on from GitHub. Throws a stable code for any refusal. */
async function verifyCandidate(client: MergeClient, config: GitHubAppConfig, repository: GitHubRepositoryRef, pr: number, candidate: string) {
  const details = prSchema.parse(await client.json(`/pulls/${pr}`));
  if (details.number !== pr) fail("auto_merge_pr_mismatch");
  if (details.merged === true) return { details, alreadyMerged: true };
  if (details.state !== "open") fail("auto_merge_pr_not_open");
  if (details.draft === true) fail("auto_merge_pr_draft");
  if (details.head.sha !== candidate) fail("auto_merge_head_moved");
  if (details.head.repo?.id !== repository.id || details.base.repo.id !== repository.id) fail("auto_merge_fork");
  const { default_branch } = z.object({ default_branch: z.string().min(1).max(255) }).parse(await client.json(""));
  if (details.base.ref !== default_branch) fail("auto_merge_base_not_default");

  const risk = await latestCheckRun(client, config.appId, candidate, MERGE_RISK_CHECK);
  if (!risk || risk.external_id !== `merge-risk:v1:${pr}:${candidate}` || risk.status !== "completed" || risk.conclusion !== "neutral") fail("auto_merge_check_not_eligible");
  const marker = parseMergeRiskMarker(risk!.output?.text);
  if (!marker || marker.pr !== pr || marker.candidate !== candidate || marker.mode !== "enforce" || !marker.eligible) fail("auto_merge_check_not_eligible");
  // The tenant cannot vouch for an override either: it must still be on GitHub for this head.
  if (marker!.override !== null && await findMergeRiskOverride(client, pr, candidate) === null) fail("auto_merge_override_not_verified");

  const suites = await latestCheckRun(client, config.appId, candidate, AUTOMATIC_PR_CHECK);
  if (!suites || !suites.external_id?.startsWith(`automatic-pr:v1:${pr}:${candidate}:`) || suites.status !== "completed" || suites.conclusion !== "success") fail("auto_merge_suites_not_passed");
  return { details, alreadyMerged: false };
}

const PERMISSION_MESSAGE = /not accessible by integration|must have (?:admin|write|push|maintain)|permission/i;
// The repository disallows auto-merge, or the pull request is in a state auto-merge does not accept
// (already mergeable, unstable, or a base branch with no protection rules): merge it directly instead.
const FALLBACK_MESSAGE = /auto[ -]?merge is not allowed|not allowed for this repository|clean status|unstable status|not in the correct state|protected branch rules not configured/i;

async function enableAutoMerge(client: MergeClient, nodeId: string, candidate: string): Promise<"enabled" | "fallback"> {
  const { status, data, errors } = await client.graphql(
    "mutation($id: ID!, $head: GitObjectID!) { enablePullRequestAutoMerge(input: { pullRequestId: $id, mergeMethod: SQUASH, expectedHeadOid: $head }) { pullRequest { autoMergeRequest { enabledAt } } } }",
    { id: nodeId, head: candidate });
  if (status === 401 || status === 403 || errors.some(e => e.type === "FORBIDDEN" || PERMISSION_MESSAGE.test(e.message ?? ""))) fail(AUTO_MERGE_PERMISSION_MISSING);
  if (errors.some(e => FALLBACK_MESSAGE.test(e.message ?? ""))) return "fallback";
  if (status !== 200 || errors.length) fail(status === 200 ? "auto_merge_enable_failed" : `auto_merge_http_${status}`);
  const enabled = (data as { enablePullRequestAutoMerge?: { pullRequest?: { autoMergeRequest?: unknown } } } | null)?.enablePullRequestAutoMerge?.pullRequest?.autoMergeRequest;
  if (!enabled) fail("auto_merge_enable_failed");
  return "enabled";
}

/** Whether the base branch requires at least one status check, through classic protection or a ruleset. */
async function requiresStatusChecks(client: MergeClient, base: string) {
  const branch = encodeURIComponent(base);
  const classic = branchSchema.parse(await client.json(`/branches/${branch}`)).protection?.required_status_checks;
  if (classic && classic.enforcement_level !== "off" && ((classic.contexts?.length ?? 0) > 0 || (classic.checks?.length ?? 0) > 0)) return true;
  const rules = branchRulesSchema.parse(await client.json(`/rules/branches/${branch}?per_page=100`));
  return rules.some(rule => rule.type === "required_status_checks" && (rule.parameters?.required_status_checks?.length ?? 0) > 0);
}

/** The head's mergeable_state, re-read once when it has not been computed yet. */
async function mergeableState(client: MergeClient, pr: number, candidate: string) {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt) await new Promise(resolve => setTimeout(resolve, MERGEABLE_STATE_RETRY_MS));
    const details = prSchema.parse(await client.json(`/pulls/${pr}`));
    if (details.head.sha !== candidate) fail("auto_merge_head_moved");
    if (details.mergeable_state && details.mergeable_state !== "unknown") return details.mergeable_state;
  }
  return "unknown";
}

async function mergeNow(client: MergeClient, pr: number, candidate: string, base: string) {
  // Never around the repository's own CI: required checks must exist, and every one must have passed.
  if (!await requiresStatusChecks(client, base)) fail(AUTO_MERGE_REQUIRES_BRANCH_PROTECTION);
  if (await mergeableState(client, pr, candidate) !== "clean") fail("auto_merge_not_mergeable");
  // `sha` makes GitHub refuse (409) unless the head is still exactly the candidate.
  const { status, body } = await client.rest(`/pulls/${pr}/merge`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sha: candidate, merge_method: "squash" }) });
  if (status === 200 && (body as { merged?: unknown } | null)?.merged === true) return;
  fail(status === 403 || status === 401 ? AUTO_MERGE_PERMISSION_MISSING : status === 409 ? "auto_merge_head_moved" : status === 405 ? "auto_merge_not_mergeable"
    : status === 422 ? "auto_merge_rejected" : `auto_merge_http_${status}`);
}

/** Verifies, then enables auto-merge or merges. A merged pull request or one already set to auto-merge is a no-op. */
export async function autoMergePullRequest(client: MergeClient, config: GitHubAppConfig, repository: GitHubRepositoryRef, pr: number, candidate: string): Promise<MergeRiskAutoMergeResult> {
  const { details, alreadyMerged } = await verifyCandidate(client, config, repository, pr, candidate);
  if (alreadyMerged) return { status: "already_merged", mechanism: "none" };
  if (details.auto_merge) return { status: "already_enabled", mechanism: "none" };
  if (await enableAutoMerge(client, details.node_id, candidate) === "enabled") return { status: "enabled", mechanism: "auto_merge" };
  await mergeNow(client, pr, candidate, details.base.ref);
  return { status: "merged", mechanism: "merge" };
}

async function disableAutoMerge(client: MergeClient, config: GitHubAppConfig, pr: number) {
  const details = prSchema.parse(await client.json(`/pulls/${pr}`));
  if (details.state !== "open" || !details.auto_merge) return { status: "not_enabled" as const };
  // A human's own auto-merge is theirs to keep.
  const by = details.auto_merge.enabled_by;
  // readGitHubAppConfig always sets the slug; without one nothing can be proven ours, so nothing is disabled.
  if (!config.slug.trim() || !by || by.type !== "Bot" || by.login.toLowerCase() !== `${config.slug}[bot]`.toLowerCase()) return { status: "not_ours" as const };
  const { status, errors } = await client.graphql("mutation($id: ID!) { disablePullRequestAutoMerge(input: { pullRequestId: $id }) { clientMutationId } }", { id: details.node_id });
  if (status === 401 || status === 403 || errors.some(e => e.type === "FORBIDDEN" || PERMISSION_MESSAGE.test(e.message ?? ""))) fail(AUTO_MERGE_PERMISSION_MISSING);
  if (status !== 200 || errors.length) fail("auto_merge_disable_failed");
  return { status: "disabled" as const };
}

/**
 * Merge-step operations for one repository, each with its own repository-scoped token. Which repository may
 * be touched is the caller's decision (the broker's allow-list).
 */
export function directMergeRiskMergeActions(config: GitHubAppConfig, installationId: number, repository: GitHubRepositoryRef): MergeRiskMergeActions {
  return async (raw, signal) => {
    const operation = mergeRiskMergeOperationSchema.parse(raw);
    const client = await mergeClient(config, installationId, repository, mergeRiskMergePermissions(operation.kind), signal);
    switch (operation.kind) {
      case "override": return { login: await findMergeRiskOverride(client, operation.pr, operation.candidate) };
      case "auto-merge": return autoMergePullRequest(client, config, repository, operation.pr, operation.candidate);
      case "auto-merge-disable": return disableAutoMerge(client, config, operation.pr);
    }
  };
}

/**
 * An explicit administrator merge. Unlike the automatic policy, this does not enable auto-merge or
 * use the risk threshold. It shares the protected-branch, clean-state and atomic SHA checks.
 */
export async function mergeLinkedPullRequest(config: GitHubAppConfig, installationId: number, pullRequestUrl: string, candidate: string) {
  if (!sha.safeParse(candidate).success) fail("manual_merge_invalid_link");
  const { client, details } = await linkedPullRequestClient(config, installationId, pullRequestUrl, { contents: "write", pull_requests: "read" });
  const pr = details.number;
  if (details.head.sha !== candidate) fail("auto_merge_head_moved");
  if (details.merged) return { status: "merged" as const };
  if (details.state !== "open") fail("auto_merge_pr_not_open");
  if (details.draft) fail("auto_merge_pr_draft");
  await mergeNow(client, pr, candidate, details.base.ref);
  return { status: "merged" as const };
}

/** Resolve only a persisted GitHub link in the tenant's installation, using a repository-scoped token. */
async function linkedPullRequestClient(config: GitHubAppConfig, installationId: number, url: string, permissions: Record<string, "read" | "write">) {
  const identity = githubPullRequestIdentity(url);
  if (!identity) fail("manual_merge_invalid_link");
  const repository = await lookupGitHubRepository(config, installationId, identity!.repository);
  const client = await mergeClient(config, installationId, repository, permissions, AbortSignal.timeout(30_000));
  const details = prSchema.parse(await client.json(`/pulls/${identity!.number}`));
  if (details.number !== identity!.number || details.base.repo.id !== repository.id) fail("manual_merge_pr_mismatch");
  return { client, details, repository };
}

/** Change GitHub's PR stage with the installation's permissions, refusing moved targets and merged PRs. */
export async function setLinkedPullRequestState(config: GitHubAppConfig, installationId: number, url: string, candidate: string,
  { expectedState, state: desiredState }: GitHubPrStateChange): Promise<{ state: EditableGitHubPrState }> {
  let linked: Awaited<ReturnType<typeof linkedPullRequestClient>>;
  try { linked = await linkedPullRequestClient(config, installationId, url, { pull_requests: "write" }); }
  catch (error) {
    if ([403, 422].includes(Number((error as { httpStatus?: number }).httpStatus))) fail("manual_state_permission_missing");
    throw error;
  }
  const { client, details } = linked;
  const stage = (pr: z.infer<typeof prSchema>) => pr.merged ? "merged" : pr.state === "closed" ? "closed" : pr.draft ? "draft" : "open";
  if (details.merged) fail("manual_state_merged");
  if (details.head.sha !== candidate) fail("auto_merge_head_moved");
  let current = stage(details);
  if (current === desiredState) return { state: desiredState };
  if (current !== expectedState) fail("manual_state_changed");
  const number = details.number;
  async function change(mutation: "closePullRequest" | "reopenPullRequest" | "convertPullRequestToDraft" | "markPullRequestReadyForReview") {
    const latest = prSchema.parse(await client.json(`/pulls/${number}`));
    if (latest.merged) fail("manual_state_merged");
    if (latest.head.sha !== candidate) fail("auto_merge_head_moved");
    if (stage(latest) !== current) fail("manual_state_changed");
    const result = await client.graphql(`mutation($id: ID!) { change: ${mutation}(input: { pullRequestId: $id }) { pullRequest { id state isDraft headRefOid } } }`, { id: details.node_id });
    if (result.status === 401 || result.status === 403 || result.errors.some(error => error.type === "FORBIDDEN")) fail("manual_state_permission_missing");
    if (result.status !== 200 || result.errors.length) fail("manual_state_rejected");
    const parsed = z.object({ change: z.object({ pullRequest: z.object({ id: z.literal(details.node_id), state: z.enum(["OPEN", "CLOSED", "MERGED"]), isDraft: z.boolean(), headRefOid: z.literal(candidate) }) }) }).safeParse(result.data);
    if (!parsed.success) fail("manual_state_changed");
    const pr = parsed.data!.change.pullRequest;
    if (pr.state === "MERGED") fail("manual_state_merged");
    current = pr.state === "CLOSED" ? "closed" : pr.isDraft ? "draft" : "open";
  }
  // Reopening preserves the old draft flag; a second operation may be needed. Callers refresh even on failure.
  if (current === "closed" && desiredState !== "closed") await change("reopenPullRequest");
  if (current !== desiredState) await change(desiredState === "closed" ? "closePullRequest" : desiredState === "draft" ? "convertPullRequestToDraft" : "markPullRequestReadyForReview");
  if (current !== desiredState) fail("manual_state_changed");
  return { state: desiredState };
}

const count = z.number().int().nonnegative();
const stateCounts = z.array(z.object({ state: z.string(), count })).nullable();
const checkContextSchema = z.discriminatedUnion("__typename", [
  z.object({ __typename: z.literal("CheckRun"), id: z.string(), name: z.string(), status: z.string(), conclusion: z.string().nullable(),
    detailsUrl: z.string().nullable(), isRequired: z.boolean(), checkSuite: z.object({ app: z.object({ name: z.string() }).nullable() }) }),
  z.object({ __typename: z.literal("StatusContext"), id: z.string(), context: z.string(), state: z.string(),
    description: z.string().nullable(), targetUrl: z.string().nullable(), isRequired: z.boolean() })
]);
const readinessNodeSchema = z.object({ node: z.object({
  headRefOid: sha, baseRefOid: sha,
  reviewDecision: z.enum(["APPROVED", "CHANGES_REQUESTED", "REVIEW_REQUIRED"]).nullable(), mergeStateStatus: z.string(),
  additions: count, deletions: count, changedFiles: count,
  files: z.object({ nodes: z.array(z.object({ path: z.string(), additions: count, deletions: count })),
    pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }) }).nullable(),
  commits: z.object({ nodes: z.array(z.object({ commit: z.object({ oid: sha, statusCheckRollup: z.object({ contexts: z.object({
    totalCount: count, checkRunCountsByState: stateCounts, statusContextCountsByState: stateCounts,
    nodes: z.array(checkContextSchema), pageInfo: z.object({ hasNextPage: z.boolean() })
  }) }).nullable() }) })) })
}) });
const readinessQuery = `query($id: ID!, $after: String) { node(id: $id) { ... on PullRequest {
  headRefOid baseRefOid reviewDecision mergeStateStatus additions deletions changedFiles
  files(first: 100, after: $after) { nodes { path additions deletions } pageInfo { hasNextPage endCursor } }
  commits(last: 1) { nodes { commit { oid statusCheckRollup { contexts(first: 100) {
    totalCount checkRunCountsByState { state count } statusContextCountsByState { state count }
    pageInfo { hasNextPage }
    nodes { __typename
      ... on CheckRun { id name status conclusion detailsUrl isRequired(pullRequestId: $id) checkSuite { app { name } } }
      ... on StatusContext { id context state description targetUrl isRequired(pullRequestId: $id) }
    }
  } } } } }
} } }`;
type ReadinessNode = z.infer<typeof readinessNodeSchema>["node"];
type CheckContexts = NonNullable<ReadinessNode["commits"]["nodes"][number]["commit"]["statusCheckRollup"]>["contexts"];

/** Aggregate all contexts, including legacy statuses, without truncating the check bar at 100 checks. */
function pullRequestChecks(contexts: CheckContexts | null): PullRequestChecks | null {
  const result: PullRequestChecks = { passed: 0, failed: 0, pending: 0, skipped: 0, cancelled: 0, unknown: 0 };
  if (!contexts) return result;
  for (const entry of [...(contexts.checkRunCountsByState ?? []), ...(contexts.statusContextCountsByState ?? [])]) {
    const key = checkCategory(entry.state);
    result[key] += entry.count;
  }
  const counted = Object.values(result).reduce((sum, value) => sum + value, 0);
  if (counted > contexts.totalCount) return null;
  result.unknown += contexts.totalCount - counted;
  return result;
}

/** Both the complete bar and individual rows interpret GitHub states identically. */
function checkCategory(state: string): keyof PullRequestChecks {
  return state === "SUCCESS" ? "passed"
    : ["FAILURE", "ERROR", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE"].includes(state) ? "failed"
    : ["PENDING", "EXPECTED", "QUEUED", "IN_PROGRESS", "WAITING", "REQUESTED"].includes(state) ? "pending"
    : ["NEUTRAL", "SKIPPED"].includes(state) ? "skipped" : state === "CANCELLED" ? "cancelled" : "unknown";
}

/** Provider URLs may point to an external CI service, but never executable or non-web schemes. */
function checkDetailsUrl(value: string | null): string | null {
  if (!value) return null;
  try { const url = new URL(value); return ["https:", "http:"].includes(url.protocol) ? url.href : null; } catch { return null; }
}

/** Preserve individual statuses, including legacy commit statuses, while disclosing the bounded list. */
function pullRequestCheckDetails(contexts: CheckContexts | null): PullRequestCheckDetails | null {
  if (!contexts) return { items: [], total: 0, truncated: false };
  if (contexts.nodes.length > contexts.totalCount) return null;
  return { total: contexts.totalCount, truncated: contexts.pageInfo.hasNextPage || contexts.totalCount > contexts.nodes.length,
    items: contexts.nodes.map(context => {
      const run = context.__typename === "CheckRun";
      const status = run ? context.conclusion ?? context.status : context.state;
      return { id: context.id, name: run ? context.name : context.context, status, category: checkCategory(status),
        url: checkDetailsUrl(run ? context.detailsUrl : context.targetUrl), required: context.isRequired,
        app: run ? context.checkSuite.app?.name ?? null : null, description: run ? null : context.description?.slice(0, 500) ?? null };
    }) };
}

/** Path classification is owned here, never inferred by the UI. Non-test/docs files count as implementation. */
async function addDiffFile(diff: PullRequestDiff, file: { path: string; additions: number; deletions: number }, filesUrl: string) {
  const classification = DEFAULT_CHANGED_FILE_RULES.find(rule => ["test", "docs"].includes(rule.id) && rule.pattern.test(file.path))?.id;
  const test = classification === "test" || /(?:-self-check|-fixture)\.[cm]?[jt]sx?$|(^|\/)test_[^/]+\.py$|_test\.(go|py)$/.test(file.path);
  const stat = diff[test ? "tests" : classification === "docs" ? "documentation" : "implementation"];
  stat.files++; stat.additions += file.additions; stat.deletions += file.deletions;
  // GitHub's per-file diff fragment is the SHA-256 hex digest of its repository-relative path.
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(file.path));
  const anchor = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
  stat.entries.push({ ...file, diffUrl: `${filesUrl}#diff-${anchor}` });
}

/** Read GitHub eligibility, diff categories and check counts for the same head and base. */
export async function linkedPullRequestReadiness(config: GitHubAppConfig, installationId: number, url: string, linkedSha: string): Promise<LinkedPullRequestReadiness> {
  const { client, details } = await linkedPullRequestClient(config, installationId, url, { contents: "read", pull_requests: "read", checks: "read" });
  const filesUrl = `${githubPullRequestIdentity(url)!.url}/files`;
  async function read(after: string | null) {
    const response = await client.graphql(readinessQuery, { id: details.node_id, after });
    if (response.status !== 200 || response.errors.length) fail(response.status === 403 ? AUTO_MERGE_PERMISSION_MISSING : "manual_pr_readiness_unavailable");
    const node = readinessNodeSchema.parse(response.data).node;
    if (node.headRefOid !== details.head.sha) fail("auto_merge_head_moved");
    return node;
  }
  const node = await read(null);
  const diff: PullRequestDiff = {
    implementation: { files: 0, additions: 0, deletions: 0, entries: [] }, tests: { files: 0, additions: 0, deletions: 0, entries: [] }, documentation: { files: 0, additions: 0, deletions: 0, entries: [] }
  };
  let page = node, complete = false;
  const paths = new Set<string>(), cursors = new Set<string>();
  // GitHub exposes at most 3,000 PR files. Never show partial or mixed-revision totals as a complete breakdown.
  for (let index = 0; index < 30 && page.files; index++) {
    if (page.baseRefOid !== node.baseRefOid || page.additions !== node.additions || page.deletions !== node.deletions || page.changedFiles !== node.changedFiles) break;
    for (const file of page.files.nodes) {
      if (paths.has(file.path)) continue;
      paths.add(file.path); await addDiffFile(diff, file, filesUrl);
    }
    if (!page.files.pageInfo.hasNextPage) { complete = true; break; }
    const cursor = page.files.pageInfo.endCursor;
    if (!cursor || cursors.has(cursor) || index === 29) break;
    cursors.add(cursor); page = await read(cursor);
  }
  const totals = Object.values(diff).reduce((sum, stat) => ({ files: sum.files + stat.files, additions: sum.additions + stat.additions, deletions: sum.deletions + stat.deletions }), { files: 0, additions: 0, deletions: 0 });
  const pullRequestState = details.merged ? "merged" : details.state === "closed" ? "closed" : details.draft ? "draft" : "open";
  const checkCommit = node.commits.nodes[0]?.commit;
  const checksMatchHead = checkCommit?.oid === node.headRefOid;
  const contexts = checkCommit?.statusCheckRollup?.contexts ?? null;
  const result: LinkedPullRequestReadiness = {
    pullRequestState,
    diff: complete && totals.files === node.changedFiles && totals.additions === node.additions && totals.deletions === node.deletions ? diff : null,
    checks: checksMatchHead ? pullRequestChecks(contexts) : null, checkDetails: checksMatchHead ? pullRequestCheckDetails(contexts) : null,
    state: pullRequestState === "open" ? "checking" : pullRequestState,
    reviewDecision: node.reviewDecision, headSha: details.head.sha, baseBranch: details.base.ref,
    linkedHeadMatches: details.head.sha === linkedSha, canMerge: false, canUpdate: false
  };
  if (pullRequestState !== "open") return result;
  result.state = node.mergeStateStatus === "CLEAN" ? "ready" : node.mergeStateStatus === "BEHIND" ? "behind"
    : node.mergeStateStatus === "DIRTY" ? "conflicts" : node.mergeStateStatus === "UNSTABLE" ? "checks_not_passing" : node.mergeStateStatus === "UNKNOWN" ? "checking" : "blocked";
  result.canUpdate = result.state === "behind" && details.head.repo?.id === details.base.repo.id;
  if (result.state === "ready" && !await requiresStatusChecks(client, details.base.ref)) result.state = "unprotected";
  result.canMerge = result.state === "ready" && result.linkedHeadMatches && !["REVIEW_REQUIRED", "CHANGES_REQUESTED"].includes(node.reviewDecision ?? "");
  return result;
}

/** Queue GitHub's merge of the base into the PR branch. Acceptance is asynchronous, never a completed update. */
export async function updateLinkedPullRequestBranch(config: GitHubAppConfig, installationId: number, url: string, expectedHeadSha: string) {
  if (!sha.safeParse(expectedHeadSha).success) fail("manual_merge_invalid_link");
  const { client, details } = await linkedPullRequestClient(config, installationId, url, { contents: "write", pull_requests: "write" });
  if (details.head.sha !== expectedHeadSha) fail("auto_merge_head_moved");
  if (details.state !== "open" || details.merged) fail("auto_merge_pr_not_open");
  // The scoped token cannot write a fork's contents. Do not broaden the installation token to do so.
  if (details.head.repo?.id !== details.base.repo.id) fail("manual_update_fork");
  if (await mergeableState(client, details.number, expectedHeadSha) !== "behind") fail("manual_update_not_behind");
  const { status } = await client.rest(`/pulls/${details.number}/update-branch`, {
    method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ expected_head_sha: expectedHeadSha })
  });
  if (status === 202) return { status: "updating" as const };
  return fail(status === 401 || status === 403 ? AUTO_MERGE_PERMISSION_MISSING : status === 422 ? "manual_update_rejected" : `manual_update_http_${status}`);
}
