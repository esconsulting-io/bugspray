import { generateKeyPairSync } from "node:crypto";
import type { GitHubAppConfig } from "./github-app.js";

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

export type FakeCheck = { id: number; name: string; external_id: string; status: string; conclusion: string | null; head_sha: string; app: { id: number };
  output?: { title: string; summary: string; text?: string } };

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
    // An accepted POST whose response is lost on the way back.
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
    if (list) return Response.json({ check_runs: state.checks.filter(c => c.head_sha === list[1] && c.name === url.searchParams.get("check_name")).map(c => ({ ...c })) });
    if (path === "/check-runs" && method === "POST") {
      const check: FakeCheck = { id: 900 + state.checks.length, name: String(body?.name), external_id: String(body?.external_id), status: String(body?.status),
        conclusion: (body?.conclusion as string) ?? null, head_sha: String(body?.head_sha), app: { id: MERGE_RISK_APP_ID }, output: body?.output as FakeCheck["output"] };
      state.checks.push(check);
      if (state.losePostResponse) { state.losePostResponse = false; return Response.json({ message: "Bad gateway" }, { status: 502 }); }
      return Response.json(check, { status: 201 });
    }
    const patch = /^\/check-runs\/([0-9]+)$/.exec(path);
    if (patch && method === "PATCH") {
      const check = state.checks.find(c => c.id === Number(patch[1]));
      if (!check) return Response.json({ message: "Not Found" }, { status: 404 });
      Object.assign(check, { status: String(body?.status), conclusion: (body?.conclusion as string) ?? null, external_id: String(body?.external_id), output: body?.output });
      return Response.json(check);
    }
    return Response.json({ message: `Unexpected ${method} ${url.pathname}` }, { status: 418 });
  };
  function install() {
    const original = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.origin !== MERGE_RISK_API) return original(input, init);
      return handler(url, (init?.method || "GET").toUpperCase(), init?.body ? JSON.parse(String(init.body)) : null);
    };
    return () => { globalThis.fetch = original; };
  }
  const writes = () => state.calls.filter(c => /^(POST|PATCH) \/repos\//.test(c));
  return { state, install, writes };
}
