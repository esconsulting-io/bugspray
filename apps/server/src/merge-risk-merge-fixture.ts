import { AUTOMATIC_PR_CHECK } from "../../shared/automatic-pr.js";
import { computeMergeRisk, mergeRiskEligibility } from "./merge-risk.js";
import { MERGE_RISK_CHECK, mergeRiskCheckOutput, mergeRiskResultForCheck, type MergeRiskCheckOperation } from "./merge-risk-github.js";
import { MERGE_RISK_API, MERGE_RISK_APP_ID, MERGE_RISK_CANDIDATE, MERGE_RISK_REPOSITORY } from "./merge-risk-fixture.js";
import { fakeCheckRunWrite, installFakeFetch } from "./registered-suites-fixture.js";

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
    enableErrors: [] as { type?: string; message: string }[], graphqlStatus: 200,
    mergeStatus: 200,
    calls: [] as string[], tokens: [] as Record<string, unknown>[], graphql: [] as { query: string; variables: Record<string, unknown> }[], merges: [] as Record<string, unknown>[]
  };
  const handler = async (url: URL, method: string, body: Record<string, unknown> | null): Promise<Response> => {
    state.calls.push(`${method} ${url.pathname}${url.search}`);
    if (/^\/app\/installations\/[0-9]+\/access_tokens$/.test(url.pathname)) {
      state.tokens.push({ installation: Number(url.pathname.split("/")[3]), ...body });
      return state.tokenStatus === 201 ? Response.json({ token: "installation-token" }, { status: 201 })
        : Response.json({ message: "The permissions requested are not granted to this installation." }, { status: state.tokenStatus });
    }
    if (url.pathname === "/graphql" && method === "POST") {
      const query = String(body?.query), variables = (body?.variables ?? {}) as Record<string, unknown>;
      state.graphql.push({ query, variables });
      if (state.graphqlStatus !== 200) return Response.json({ message: "Resource not accessible by integration" }, { status: state.graphqlStatus });
      if (query.includes("enablePullRequestAutoMerge")) {
        if (state.enableErrors.length) return Response.json({ data: { enablePullRequestAutoMerge: null }, errors: state.enableErrors });
        if (variables.id !== state.pr.node_id || variables.head !== state.pr.head.sha) return Response.json({ data: null, errors: [{ message: "Head sha didn't match expected head sha" }] });
        state.pr.auto_merge = { enabled_by: { login: "bugspray[bot]", type: "Bot" }, merge_method: "squash" };
        return Response.json({ data: { enablePullRequestAutoMerge: { pullRequest: { autoMergeRequest: { enabledAt: "2026-11-16T10:00:00Z" } } } } });
      }
      if (query.includes("disablePullRequestAutoMerge")) { state.pr.auto_merge = null; return Response.json({ data: { disablePullRequestAutoMerge: { clientMutationId: null } } }); }
      return Response.json({ errors: [{ message: "unknown query" }] });
    }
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
    const list = /^\/commits\/([0-9a-f]{40})\/check-runs$/.exec(path);
    if (list) return Response.json({ check_runs: state.checks.filter(c => c.head_sha === list[1] && c.name === url.searchParams.get("check_name"))
      .map(({ appId, ...c }) => ({ ...c, app: { id: appId ?? MERGE_RISK_APP_ID } })) });
    if (path === "/pulls/42/merge" && method === "PUT") {
      state.merges.push(body ?? {});
      if (state.mergeStatus !== 200) return Response.json({ message: "refused" }, { status: state.mergeStatus });
      if (body?.sha !== state.pr.head.sha) return Response.json({ message: "Head branch was modified." }, { status: 409 });
      state.pr.state = "closed"; state.pr.merged = true;
      return Response.json({ sha: "e".repeat(40), merged: true, message: "Pull Request successfully merged" });
    }
    return fakeCheckRunWrite(state.checks, path, method, body) ?? Response.json({ message: `No fake for ${method} ${url.pathname}` }, { status: 418 });
  };
  const install = () => installFakeFetch(MERGE_RISK_API, handler);
  /** Anything that would change the pull request: a mutation or a merge. */
  const mutations = () => [...state.graphql.map(g => g.query.includes("enablePullRequestAutoMerge") ? "enable" : g.query.includes("disablePullRequestAutoMerge") ? "disable" : "query"), ...state.merges.map(() => "merge")];
  return { state, install, mutations };
}
