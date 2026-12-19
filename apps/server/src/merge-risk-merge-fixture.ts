import { AUTOMATIC_PR_CHECK } from "../../shared/automatic-pr.js";
import { computeMergeRisk, mergeRiskEligibility } from "./merge-risk.js";
import { MERGE_RISK_CHECK, mergeRiskCheckOutput, mergeRiskResultForCheck, type MergeRiskCheckOperation } from "./merge-risk-github.js";
import { MERGE_RISK_API, MERGE_RISK_CANDIDATE, MERGE_RISK_REPOSITORY, fakeInstallationToken, fakeMergeRiskCheckRuns } from "./merge-risk-fixture.js";
import { installFakeFetch } from "./registered-suites-fixture.js";

// Synthetic offline GitHub for the merge step's self-checks: one pull request, its reviews, collaborator
// permissions, check runs, the auto-merge GraphQL mutations and the REST merge endpoint.

export type FakeMergeCheck = { id: number; name: string; external_id: string; status: string; conclusion: string | null; head_sha: string; appId?: number;
  output?: { title: string; summary: string; text?: string } };
export type FakeReview = { id: number; state: string; commit_id: string; user: { login: string; type: string } };

const ticket = { status: "valid" as const, key: "ES-123", url: "https://linear.app/esconsulting/issue/ES-123/add-export", stateName: "In Progress", source: "title" as const };

/** A completed merge-risk check operation for the fixture PR. `score` above 30 fails the default threshold. */
export function mergeRiskCompleted(options: { mode?: "shadow" | "enforce"; highRisk?: boolean; candidate?: string; suites?: "passed" | "failed" } = {}): Extract<MergeRiskCheckOperation, { state: "completed" }> {
  const suites = options.suites ?? "passed";
  const files = options.highRisk ? [{ path: "migrations/0042_add.sql", status: "added", additions: 30, deletions: 0 }] : [{ path: "apps/web/src/export.tsx", status: "modified", additions: 4, deletions: 1 }];
  const result = mergeRiskResultForCheck(computeMergeRisk({ files, suites: { state: suites } }));
  return { kind: "merge-risk-check", pr: 42, candidate: options.candidate ?? MERGE_RISK_CANDIDATE, state: "completed", mode: options.mode ?? "enforce", threshold: 30, suites, result,
    eligibility: mergeRiskEligibility({ score: result.score, threshold: 30, suites: { state: suites }, ticket, override: false }), ticket, files: { scored: 1, truncated: false } };
}

/** The check run GitHub would hold after the broker published `operation`. */
export function publishedMergeRiskCheck(operation: MergeRiskCheckOperation, overrides: Partial<FakeMergeCheck> = {}): FakeMergeCheck {
  return { id: 500, name: MERGE_RISK_CHECK, external_id: `merge-risk:v1:${operation.pr}:${operation.candidate}`, status: "completed", conclusion: "neutral",
    head_sha: operation.candidate, output: mergeRiskCheckOutput(operation) as FakeMergeCheck["output"], ...overrides };
}
export function suitesCheck(overrides: Partial<FakeMergeCheck> = {}): FakeMergeCheck {
  return { id: 400, name: AUTOMATIC_PR_CHECK, external_id: `automatic-pr:v1:42:${MERGE_RISK_CANDIDATE}:${"d".repeat(64)}`, status: "completed", conclusion: "success",
    head_sha: MERGE_RISK_CANDIDATE, ...overrides };
}

export function fakeMergeGitHub() {
  const state = {
    repository: { id: MERGE_RISK_REPOSITORY.id, full_name: MERGE_RISK_REPOSITORY.fullName, default_branch: "main" },
    pr: { number: 42, node_id: "PR_kwDOfixture42", state: "open", draft: false, merged: false, title: "ES-123: Add export", created_at: "2026-11-10T10:00:00Z", changed_files: 1,
      head: { ref: "tobi/es-123-add-export", sha: MERGE_RISK_CANDIDATE, repo: { id: MERGE_RISK_REPOSITORY.id } as { id: number } | null }, base: { ref: "main", repo: { id: MERGE_RISK_REPOSITORY.id } },
      auto_merge: null as null | { enabled_by: { login: string; type: string }; merge_method: string }, mergeable_state: "clean" as string | null },
    /** mergeable_state answers for the next pull request reads, before falling back to pr.mergeable_state. */
    mergeableStates: [] as (string | null)[],
    /** Classic branch protection on main, as GET /branches/main shows it. Null is an unprotected branch. */
    protection: { enabled: true, required_status_checks: { enforcement_level: "everyone", contexts: ["Build and test (Node 22)"], checks: [{ context: "Build and test (Node 22)" }] } } as
      null | { enabled: boolean; required_status_checks: null | { enforcement_level: string; contexts: string[]; checks: { context: string }[] } },
    /** Ruleset rules on main, as GET /rules/branches/main shows them. */
    rules: [] as { type: string; parameters?: Record<string, unknown> }[],
    reviews: [] as FakeReview[],
    permissions: {} as Record<string, string>,
    checks: [publishedMergeRiskCheck(mergeRiskCompleted()), suitesCheck()],
    /** 201 mints a token; 422 is GitHub refusing permissions the installation lacks. */
    tokenStatus: 201,
    /** GraphQL errors to answer the next enable mutation with, and the HTTP status. */
    enableErrors: [] as { type?: string; message: string }[], graphqlStatus: 200, stateChangeFailure: "",
    reviewDecision: null as "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED" | null,
    readinessHead: null as string | null,
    readinessBase: "c".repeat(40),
    readinessFiles: [{ path: "src/export.ts", additions: 4, deletions: 1 }],
    readinessTotalFiles: null as number | null,
    readinessCheckNodes: [
      { __typename: "CheckRun", id: "check-build", name: "Build and test", status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: "https://github.com/acme/portal/actions/runs/10", isRequired: true, checkSuite: { app: { name: "GitHub Actions" } } },
      { __typename: "CheckRun", id: "check-lint", name: "Lint", status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: null, isRequired: false, checkSuite: { app: null } },
      { __typename: "StatusContext", id: "status-preview", context: "Preview", state: "SUCCESS", description: "Preview is ready", targetUrl: "https://preview.example.test", isRequired: false }
    ] as Record<string, unknown>[],
    readinessMoreChecks: false,
    readinessContexts: { totalCount: 3, checkRunCountsByState: [{ state: "SUCCESS", count: 2 }, { state: "NEUTRAL", count: 1 }], statusContextCountsByState: [] as { state: string; count: number }[] } as null | { totalCount: number; checkRunCountsByState: { state: string; count: number }[] | null; statusContextCountsByState: { state: string; count: number }[] | null },
    updateStatus: 202, updates: [] as Record<string, unknown>[],
    mergeStatus: 200,
    calls: [] as string[], tokens: [] as Record<string, unknown>[], graphql: [] as { query: string; variables: Record<string, unknown> }[], merges: [] as Record<string, unknown>[]
  };
  const handler = async (url: URL, method: string, body: Record<string, unknown> | null): Promise<Response> => {
    const token = fakeInstallationToken(state, url, method, body, state.tokenStatus);
    if (token) return token;
    if (url.pathname === "/graphql" && method === "POST") {
      const query = String(body?.query), variables = (body?.variables ?? {}) as Record<string, unknown>;
      state.graphql.push({ query, variables });
      if (state.graphqlStatus !== 200) return Response.json({ message: "Resource not accessible by integration" }, { status: state.graphqlStatus });
      if (query.includes("reviewDecision")) return Response.json({ data: { node: {
        baseRefOid: state.readinessBase,
        additions: state.readinessFiles.reduce((sum, file) => sum + file.additions, 0), deletions: state.readinessFiles.reduce((sum, file) => sum + file.deletions, 0), changedFiles: state.readinessTotalFiles ?? state.readinessFiles.length,
        files: { nodes: state.readinessFiles.slice(Number(variables.after ?? 0), Number(variables.after ?? 0) + 100), pageInfo: { hasNextPage: Number(variables.after ?? 0) + 100 < state.readinessFiles.length, endCursor: String(Number(variables.after ?? 0) + 100) } },
        commits: { nodes: [{ commit: { oid: state.readinessHead ?? state.pr.head.sha, statusCheckRollup: state.readinessContexts ? { contexts: { ...state.readinessContexts, nodes: state.readinessCheckNodes, pageInfo: { hasNextPage: state.readinessMoreChecks } } } : null } }] },
        headRefOid: state.readinessHead ?? state.pr.head.sha, reviewDecision: state.reviewDecision,
        mergeStateStatus: ({ clean: "CLEAN", dirty: "DIRTY", behind: "BEHIND", blocked: "BLOCKED", unknown: "UNKNOWN" } as Record<string, string>)[state.pr.mergeable_state ?? "unknown"] ?? "UNSTABLE"
      } } });
      const stageMutation = /change: (closePullRequest|reopenPullRequest|convertPullRequestToDraft|markPullRequestReadyForReview)\(/.exec(query)?.[1];
      if (stageMutation) {
        if (state.stateChangeFailure === stageMutation) return Response.json({ errors: [{ type: "FORBIDDEN", message: "Status change refused" }] });
        if (stageMutation === "closePullRequest") state.pr.state = "closed";
        if (stageMutation === "reopenPullRequest") state.pr.state = "open";
        if (stageMutation === "convertPullRequestToDraft") state.pr.draft = true;
        if (stageMutation === "markPullRequestReadyForReview") state.pr.draft = false;
        return Response.json({data:{change:{pullRequest:{id:state.pr.node_id,state:state.pr.state.toUpperCase(),isDraft:state.pr.draft,headRefOid:state.pr.head.sha}}}});
      }
      if (query.includes("enablePullRequestAutoMerge")) {
        if (state.enableErrors.length) return Response.json({ data: { enablePullRequestAutoMerge: null }, errors: state.enableErrors });
        if (variables.id !== state.pr.node_id || variables.head !== state.pr.head.sha) return Response.json({ data: null, errors: [{ message: "Head sha didn't match expected head sha" }] });
        state.pr.auto_merge = { enabled_by: { login: "bugspray[bot]", type: "Bot" }, merge_method: "squash" };
        return Response.json({ data: { enablePullRequestAutoMerge: { pullRequest: { autoMergeRequest: { enabledAt: "2026-11-16T10:00:00Z" } } } } });
      }
      if (query.includes("disablePullRequestAutoMerge")) { state.pr.auto_merge = null; return Response.json({ data: { disablePullRequestAutoMerge: { clientMutationId: null } } }); }
      return Response.json({ errors: [{ message: "unknown query" }] });
    }
    if (url.pathname === "/installation/repositories") return Response.json({ repositories: [state.repository] });
    const prefix = `/repos/${MERGE_RISK_REPOSITORY.fullName}`;
    if (!url.pathname.startsWith(prefix)) return Response.json({ message: "Not Found" }, { status: 404 });
    const path = url.pathname.slice(prefix.length);
    if (path === "" && method === "GET") return Response.json(state.repository);
    if (path === "/pulls/42" && method === "GET") return Response.json(state.mergeableStates.length ? { ...state.pr, mergeable_state: state.mergeableStates.shift() } : state.pr);
    if (path === "/branches/main" && method === "GET") return Response.json({ name: "main", protected: Boolean(state.protection), ...(state.protection ? { protection: state.protection } : {}) });
    if (path === "/rules/branches/main" && method === "GET") return Response.json(state.rules);
    if (path === "/pulls/42/reviews") {
      const page = Number(url.searchParams.get("page")), size = Number(url.searchParams.get("per_page"));
      return Response.json(state.reviews.slice((page - 1) * size, page * size));
    }
    const collaborator = /^\/collaborators\/([^/]+)\/permission$/.exec(path);
    if (collaborator) return Response.json({ permission: state.permissions[decodeURIComponent(collaborator[1])] ?? "none" });
    if (path === "/pulls/42/update-branch" && method === "PUT") {
      state.updates.push(body ?? {});
      if (state.updateStatus !== 202) return Response.json({ message: "refused" }, { status: state.updateStatus });
      if (body?.expected_head_sha !== state.pr.head.sha) return Response.json({ message: "Head changed" }, { status: 422 });
      state.pr.head.sha = "f".repeat(40);
      state.pr.mergeable_state = "blocked";
      return Response.json({ message: "Updating pull request branch." }, { status: 202 });
    }
    if (path === "/pulls/42/merge" && method === "PUT") {
      state.merges.push(body ?? {});
      if (state.mergeStatus !== 200) return Response.json({ message: "refused" }, { status: state.mergeStatus });
      if (body?.sha !== state.pr.head.sha) return Response.json({ message: "Head branch was modified." }, { status: 409 });
      state.pr.state = "closed"; state.pr.merged = true;
      return Response.json({ sha: "e".repeat(40), merged: true, message: "Pull Request successfully merged" });
    }
    // Check runs: listed per head and name, and written by the publish route.
    return path.includes("check-runs") ? fakeMergeRiskCheckRuns(state.checks, url, path, method, body) : Response.json({ message: `Unexpected ${method} ${path}` }, { status: 418 });
  };
  return {
    state,
    install: () => installFakeFetch(MERGE_RISK_API, handler),
    /** Anything that would change the pull request: a mutation or a merge. */
    mutations: () => [...state.graphql.map(g => g.query.includes("enablePullRequestAutoMerge") ? "enable" : g.query.includes("disablePullRequestAutoMerge") ? "disable" : "query"), ...state.merges.map(() => "merge")]
  };
}
