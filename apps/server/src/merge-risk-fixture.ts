import { generateKeyPairSync } from "node:crypto";
import type { GitHubAppConfig } from "./github-app.js";
import { fakeCheckRunWrite, installFakeFetch, type FakeCheckRun } from "./registered-suites-fixture.js";

// Synthetic offline GitHub for the merge-risk check self-checks; no real GitHub is reached.
export const MERGE_RISK_API = "https://github.merge-risk.self-check";
export const MERGE_RISK_APP_ID = 77;
export const MERGE_RISK_INSTALLATION = 180478993;
export const MERGE_RISK_REPOSITORY = { id: 1236490570, fullName: "esconsulting-io/agentflow" };
export const MERGE_RISK_CANDIDATE = "a".repeat(40);

export function mergeRiskAppConfig(): GitHubAppConfig {
  return { appId: String(MERGE_RISK_APP_ID), slug: "bugspray", apiUrl: MERGE_RISK_API, webhookSecret: "",
    privateKey: generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString() };
}

// A check run another GitHub App published carries its own app id.
export type FakeCheck = FakeCheckRun & { appId?: number };

/** In-memory GitHub serving one pull request, its files and check runs, for the given repositories. */
export function fakeMergeRiskGitHub(repositories: string[] = [MERGE_RISK_REPOSITORY.fullName]) {
  const state = {
    pr: { number: 42, state: "open", draft: false, title: "ES-123: Add export", created_at: "2026-11-10T10:00:00Z", changed_files: 2,
      head: { ref: "tobi/es-123-add-export", sha: MERGE_RISK_CANDIDATE, repo: { id: MERGE_RISK_REPOSITORY.id } }, base: { ref: "main", repo: { id: MERGE_RISK_REPOSITORY.id } } },
    files: [
      { filename: "apps/web/src/export.tsx", status: "modified", additions: 20, deletions: 4, patch: "@@ ".padEnd(2000, "x") },
      { filename: "docs/export.md", status: "added", additions: 10, deletions: 0, patch: "@@ docs" }
    ] as Record<string, unknown>[],
    checks: [] as FakeCheck[], calls: [] as string[], tokens: [] as Record<string, unknown>[],
    losePostResponse: false
  };
  const handler = async (url: URL, method: string, body: Record<string, unknown> | null): Promise<Response> => {
    state.calls.push(`${method} ${url.pathname}${url.search}`);
    if (/^\/app\/installations\/[0-9]+\/access_tokens$/.test(url.pathname)) { state.tokens.push({ installation: Number(url.pathname.split("/")[3]), ...body }); return Response.json({ token: "installation-token" }, { status: 201 }); }
    const repo = repositories.find(name => url.pathname.toLowerCase().startsWith(`/repos/${name.toLowerCase()}/`));
    if (!repo) return Response.json({ message: "Not Found" }, { status: 404 });
    const path = url.pathname.slice(`/repos/${repo}`.length);
    if (path === `/pulls/${state.pr.number}`) return Response.json(state.pr);
    if (path === `/pulls/${state.pr.number}/files`) {
      const page = Number(url.searchParams.get("page")), size = Number(url.searchParams.get("per_page"));
      return Response.json(state.files.slice((page - 1) * size, page * size));
    }
    const list = /^\/commits\/([0-9a-f]{40})\/check-runs$/.exec(path);
    if (list) return Response.json({ check_runs: state.checks.filter(c => c.head_sha === list[1] && c.name === url.searchParams.get("check_name")).map(({ appId, ...c }) => ({ ...c, app: { id: appId ?? MERGE_RISK_APP_ID } })) });
    if (state.losePostResponse && path === "/check-runs" && method === "POST") {
      // An accepted POST whose response is lost on the way back.
      state.losePostResponse = false; fakeCheckRunWrite(state.checks, path, method, body);
      return Response.json({ message: "Bad gateway" }, { status: 502 });
    }
    return fakeCheckRunWrite(state.checks, path, method, body) ?? Response.json({ message: `No fake for ${method} ${url.pathname}` }, { status: 418 });
  };
  const install = () => installFakeFetch(MERGE_RISK_API, handler);
  const writes = () => state.calls.filter(c => /^(POST|PATCH) \/repos\//.test(c));
  return { state, install, writes };
}
