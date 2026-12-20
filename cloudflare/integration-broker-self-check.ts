import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { generateKeyPairSync, createHmac } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { exportJWK, generateKeyPair, importJWK, jwtVerify } from "jose";
import broker, { brokerErrorMessage, githubWebhookRoutes } from "./integration-broker.js";
import { hashToken } from "../apps/server/src/cloudflare-storage.js";
import { createSqliteD1 } from "../apps/server/src/sqlite-d1-self-check.js";

const root = path.resolve(import.meta.dirname, "..");
const database = new DatabaseSync(":memory:");
database.exec("PRAGMA foreign_keys = ON");
database.exec(await readFile(path.join(root, "broker-migrations", "0001_initial.sql"), "utf8"));
database.exec(await readFile(path.join(root, "broker-migrations", "0002_linear_oauth.sql"), "utf8"));
database.exec(await readFile(path.join(root, "broker-migrations", "0003_universal_mcp.sql"), "utf8"));

const db = createSqliteD1(database);
const tenantToken = "broker-tenant-token-that-is-at-least-32-characters";
const now = new Date().toISOString();
database.prepare(
  "INSERT INTO broker_tenants (id, public_origin, token_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?)"
).run("abc-corp", "https://abc-corp.bugspray.io", await hashToken(tenantToken), now, now);

const { privateKey, publicKey } = await generateKeyPair("ES256", { extractable: true });
const privateJwk = JSON.stringify({ ...await exportJWK(privateKey), alg: "ES256", use: "sig" });
const publicJwkValue = { ...await exportJWK(publicKey), alg: "ES256", use: "sig" };
const publicJwk = JSON.stringify(publicJwkValue);
const env = {
  CONTROL_DB: db,
  BUGSPRAY_BROKER_PUBLIC_JWK: publicJwk,
  BUGSPRAY_BROKER_PUBLIC_URL: "https://integrations.bugspray.io",
  BUGSPRAY_BROKER_SIGNING_JWK: privateJwk,
  BUGSPRAY_MCP_PUBLIC_URL: "https://mcp.bugspray.io",
  BUGSPRAY_PORTAL_PUBLIC_URL: "https://bugspray.io",
  BUGSPRAY_GITHUB_APP_ID: "123",
  BUGSPRAY_GITHUB_APP_SLUG: "bugspray",
  BUGSPRAY_GITHUB_APP_PRIVATE_KEY: "-----BEGIN PRIVATE KEY-----\nAA==\n-----END PRIVATE KEY-----",
  BUGSPRAY_LINEAR_CLIENT_ID: "linear-client",
  BUGSPRAY_LINEAR_CLIENT_SECRET: "linear-secret",
  BUGSPRAY_SLACK_CLIENT_ID: "slack-client",
  BUGSPRAY_SLACK_CLIENT_SECRET: "slack-secret"
};

const portalResponse = await broker.fetch!(
  new Request("https://bugspray.io/"),
  env as never,
  {} as never
);
assert.equal(portalResponse.status, 200);
assert.equal(portalResponse.headers.get("X-Bugspray-Surface"), "workspace-portal");
assert.match(await portalResponse.text(), /Open your Bugspray workspace/);

const response = await broker.fetch!(new Request("https://integrations.bugspray.io/internal/slack/authorize", {
  method: "POST",
  headers: {
    Authorization: `Bearer ${tenantToken}`,
    "Content-Type": "application/json",
    "X-Bugspray-Tenant": "abc-corp"
  },
  body: JSON.stringify({ actor: "owner@example.com", state: "a".repeat(64) })
}), env as never, {} as never);
assert.equal(response.status, 200);
const result = await response.json() as { url: string };
const state = new URL(result.url).searchParams.get("state");
assert.ok(state);
const { payload } = await jwtVerify(state, await importJWK(publicJwkValue, "ES256"), {
  audience: "slack",
  issuer: "https://integrations.bugspray.io"
});
assert.equal(payload.tenantId, "abc-corp");
assert.equal(payload.tenantState, "a".repeat(64));
assert.equal(payload.actor, "owner@example.com");
assert.equal(database.prepare("SELECT COUNT(*) AS count FROM oauth_transactions").get()?.count, 1);

const denied = await broker.fetch!(new Request("https://integrations.bugspray.io/internal/slack/authorize", {
  method: "POST",
  headers: {
    Authorization: "Bearer wrong-token-that-is-at-least-32-characters",
    "Content-Type": "application/json",
    "X-Bugspray-Tenant": "abc-corp"
  },
  body: JSON.stringify({ actor: "owner@example.com", state: "a".repeat(64) })
}), env as never, {} as never);
assert.equal(denied.status, 401);

const invalidState = await broker.fetch!(new Request("https://integrations.bugspray.io/internal/slack/authorize", {
  method: "POST",
  headers: {
    Authorization: `Bearer ${tenantToken}`,
    "Content-Type": "application/json",
    "X-Bugspray-Tenant": "abc-corp"
  },
  body: JSON.stringify({ actor: "owner@example.com", state: "not-valid" })
}), env as never, {} as never);
assert.equal(invalidState.status, 400);

// The gate's proxy endpoints reach the real GitHub REST API, so the broker signs an App JWT and
// mints installation tokens against this stand-in. The key has to be a usable PKCS#8 RSA key
// rather than the placeholder the OAuth routes get by with.
const githubApiUrl = "https://github.self-check";
// Where the tarball endpoint's 302 points. GitHub serves archives from a different host than the
// REST API, which is the whole reason the redirect and its Authorization header need handling.
const codeloadOrigin = "https://codeload.self-check";
const githubAppPrivateKey = generateKeyPairSync("rsa", { modulusLength: 2048 })
  .privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const gateEnv = { ...env, BUGSPRAY_GITHUB_APP_PRIVATE_KEY: githubAppPrivateKey, GITHUB_API_URL: githubApiUrl };
const tokenRequests: Array<Record<string, unknown> | null> = [];
const checkRuns = new Map<number, { id: number; head_sha: string; name: string; external_id: string }>();
const gateComments = new Map<number, { id: number; body: string }>();
let nextCheckRunId = 900;
let nextCommentId = 500;
const changedFilePages: number[] = [];
let updatedIssueBody: Record<string, unknown> | null = null;
const rulesWrites: Record<string, unknown>[] = [];

// The archive body, handed out one chunk at a time so the self-check can tell a stream that was
// passed through from one that was read into memory first.
const archiveChunks = [new Uint8Array([0x1f, 0x8b, 1, 2, 3]), new Uint8Array([4, 5, 6, 7, 8])];
let archivePulls = 0;
let archiveDrained = false;
let archiveAuthorization: string | null = "not-requested";
function archiveStream() {
  archivePulls = 0;
  archiveDrained = false;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (archivePulls < archiveChunks.length) {
        controller.enqueue(archiveChunks[archivePulls]!);
        archivePulls += 1;
        return;
      }
      archiveDrained = true;
      controller.close();
    }
  });
}

const originalFetch = globalThis.fetch;
let deliveredLinearResult = "";
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.origin === githubApiUrl) return githubStandIn(url, init);
  if (url.origin === codeloadOrigin) {
    // The pre-signed archive URL authenticates itself. The installation token must not follow it
    // here, whatever the runtime does with Authorization on a cross-origin redirect.
    archiveAuthorization = new Headers(init?.headers).get("authorization");
    return new Response(archiveStream(), { headers: { "Content-Type": "application/x-gzip" } });
  }
  if (url.hostname === "slack.com") {
    return new Response(JSON.stringify({
      ok: true,
      access_token: "xoxb-self-check",
      team: { id: "T_SHARED", name: "Shared workspace" }
    }), { headers: { "Content-Type": "application/json" } });
  }
  if (url.origin === "https://api.linear.app" && url.pathname === "/oauth/token") {
    const request = input instanceof Request ? input : new Request(input, init);
    const body = new URLSearchParams(await request.clone().text());
    const refresh = body.get("grant_type") === "refresh_token";
    return Response.json({
      access_token: refresh ? "linear-access-refreshed" : "linear-access",
      refresh_token: refresh ? "linear-refresh-token-rotated" : "linear-refresh-token",
      expires_in: 3600
    });
  }
  if (url.origin === "https://api.linear.app" && url.pathname === "/oauth/revoke") return new Response(null, { status: 200 });
  if (url.origin === "https://api.linear.app" && url.pathname === "/graphql") {
    return Response.json({ data: {
      organization: { id: "linear-workspace-1", name: "Acme Linear" },
      viewer: { id: "linear-app-user-1" }
    } });
  }
  if (url.origin === "https://abc-corp.bugspray.io") {
    if (url.pathname === "/api/integrations/broker/linear/callback") {
      const request = input instanceof Request ? input : new Request(input, init);
      deliveredLinearResult = String((await request.clone().json() as { result?: unknown }).result || "");
    }
    return new Response(null, { status: 204 });
  }
  throw new Error(`Unexpected fetch in broker self-check: ${url}`);
};

function githubStandIn(url: URL, init: RequestInit | undefined) {
  const method = (init?.method || "GET").toUpperCase();
  const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : null;
  if (url.pathname === "/app/installations/123/access_tokens") {
    tokenRequests.push(body);
    return Response.json({ token: "installation-token" }, { status: 201 });
  }
  if (url.pathname === "/installation/repositories" && method === "GET") return Response.json({ repositories: [{ id: 456, full_name: "acme/widgets", private: true, default_branch: "main" }] });
  if (url.pathname === "/repos/acme/widgets" && method === "GET") return Response.json({ id: 456, full_name: "acme/widgets", default_branch: "main" });
  if (url.pathname === "/repos/acme/widgets/git/ref/heads/main" && method === "GET") return Response.json({ object: { sha: "a".repeat(40), type: "commit" } });
  if (url.pathname.startsWith("/repos/acme/widgets/git/ref/heads/") && method === "GET") return Response.json({ message: "Not Found" }, { status: 404 });
  if (url.pathname === "/repos/acme/widgets/contents/design/rules.json" && method === "PUT") {
    rulesWrites.push(body!);
    if (body?.branch === "protected") return Response.json({ message: "Changes must be made through a pull request." }, { status: 409 });
    return Response.json({ content: { sha: "d".repeat(40) }, commit: { sha: "e".repeat(40) } }, { status: 201 });
  }
  if (url.pathname === `/repos/acme/widgets/git/trees/${"a".repeat(40)}`) return Response.json({ tree: [{ path: "suites.json", type: "blob", mode: "100644", sha: "b".repeat(40), size: 2 }] });
  if (url.pathname === `/repos/acme/widgets/git/blobs/${"b".repeat(40)}`) return new Response("{}");
  if (url.pathname === "/repos/acme/widgets/pulls/80" || url.pathname === "/repos/acme/widgets/pulls/81") {
    return Response.json({ base: { repo: { id: 456 } }, head: { repo: { id: url.pathname.endsWith("/80") ? 456 : 789 } } });
  }
  if (/^\/user\/[123]$/.test(url.pathname)) {
    const id = Number(url.pathname.at(-1));
    return Response.json({ id, login: `dev${id}`, type: "User" });
  }
  if (url.pathname.startsWith("/repos/acme/widgets/collaborators/")) {
    const login = url.pathname.split("/")[5];
    assert.ok(url.pathname.endsWith("/permission"));
    return Response.json({ permission: login === "dev2" ? "read" : "write", user: { id: login === "dev1" ? 1 : 2, login } });
  }
  if (url.pathname === `/repos/acme/widgets/commits/${"a".repeat(40)}/pulls`) {
    return Response.json([{ number: 77, merged_at: "today", merge_commit_sha: "a".repeat(40),
      head: { sha: "b".repeat(40) }, base: { repo: { id: 456 } } }]);
  }
  if (url.pathname === "/repos/acme/widgets/actions/runs/88/attempts/2/jobs") {
    return Response.json({ total_count: 1, jobs: [{ name: "lint", conclusion: "failure" }] });
  }
  if (url.pathname === "/repos/acme/widgets/pulls/77" && method === "GET") {
    return Response.json({
      html_url: "https://github.com/acme/widgets/pull/77",
      base: { repo: { id: 456 } }, head: { sha: "b".repeat(40), repo: { id: 789 } }
    });
  }
  if (url.pathname === "/repos/acme/widgets/pulls/79" && method === "GET") return Response.json({
    state: "open", title: "Synthetic planner PR", body: "Preserve saved views",
    base: { sha: "c".repeat(40), repo: { id: 456, full_name: "acme/widgets" } }, head: { sha: "a".repeat(40) }
  });
  if (url.pathname === "/repos/acme/widgets/pulls/79/files" && method === "GET") return Response.json([
    { filename: "src/new.ts", previous_filename: "src/old.ts", status: "renamed", patch: "@@ -1 +1 @@\n-old\n+new", additions: 1, deletions: 1 }
  ]);
  // Pull request 77 changes two files and fits on one page. Pull request 78 never runs out of
  // pages, which is how a diff larger than GitHub will list looks from here.
  if (url.pathname === "/repos/acme/widgets/pulls/77/files" && method === "GET") {
    return Response.json(Number(url.searchParams.get("page")) === 1
      ? [{ filename: "src/router/views/revenue.vue" }, { filename: "src/features/revenue/totals.ts" }]
      : []);
  }
  if (url.pathname === "/repos/acme/widgets/pulls/78/files" && method === "GET") {
    const page = Number(url.searchParams.get("page"));
    changedFilePages.push(page);
    return Response.json(Array.from({ length: 100 }, (_value, index) => ({ filename: `src/f${page}-${index}.ts` })));
  }
  const archive = url.pathname.match(/^\/repos\/acme\/widgets\/tarball\/([0-9a-f]+)$/);
  if (archive && method === "GET") {
    // GitHub answers with a redirect to a short-lived signed URL rather than the bytes.
    return new Response(null, {
      status: 302,
      headers: { Location: `${codeloadOrigin}/acme/widgets/legacy.tar.gz/${archive[1]}?token=signed` }
    });
  }
  if (url.pathname === "/repos/acme/widgets/check-runs" && method === "POST") {
    nextCheckRunId += 1;
    const created = {
      id: nextCheckRunId,
      head_sha: String(body?.head_sha),
      name: String(body?.name),
      external_id: String(body?.external_id)
    };
    checkRuns.set(created.id, created);
    return Response.json({ ...created, html_url: `https://github.com/acme/widgets/runs/${created.id}` }, { status: 201 });
  }
  const listing = url.pathname.match(/^\/repos\/acme\/widgets\/commits\/([0-9a-f]+)\/check-runs$/);
  if (listing && method === "GET") {
    return Response.json({
      check_runs: [...checkRuns.values()]
        .filter((checkRun) => checkRun.head_sha === listing[1])
        .map((checkRun) => ({ ...checkRun, html_url: `https://github.com/acme/widgets/runs/${checkRun.id}` }))
    });
  }
  const update = url.pathname.match(/^\/repos\/acme\/widgets\/check-runs\/(\d+)$/);
  if (update && method === "PATCH") {
    return Response.json({ id: Number(update[1]), html_url: `https://github.com/acme/widgets/runs/${update[1]}` });
  }
  const thread = url.pathname.match(/^\/repos\/acme\/widgets\/issues\/(\d+)\/comments$/);
  if (thread && method === "GET") {
    return Response.json([...gateComments.values()].map((comment) => ({
      id: comment.id,
      html_url: `https://github.com/acme/widgets/pull/${thread[1]}#issuecomment-${comment.id}`,
      body: comment.body
    })));
  }
  if (thread && method === "POST") {
    nextCommentId += 1;
    gateComments.set(nextCommentId, { id: nextCommentId, body: String(body?.body || "") });
    return Response.json({
      id: nextCommentId,
      html_url: `https://github.com/acme/widgets/pull/${thread[1]}#issuecomment-${nextCommentId}`,
      body: body?.body
    }, { status: 201 });
  }
  const edit = url.pathname.match(/^\/repos\/acme\/widgets\/issues\/comments\/(\d+)$/);
  if (edit && method === "PATCH") {
    const existing = gateComments.get(Number(edit[1]));
    if (!existing) return Response.json({ message: "Not Found" }, { status: 404 });
    existing.body = String(body?.body || "");
    return Response.json({
      id: existing.id,
      html_url: `https://github.com/acme/widgets/pull/77#issuecomment-${existing.id}`,
      body: existing.body
    });
  }
  if (url.pathname === "/repos/acme/widgets/issues/42" && method === "GET") {
    return Response.json({ labels: [{ name: "bug" }, { name: "priority: low" }] });
  }
  if (url.pathname.startsWith("/repos/acme/widgets/labels/") && method === "GET") {
    return Response.json({ name: decodeURIComponent(url.pathname.split("/").at(-1) || "") });
  }
  if (url.pathname === "/repos/acme/widgets/issues/42" && method === "PATCH") {
    updatedIssueBody = body;
    return Response.json({ number: 42 });
  }
  throw new Error(`Unexpected GitHub request in broker self-check: ${method} ${url.pathname}`);
}

try {
  const callback = await broker.fetch!(new Request(
    `https://integrations.bugspray.io/oauth/slack/callback?state=${encodeURIComponent(state)}&code=slack-code`
  ), env as never, {} as never);
  assert.equal(callback.status, 302);
  assert.equal(
    database.prepare("SELECT tenant_id FROM broker_slack_workspaces WHERE team_id = ?").get("T_SHARED")?.tenant_id,
    "abc-corp"
  );

  const linearAuthorize = await broker.fetch!(new Request("https://integrations.bugspray.io/internal/linear/authorize", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${tenantToken}`,
      "Content-Type": "application/json",
      "X-Bugspray-Tenant": "abc-corp"
    },
    body: JSON.stringify({ actor: "owner@example.com", state: "c".repeat(64) })
  }), env as never, {} as never);
  assert.equal(linearAuthorize.status, 200);
  const linearUrl = new URL((await linearAuthorize.json() as { url: string }).url);
  assert.equal(linearUrl.searchParams.get("actor"), "app");
  assert.equal(linearUrl.searchParams.get("scope"), "issues:create,write");
  const linearState = linearUrl.searchParams.get("state");
  assert.ok(linearState);
  const linearCallback = await broker.fetch!(new Request(
    `https://integrations.bugspray.io/oauth/linear/callback?state=${encodeURIComponent(linearState)}&code=linear-code`
  ), env as never, {} as never);
  assert.equal(linearCallback.status, 302);
  assert.equal(
    database.prepare("SELECT tenant_id FROM broker_linear_workspaces WHERE workspace_id = ?").get("linear-workspace-1")?.tenant_id,
    "abc-corp"
  );
  const linearPayload = await jwtVerify(deliveredLinearResult, await importJWK(publicJwkValue, "ES256"), {
    audience: "https://abc-corp.bugspray.io",
    issuer: "https://integrations.bugspray.io"
  });
  assert.equal(linearPayload.payload.kind, "linear");
  assert.equal(linearPayload.payload.workspaceId, "linear-workspace-1");
  assert.equal(linearPayload.payload.refreshToken, "linear-refresh-token");

  const refreshed = await broker.fetch!(new Request("https://integrations.bugspray.io/internal/linear/refresh", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${tenantToken}`,
      "Content-Type": "application/json",
      "X-Bugspray-Tenant": "abc-corp"
    },
    body: JSON.stringify({ workspaceId: "linear-workspace-1", refreshToken: "linear-refresh-token" })
  }), env as never, {} as never);
  assert.equal(refreshed.status, 200);
  assert.equal((await refreshed.json() as { refreshToken: string }).refreshToken, "linear-refresh-token-rotated");

  const revoked = await broker.fetch!(new Request("https://integrations.bugspray.io/internal/linear/revoke", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${tenantToken}`,
      "Content-Type": "application/json",
      "X-Bugspray-Tenant": "abc-corp"
    },
    body: JSON.stringify({
      workspaceId: "linear-workspace-1",
      accessToken: "linear-access-refreshed",
      refreshToken: "linear-refresh-token-rotated"
    })
  }), env as never, {} as never);
  assert.equal(revoked.status, 200);
  assert.equal((await revoked.json() as { revoked: boolean }).revoked, true);

  const replay = await broker.fetch!(new Request(
    `https://integrations.bugspray.io/oauth/slack/callback?state=${encodeURIComponent(state)}&code=slack-code`
  ), env as never, {} as never);
  assert.equal(replay.status, 400);

  const acmeToken = "acme-broker-token-that-is-at-least-32-characters";
  database.prepare(
    "INSERT INTO broker_tenants (id, public_origin, token_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?)"
  ).run("acme", "https://acme.bugspray.io", await hashToken(acmeToken), now, now);
  const acmeAuthorize = await broker.fetch!(new Request("https://integrations.bugspray.io/internal/slack/authorize", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${acmeToken}`,
      "Content-Type": "application/json",
      "X-Bugspray-Tenant": "acme"
    },
    body: JSON.stringify({ actor: "owner@acme.example", state: "b".repeat(64) })
  }), env as never, {} as never);
  const acmeUrl = await acmeAuthorize.json() as { url: string };
  const acmeState = new URL(acmeUrl.url).searchParams.get("state");
  assert.ok(acmeState);
  const crossTenant = await broker.fetch!(new Request(
    `https://integrations.bugspray.io/oauth/slack/callback?state=${encodeURIComponent(acmeState)}&code=slack-code`
  ), env as never, {} as never);
  assert.equal(crossTenant.status, 409);
  assert.equal(
    database.prepare("SELECT tenant_id FROM broker_slack_workspaces WHERE team_id = ?").get("T_SHARED")?.tenant_id,
    "abc-corp"
  );

  // -------------------------------------------------------------------------
  // The pull request gate's proxy endpoints. A brokered tenant holds no GitHub
  // App credentials, so these are the only route it has to a check run or a
  // comment.
  // -------------------------------------------------------------------------

  database.prepare(
    `INSERT INTO broker_github_installations (installation_id, tenant_id, account, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?)`
  ).run(123, "abc-corp", "acme", now, now);

  async function gate(
    pathname: string,
    body: Record<string, unknown>,
    options: { tenant?: string; token?: string } = {}
  ) {
    const response = await broker.fetch!(new Request(`https://integrations.bugspray.io${pathname}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${options.token || tenantToken}`,
        "Content-Type": "application/json",
        "X-Bugspray-Tenant": options.tenant || "abc-corp"
      },
      body: JSON.stringify(body)
    }), gateEnv as never, {} as never);
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  }

  const target = { installationId: 123, repositoryId: 456, repository: "acme/widgets" };
  const headSha = "a".repeat(40);

  // Nothing has been opened yet, so the stranded-check-run lookup finds nothing.
  const missing = await gate("/internal/github/check-runs/find", {
    ...target,
    name: "PR quality gate",
    headSha,
    externalId: "pr_run_1"
  });
  assert.equal(missing.status, 200);
  assert.equal(missing.body.checkRun, null);

  const opened = await gate("/internal/github/check-runs/create", {
    ...target,
    name: "PR quality gate",
    headSha,
    status: "queued",
    detailsUrl: "https://abc-corp.bugspray.io",
    externalId: "pr_run_1",
    output: { title: "Queued", summary: "Bugspray queued the pull request quality gate." }
  });
  assert.equal(opened.status, 201);
  const openedCheckRun = opened.body.checkRun as { id: number; url: string };
  assert.equal(openedCheckRun.url, `https://github.com/acme/widgets/runs/${openedCheckRun.id}`);

  const found = await gate("/internal/github/check-runs/find", {
    ...target,
    name: "PR quality gate",
    headSha,
    externalId: "pr_run_1"
  });
  assert.deepEqual(found.body.checkRun, openedCheckRun, "the check run the gate stranded is recoverable by external id");

  const concluded = await gate("/internal/github/check-runs/update", {
    ...target,
    checkRunId: openedCheckRun.id,
    status: "completed",
    conclusion: "success",
    output: { title: "No regressions", summary: "No impacted route reproduced a known finding." }
  });
  assert.equal(concluded.status, 200);
  assert.equal((concluded.body.checkRun as { id: number }).id, openedCheckRun.id);

  const updatedIssue = await gate("/internal/github/issues/update", {
    ...target,
    issueNumber: 42,
    severity: 9,
    status: "fixed"
  });
  assert.equal(updatedIssue.status, 200);
  assert.deepEqual(updatedIssueBody, {
    state: "closed",
    state_reason: "completed",
    labels: ["bug", "priority: critical"]
  });

  const head = await gate("/internal/github/pull-request/head", { ...target, pullRequestNumber: 77 });
  assert.equal(head.status, 200);
  assert.deepEqual(head.body, { baseRepositoryId: 456, headRepositoryId: 789, headSha: "b".repeat(40), url: "https://github.com/acme/widgets/pull/77" });

  const emptyThread = await gate("/internal/github/comments/list", { ...target, pullRequestNumber: 77 });
  assert.deepEqual(emptyThread.body.comments, []);

  const commented = await gate("/internal/github/comments/create", {
    ...target,
    pullRequestNumber: 77,
    body: "<!-- bugspray-pr-gate -->\nRunning."
  });
  assert.equal(commented.status, 201);
  const publishedComment = commented.body.comment as { id: number; url: string; body: string };
  assert.match(publishedComment.body, /bugspray-pr-gate/);
  assert.deepEqual(
    (await gate("/internal/github/comments/list", { ...target, pullRequestNumber: 77 })).body.comments,
    [publishedComment],
    "the gate can recover its own comment from the thread"
  );

  const rewritten = await gate("/internal/github/comments/update", {
    ...target,
    commentId: publishedComment.id,
    body: "<!-- bugspray-pr-gate -->\nPassed."
  });
  assert.equal(rewritten.status, 200);
  assert.match(String((rewritten.body.comment as { body: string }).body), /Passed/);

  // A comment somebody deleted reports as gone rather than as an error, so the gate writes a new
  // one instead of failing the publish.
  const deleted = await gate("/internal/github/comments/update", { ...target, commentId: 4242, body: "gone" });
  assert.equal(deleted.status, 200);
  assert.equal(deleted.body.comment, null);

  // -------------------------------------------------------------------------
  // What the gate analyses: the changed files, and the tree at the head commit.
  // -------------------------------------------------------------------------

  const changed = await gate("/internal/github/pull-request/files", { ...target, pullRequestNumber: 77 });
  assert.equal(changed.status, 200);
  assert.deepEqual(changed.body, {
    files: ["src/router/views/revenue.vue", "src/features/revenue/totals.ts"],
    truncated: false
  });

  // A pull request with more changed files than GitHub will list says so. Reporting the short list
  // as complete would have the gate clear a diff it never saw.
  const huge = await gate("/internal/github/pull-request/files", { ...target, pullRequestNumber: 78 });
  assert.equal(huge.status, 200);
  assert.equal((huge.body.files as string[]).length, 3000, "paging stops at GitHub's own 3000 file ceiling");
  assert.equal(huge.body.truncated, true, "a diff past the ceiling is reported truncated, not silently short");
  assert.deepEqual(changedFilePages, Array.from({ length: 30 }, (_value, index) => index + 1));

  // The archive is proxied as a stream. `gate` cannot be used: it parses JSON.
  const tarballResponse = await broker.fetch!(new Request(
    "https://integrations.bugspray.io/internal/github/repository/tarball",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tenantToken}`,
        "Content-Type": "application/json",
        "X-Bugspray-Tenant": "abc-corp"
      },
      body: JSON.stringify({ ...target, ref: headSha })
    }
  ), gateEnv as never, {} as never);
  assert.equal(tarballResponse.status, 200);
  assert.equal(tarballResponse.headers.get("content-type"), "application/gzip");
  assert.equal(archiveAuthorization, null, "the installation token never travels to the archive host");
  // The broker answered before the archive finished arriving, which it could not have done if it
  // had buffered the body. Reading it afterwards still yields every byte, in order.
  assert.equal(archiveDrained, false, "the broker responded without draining the archive first");
  assert.ok(archivePulls < archiveChunks.length, `the archive was consumed ahead of the reader (${archivePulls})`);
  assert.deepEqual(
    new Uint8Array(await tarballResponse.arrayBuffer()),
    new Uint8Array([...archiveChunks[0]!, ...archiveChunks[1]!]),
    "the archive bytes are passed through unchanged"
  );
  assert.equal(archiveDrained, true, "the reader drained the upstream stream itself");

  // A ref that is not a commit SHA is refused before an installation token is minted for it.
  assert.equal((await gate("/internal/github/repository/tarball", { ...target, ref: "main" })).status, 400);
  assert.equal((await gate("/internal/github/repository/tarball", { ...target })).status, 400);

  // Every token the gate's calls mint through the broker is pinned to the connected repository and
  // to the one permission that call needs. `checks: write` cannot reach the issue path, and reading
  // the tree cannot reach anything but this one repository's contents.
  assert.ok(tokenRequests.length > 0);
  assert.equal(tokenRequests.every(Boolean), true, "no installation token is minted without a scope");
  assert.deepEqual(
    tokenRequests.map((tokenBody) => tokenBody!.repository_ids),
    tokenRequests.map(() => [456]),
    "tokens are scoped to the connected repository"
  );
  assert.deepEqual(
    [...new Set(tokenRequests.map((tokenBody) => JSON.stringify(tokenBody!.permissions)))].sort(),
    ['{"checks":"write"}', '{"contents":"read"}', '{"issues":"write"}', '{"pull_requests":"read"}', '{"pull_requests":"write"}']
  );
  const archiveTokens = tokenRequests.filter(
    (tokenBody) => JSON.stringify(tokenBody?.permissions) === '{"contents":"read"}'
  );
  assert.deepEqual(
    archiveTokens.map((tokenBody) => tokenBody!.repository_ids),
    [[456]],
    "the archive minted exactly one token for exactly one repository"
  );

  const writer = (githubUserId: number, pullRequestNumber?: number) =>
    gate("/internal/github/repository/preflight-writer", { ...target, githubUserId, pullRequestNumber });
  assert.deepEqual((await writer(1, 80)).body, { status: "writer", login: "dev1" });
  assert.deepEqual(tokenRequests.at(-1), {
    repository_ids: [456], permissions: { administration: "read", metadata: "read", pull_requests: "read" }
  });
  assert.deepEqual((await writer(1, 81)).body, { status: "fork" });
  assert.deepEqual((await writer(2)).body, { status: "not_writer" });
  assert.deepEqual((await writer(3)).body, { status: "not_writer" }, "recycled login");
  assert.deepEqual(tokenRequests.at(-1), { repository_ids: [456], permissions: { administration: "read", metadata: "read" } });

  const drift = await gate("/internal/github/preflight-drift", { ...target, run: { id: 88, run_attempt: 2, head_sha: headSha } });
  assert.deepEqual(drift.body, { pr: 77, head: "b".repeat(40),
    failures: [{ name: "lint", step: "unknown", labels: [], versions: null }] });
  assert.deepEqual(tokenRequests.at(-1), { repository_ids: [456], permissions: { actions: "read", pull_requests: "read", contents: "read" } });

  const importedManifest = await gate("/internal/github/repository/manifest", { ...target, candidate: headSha, path: "suites.json" });
  assert.equal(importedManifest.status, 200);
  assert.deepEqual(importedManifest.body, { status: "found", text: "{}", blobSha: "b".repeat(40) });
  assert.equal((await gate("/internal/github/repository/manifest", { ...target, candidate: "main", path: "suites.json" })).status, 400);

  const plannerEvidence = await gate("/internal/github/pull-request/suite-evidence", { ...target, pullRequestNumber: 79, candidate: headSha });
  assert.equal(plannerEvidence.status, 200);
  assert.deepEqual(plannerEvidence.body.candidate, { baseCommit: "c".repeat(40), headCommit: headSha });
  assert.equal((plannerEvidence.body.changes as { oldPath: string }[])[0].oldPath, "src/old.ts");
  assert.equal((await gate("/internal/github/pull-request/suite-evidence", { ...target, pullRequestNumber: 79, candidate: "main" })).status, 400);
  // Another tenant cannot borrow this installation, whichever gate endpoint it asks through.
  for (const pathname of [
    "/internal/github/check-runs/find",
    "/internal/github/check-runs/create",
    "/internal/github/check-runs/update",
    "/internal/github/comments/list",
    "/internal/github/comments/create",
    "/internal/github/comments/update",
    "/internal/github/issues/update",
    "/internal/github/pull-request/head",
    "/internal/github/pull-request/suite-evidence",
    "/internal/github/pull-request/files",
    "/internal/github/repository/tarball",
    "/internal/github/repository/manifest",
    "/internal/github/repository/lookup",
    "/internal/github/preflight-drift",
    "/internal/github/repository/preflight-writer",
    "/internal/github/repository/head",
    "/internal/github/repository/rules-export"
  ]) {
    const borrowed = await gate(pathname, {
      ...target,
      name: "PR quality gate",
      headSha,
      ref: headSha,
      externalId: "pr_run_1",
      status: "queued",
      checkRunId: openedCheckRun.id,
      commentId: publishedComment.id,
      pullRequestNumber: 77,
      issueNumber: 42,
      severity: 9,
      status: "fixed",
      body: "borrowed"
    }, { tenant: "acme", token: acmeToken });
    assert.equal(borrowed.status, 403, `${pathname} refuses another tenant's installation`);
    assert.match(String(borrowed.body.error), /does not belong to this tenant/);
  }

  // -------------------------------------------------------------------------
  // Design rule sets: repository lookup, branch head, and the one rules.json write.
  // -------------------------------------------------------------------------
  const lookedUp = await gate("/internal/github/repository/lookup", { installationId: 123, repository: "ACME/Widgets" });
  assert.deepEqual(lookedUp, { status: 200, body: { id: 456, fullName: "acme/widgets", defaultBranch: "main" } });
  assert.equal((await gate("/internal/github/repository/lookup", { installationId: 123, repository: "acme/other" })).status, 404);
  assert.deepEqual((await gate("/internal/github/repository/head", target)).body, { commit: headSha, branch: "main" });
  const missingBranch = await gate("/internal/github/repository/head", { ...target, branch: "gone" });
  assert.equal(missingBranch.status, 404);
  assert.match(String(missingBranch.body.error), /Branch gone does not exist in acme\/widgets/);

  const rulesManifest = JSON.stringify({ version: 1, owner: "acorn-ui", rules: [{ id: "forms/primary-button", summary: "One primary action per form.", source: "forms.md#primary", priority: "P1", enforcement: "agent", agent: { check: "Count primary buttons." } }] });
  const rulesExport = { ...target, branch: "main", path: "design/rules.json", content: rulesManifest, message: "Update rules.json from Bugspray (acorn-ui @ r1)", expectedBlobSha: null };
  const tokensBeforeExport = tokenRequests.length;
  const exported = await gate("/internal/github/repository/rules-export", rulesExport);
  assert.deepEqual(exported, { status: 200, body: { commit: "e".repeat(40), blobSha: "d".repeat(40) } });
  assert.equal(rulesWrites.length, 1);
  assert.equal(Buffer.from(String(rulesWrites[0].content), "base64").toString("utf8"), rulesManifest, "content is sent as UTF-8 base64");
  assert.equal(rulesWrites[0].sha, undefined, "a new file is created without a blob SHA");
  const exportTokens = tokenRequests.slice(tokensBeforeExport);
  assert.deepEqual(exportTokens, [{ repository_ids: [456], permissions: { contents: "write" } }], "one contents: write token, minted for the export alone and pinned to the repository");

  const replaced = await gate("/internal/github/repository/rules-export", { ...rulesExport, expectedBlobSha: "d".repeat(40) });
  assert.equal(replaced.status, 200);
  assert.equal(rulesWrites[1].sha, "d".repeat(40), "a replacement names the blob it replaces");
  const protectedBranch = await gate("/internal/github/repository/rules-export", { ...rulesExport, branch: "protected" });
  assert.equal(protectedBranch.status, 409);
  assert.match(String(protectedBranch.body.error), /branch protected of acme\/widgets.*pull request/);

  // Nothing but a design rule manifest at a .json path in a repository of this installation is ever written.
  const writesBeforeRefusals = rulesWrites.length, tokensBeforeRefusals = tokenRequests.length;
  for (const refused of [
    { ...rulesExport, path: ".github/workflows/ci.yml" },
    { ...rulesExport, path: "../rules.json" },
    { ...rulesExport, content: "{\"version\":1}" },
    { ...rulesExport, content: "not json" },
    { ...rulesExport, branch: "../main" },
    { ...rulesExport, expectedBlobSha: "main" }
  ]) assert.equal((await gate("/internal/github/repository/rules-export", refused)).status, 400, JSON.stringify({ ...refused, content: refused.content.slice(0, 20) }));
  const foreignRepository = await gate("/internal/github/repository/rules-export", { ...rulesExport, repositoryId: 999 });
  assert.equal(foreignRepository.status, 403, "a repository ID outside the installation's repository is refused");
  assert.equal(rulesWrites.length, writesBeforeRefusals, "refused exports never reach the Contents API");
  assert.ok(tokenRequests.slice(tokensBeforeRefusals).every(token => JSON.stringify(token) === JSON.stringify({ repository_ids: [999], permissions: { contents: "write" } })), "only the repository-mismatch probe minted a token");
  assert.deepEqual(
    database.prepare("SELECT target, status FROM broker_audit_events WHERE tenant_id = 'abc-corp' AND action = 'EXPORT_DESIGN_RULES' ORDER BY rowid").all()
      .map((row) => `${row.target} ${row.status}`),
    ["acme/widgets:design/rules.json@main 200", "acme/widgets:design/rules.json@main 200", "acme/widgets:design/rules.json@protected 409",
      "acme/widgets:.github/workflows/ci.yml@main 400", "acme/widgets:../rules.json@main 400", "acme/widgets:design/rules.json@main 400",
      "acme/widgets:design/rules.json@main 400", "acme/widgets:design/rules.json@../main 400", "acme/widgets:design/rules.json@main 400",
      "acme/widgets:design/rules.json@main 403"],
    "every export attempt on the tenant's installation is audited with its outcome, refused or not"
  );

  // Input is validated before anything reaches GitHub.
  assert.equal((await gate("/internal/github/check-runs/create", {
    installationId: 123,
    name: "PR quality gate",
    headSha,
    status: "queued"
  })).status, 400, "a check run without a repository is refused");
  assert.equal((await gate("/internal/github/check-runs/create", {
    ...target,
    name: "PR quality gate",
    headSha: "not-a-sha",
    status: "queued"
  })).status, 400, "a check run head commit is validated");
  assert.equal((await gate("/internal/github/check-runs/update", {
    ...target,
    checkRunId: openedCheckRun.id,
    status: "completed"
  })).status, 400, "a completed check run without a conclusion is refused");
  assert.equal((await gate("/internal/github/comments/create", {
    ...target,
    pullRequestNumber: 0,
    body: "hello"
  })).status, 400, "a comment needs a pull request number");
  assert.equal((await gate("/internal/github/comments/create", {
    ...target,
    pullRequestNumber: 77,
    body: ""
  })).status, 400, "an empty comment body is refused");

  // The writes are audited the way issue creation is; the reads are not, matching /repositories.
  assert.deepEqual(
    database.prepare(
      `SELECT action, status FROM broker_audit_events
        WHERE tenant_id = 'abc-corp' AND (action LIKE '%CHECK_RUN' OR action LIKE '%PR_COMMENT')
        ORDER BY rowid`
    ).all().map((row) => ({ action: String(row.action), status: Number(row.status) })),
    [
      { action: "CREATE_GITHUB_CHECK_RUN", status: 201 },
      { action: "UPDATE_GITHUB_CHECK_RUN", status: 200 },
      { action: "CREATE_GITHUB_PR_COMMENT", status: 201 },
      { action: "UPDATE_GITHUB_PR_COMMENT", status: 200 },
      { action: "UPDATE_GITHUB_PR_COMMENT", status: 404 }
    ]
  );
  assert.deepEqual(
    database.prepare(
      "SELECT action, status FROM broker_audit_events WHERE tenant_id = 'abc-corp' AND action = 'UPDATE_GITHUB_ISSUE'"
    ).all().map((row) => ({ action: String(row.action), status: Number(row.status) })),
    [{ action: "UPDATE_GITHUB_ISSUE", status: 200 }]
  );

  // The archive is the one read that is audited: it takes source out of GitHub, so it has to be as
  // visible as a write. The refused refs never reached GitHub, so they never reached the trail.
  assert.deepEqual(
    database.prepare(
      "SELECT target, status FROM broker_audit_events WHERE tenant_id = 'abc-corp' AND action = 'READ_GITHUB_TARBALL'"
    ).all().map((row) => ({ target: String(row.target), status: Number(row.status) })),
    [{ target: `acme/widgets@${headSha}`, status: 200 }]
  );
} finally {
  globalThis.fetch = originalFetch;
}

database.prepare("INSERT INTO broker_slack_workspaces (team_id, tenant_id, team_name, created_at, updated_at) VALUES ('TSLACK','abc-corp','Acme',?,?)").run(now, now);
const slackSecret = "synthetic-slack-signing-secret";
const slackTimestamp = String(Math.floor(Date.now() / 1000));
const interaction = { type: "block_actions", team: { id: "TSLACK" }, user: { id: "UALEX" }, tenantId: "untrusted-other-tenant" };
const slackBody = new URLSearchParams({ payload: JSON.stringify(interaction) }).toString();
const slackSignature = "v0=" + createHmac("sha256", slackSecret).update(`v0:${slackTimestamp}:${slackBody}`).digest("hex");
let slackForwarded = 0;
globalThis.fetch = async (input, init) => {
  slackForwarded++;
  assert.equal(String(input), "https://abc-corp.bugspray.io/api/integrations/broker/slack/actions");
  const signed = JSON.parse(String(init?.body)).result;
  const { payload } = await jwtVerify(signed, publicKey, { audience: "https://abc-corp.bugspray.io", issuer: env.BUGSPRAY_BROKER_PUBLIC_URL });
  assert.equal(payload.kind, "slack_action");
  assert.equal(payload.tenantId, "abc-corp");
  assert.deepEqual(payload.interaction, interaction);
  return Response.json({});
};
try {
  const request = (signature = slackSignature, body = slackBody) => new Request("https://integrations.bugspray.io/api/integrations/slack/actions", {
    method: "POST", body, headers: { "Content-Type": "application/x-www-form-urlencoded", "X-Slack-Request-Timestamp": slackTimestamp, "X-Slack-Signature": signature }
  });
  const slackEnv = { ...env, BUGSPRAY_SLACK_SIGNING_SECRET: slackSecret };
  assert.equal((await broker.fetch!(request(), slackEnv as never, {} as never)).status, 200);
  assert.equal((await broker.fetch!(request("v0=" + "0".repeat(64)), slackEnv as never, {} as never)).status, 401);
  assert.equal((await broker.fetch!(request(slackSignature, slackBody.replace("UALEX", "UMALLORY")), slackEnv as never, {} as never)).status, 401);
  assert.equal(slackForwarded, 1, "Only signed interactions reach the owning tenant");
  database.prepare("UPDATE broker_tenants SET active=0 WHERE id='abc-corp'").run();
  assert.equal((await broker.fetch!(request(), slackEnv as never, {} as never)).status, 403);
} finally { globalThis.fetch = originalFetch; }

// Tenant-owned Slack apps use independent credentials through the same authenticated broker routes.
database.prepare("UPDATE broker_tenants SET active=1 WHERE id='abc-corp'").run();
const internalTenant = "internal-team";
const internalToken = "internal-tenant-token-at-least-32-characters";
const internalOrigin = "https://internal-team.bugspray.io";
database.prepare("INSERT INTO broker_tenants (id, public_origin, token_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
  .run(internalTenant, internalOrigin, await hashToken(internalToken), now, now);
const internalApp = { clientId: "internal-client", clientSecret: "internal-client-secret", signingSecret: "internal-signing-secret" };
const internalEnv = { ...env, BUGSPRAY_SLACK_SIGNING_SECRET: slackSecret, BUGSPRAY_SLACK_APP_INTERNAL_TEAM: JSON.stringify(internalApp) };
const authorizeSlack = (bindings = internalEnv, tenantId = internalTenant, token = internalToken) => broker.fetch!(
  new Request(`${env.BUGSPRAY_BROKER_PUBLIC_URL}/internal/slack/authorize`, {
    method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "X-Bugspray-Tenant": tenantId },
    body: JSON.stringify({ actor: "owner@example.com", state: "d".repeat(64) })
  }), bindings as never, {} as never);
const authorization = await authorizeSlack();
assert.equal(authorization.status, 200);
const internalInstallUrl = new URL((await authorization.json() as { url: string }).url);
assert.equal(internalInstallUrl.searchParams.get("client_id"), internalApp.clientId);
assert.equal(internalInstallUrl.searchParams.get("redirect_uri"), `${env.BUGSPRAY_BROKER_PUBLIC_URL}/oauth/slack/callback`);
const sharedAuthorization = await authorizeSlack(internalEnv, "abc-corp", tenantToken);
assert.equal(new URL((await sharedAuthorization.json() as { url: string }).url).searchParams.get("client_id"), env.BUGSPRAY_SLACK_CLIENT_ID);

let internalExchanges = 0;
let internalDeliveries = 0;
globalThis.fetch = async (input, init) => {
  const url = new URL(String(input));
  if (url.origin === "https://slack.com") {
    internalExchanges++;
    assert.equal(new Headers(init?.headers).get("authorization"), `Basic ${btoa(`${internalApp.clientId}:${internalApp.clientSecret}`)}`);
    return Response.json({ ok: true, access_token: "internal-bot-token", team: { id: "TINTERNAL", name: "Internal workspace" } });
  }
  assert.equal(url.origin, internalOrigin);
  const { payload: delivered } = await jwtVerify(JSON.parse(String(init?.body)).result, publicKey, {
    audience: internalOrigin, issuer: env.BUGSPRAY_BROKER_PUBLIC_URL
  });
  assert.equal(delivered.tenantId, internalTenant);
  internalDeliveries++;
  if (url.pathname.endsWith("/callback")) {
    assert.equal(delivered.accessToken, "internal-bot-token");
    return new Response(null, { status: 204 });
  }
  assert.equal(delivered.kind, "slack_action");
  return Response.json({});
};
try {
  const internalCallback = () => new Request(`${env.BUGSPRAY_BROKER_PUBLIC_URL}/oauth/slack/callback?${new URLSearchParams({
    state: internalInstallUrl.searchParams.get("state")!, code: "internal-code"
  })}`);
  assert.equal((await broker.fetch!(internalCallback(), internalEnv as never, {} as never)).status, 302);
  assert.equal(database.prepare("SELECT tenant_id FROM broker_slack_workspaces WHERE team_id='TINTERNAL'").get()?.tenant_id, internalTenant);
  assert.equal((await broker.fetch!(internalCallback(), internalEnv as never, {} as never)).status, 400);
  assert.equal(internalExchanges, 1, "A replay cannot exchange a code or deliver credentials twice");

  const internalAction = (secret: string, teamId = "TINTERNAL") => {
    const body = new URLSearchParams({ payload: JSON.stringify({ type: "block_actions", team: { id: teamId }, user: { id: "UALEX" } }) }).toString();
    const signature = "v0=" + createHmac("sha256", secret).update(`v0:${slackTimestamp}:${body}`).digest("hex");
    return new Request(`${env.BUGSPRAY_BROKER_PUBLIC_URL}/api/integrations/slack/actions`, {
      method: "POST", body, headers: { "Content-Type": "application/x-www-form-urlencoded",
        "X-Slack-Request-Timestamp": slackTimestamp, "X-Slack-Signature": signature }
    });
  };
  assert.equal((await broker.fetch!(internalAction(internalApp.signingSecret), internalEnv as never, {} as never)).status, 200);
  assert.equal((await broker.fetch!(internalAction(slackSecret), internalEnv as never, {} as never)).status, 401);
  assert.equal((await broker.fetch!(internalAction(internalApp.signingSecret, "TSLACK"), internalEnv as never, {} as never)).status, 401);
  assert.equal(internalDeliveries, 2, "Only the internal OAuth callback and its authenticated action reach the tenant");

  for (const invalid of ["", "not-json", "null", JSON.stringify({ ...internalApp, signingSecret: "" })]) {
    const invalidEnv = { ...internalEnv, BUGSPRAY_SLACK_APP_INTERNAL_TEAM: invalid };
    const invalidAuthorization = await authorizeSlack(invalidEnv);
    assert.equal(invalidAuthorization.status, 500);
    assert.deepEqual(await invalidAuthorization.json(), { error: "tenant_slack_app_config_invalid" });
    assert.equal((await broker.fetch!(internalAction(slackSecret), invalidEnv as never, {} as never)).status, 500);
    assert.equal((await authorizeSlack(invalidEnv, "abc-corp", tenantToken)).status, 200, "An invalid tenant secret cannot disable another tenant");
  }
  database.prepare("UPDATE broker_tenants SET active=0 WHERE id=?").run(internalTenant);
  assert.equal((await broker.fetch!(internalAction(internalApp.signingSecret), internalEnv as never, {} as never)).status, 403);
  assert.equal(internalDeliveries, 2, "Invalid or inactive configurations never forward interactions");
} finally { globalThis.fetch = originalFetch; }

// Mentions use the shared app's one callback URL or a tenant-owned app's scoped callback.
database.prepare("UPDATE broker_tenants SET active=1 WHERE id IN ('abc-corp','internal-team')").run();
database.prepare("INSERT OR IGNORE INTO broker_slack_workspaces (team_id,tenant_id,team_name,created_at,updated_at) VALUES ('TINTERNAL','internal-team','Internal',?,?)").run(now,now);
const mentionTimestamp=String(Math.floor(Date.now()/1000));
const mentionBody=JSON.stringify({type:'event_callback',team_id:'TSLACK',api_app_id:'AAPP',event_id:'EvMention',
  event:{type:'app_mention',user:'UALEX',channel:'CISSUES',ts:'123.456',text:'<@UBOT> retest finding 7'},tenantId:'untrusted'});
const dmBody=JSON.stringify({...JSON.parse(mentionBody),event_id:'EvDM',
  event:{type:'message',channel_type:'im',user:'UALEX',channel:'DALEX',ts:'123.457',text:'retest finding 7'}});
const mentionRequest=(body=mentionBody,secret=slackSecret,suffix='',timestamp=mentionTimestamp)=>new Request(`${env.BUGSPRAY_BROKER_PUBLIC_URL}/api/integrations/slack/events${suffix}`,{
  method:'POST',body,headers:{'Content-Type':'application/json','X-Slack-Request-Timestamp':timestamp,
    'X-Slack-Signature':'v0='+createHmac('sha256',secret).update(`v0:${timestamp}:${body}`).digest('hex')}});
let mentionForwards=0;
globalThis.fetch=async(input,init)=>{
  mentionForwards++;
  const url=String(input);
  assert.match(url,/\/api\/integrations\/broker\/slack\/agent$/);
  const {payload: forwarded}=await jwtVerify(JSON.parse(String(init?.body)).result,publicKey,{audience:new URL(url).origin,issuer:env.BUGSPRAY_BROKER_PUBLIC_URL});
  assert.equal(forwarded.kind,'slack_agent');
  assert.equal(forwarded.tenantId,url.includes('internal-team')?'internal-team':'abc-corp');
  const delivery=forwarded.delivery as {body:string;timestamp:string;signature:string};
  assert.equal(delivery.timestamp,mentionTimestamp);
  assert.equal(new Headers(init?.headers).get('x-slack-signature'),null,'Original signature stays inside the broker assertion');
  if(forwarded.surface==='events')assert.equal(JSON.parse(delivery.body).event.type,delivery.body===dmBody?'message':'app_mention');
  else assert.equal(JSON.parse(new URLSearchParams(delivery.body).get('payload')!).actions[0].action_id,'slack_regenerate');
  return Response.json({ok:true});
};
try{
  const mentionEnv={...internalEnv,BUGSPRAY_SLACK_SIGNING_SECRET:slackSecret};
  assert.equal((await broker.fetch!(mentionRequest(),mentionEnv as never,{} as never)).status,200);
  assert.equal(mentionForwards,1);
  assert.equal((await broker.fetch!(mentionRequest(mentionBody,'wrong'),mentionEnv as never,{} as never)).status,401);
  assert.equal((await broker.fetch!(mentionRequest(mentionBody,slackSecret,'/internal-team'),mentionEnv as never,{} as never)).status,401);
  assert.equal((await broker.fetch!(mentionRequest(mentionBody,internalApp.signingSecret,'/internal-team'),mentionEnv as never,{} as never)).status,403);
  assert.equal((await broker.fetch!(mentionRequest(mentionBody,slackSecret,'/missing'),mentionEnv as never,{} as never)).status,403);
  assert.equal((await broker.fetch!(mentionRequest(mentionBody,slackSecret,'',String(Number(mentionTimestamp)-400)),mentionEnv as never,{} as never)).status,401);
  const challenge=JSON.stringify({type:'url_verification',challenge:'verify-this-url'});
  const verified=await broker.fetch!(mentionRequest(challenge),mentionEnv as never,{} as never);
  assert.deepEqual(await verified.json(),{challenge:'verify-this-url'});
  assert.equal((await broker.fetch!(mentionRequest(challenge,internalApp.signingSecret,'/internal-team'),mentionEnv as never,{} as never)).status,200);
  assert.equal(mentionForwards,1,'Only authenticated mentions reach a tenant; URL challenges stay at the broker');
  assert.equal((await broker.fetch!(mentionRequest(dmBody),mentionEnv as never,{} as never)).status,200);
  assert.equal(mentionForwards,2,'Signed DM events use the same workspace-to-tenant route');
  assert.equal((await broker.fetch!(mentionRequest('x'.repeat(65537)),mentionEnv as never,{} as never)).status,413);
  const internalBody=mentionBody.replace('TSLACK','TINTERNAL');
  assert.equal((await broker.fetch!(mentionRequest(internalBody,internalApp.signingSecret,'/internal-team'),mentionEnv as never,{} as never)).status,200);
  assert.equal((await broker.fetch!(mentionRequest(internalBody,slackSecret),mentionEnv as never,{} as never)).status,401);
  const regenerateBody=new URLSearchParams({payload:JSON.stringify({type:'block_actions',team:{id:'TSLACK'},actions:[{action_id:'slack_regenerate'}]})}).toString();
  const regenerateSignature='v0='+createHmac('sha256',slackSecret).update(`v0:${mentionTimestamp}:${regenerateBody}`).digest('hex');
  assert.equal((await broker.fetch!(new Request(`${env.BUGSPRAY_BROKER_PUBLIC_URL}/api/integrations/slack/actions`,{
    method:'POST',body:regenerateBody,headers:{'Content-Type':'application/x-www-form-urlencoded','X-Slack-Request-Timestamp':mentionTimestamp,'X-Slack-Signature':regenerateSignature}
  }),mentionEnv as never,{} as never)).status,200);
  const mentionInstall=await broker.fetch!(new Request(`${env.BUGSPRAY_BROKER_PUBLIC_URL}/internal/slack/authorize`,{
    method:'POST',headers:{Authorization:`Bearer ${tenantToken}`,'Content-Type':'application/json','X-Bugspray-Tenant':'abc-corp'},
    body:JSON.stringify({actor:'owner@example.com',state:'e'.repeat(64),mentions:true})
  }),mentionEnv as never,{} as never);
  const agentScopes = new URL((await mentionInstall.json() as {url:string}).url).searchParams.get('scope')!.split(',');
  assert.ok(agentScopes.includes('app_mentions:read'));
  assert.ok(agentScopes.includes('im:history'));
  assert.equal(sharedAuthorization.status,200,'Existing shared-app installation remains supported');
}finally{globalThis.fetch=originalFetch;}
console.log('Slack mention broker routing checks passed');

database.close();

// Webhook routes: the legacy single-tenant vars keep their exact route; the list form binds only GITHUB_WEBHOOK_TENANT_* services.
const webhookFetcher = { fetch: async () => new Response(null) } as unknown as Fetcher;
const routesFor = (bindings: Record<string, unknown>) => githubWebhookRoutes(bindings as never);
assert.deepEqual(routesFor({}), []);
assert.deepEqual(routesFor({ GITHUB_WEBHOOK_TENANT: webhookFetcher, BUGSPRAY_GITHUB_WEBHOOK_TENANT_ID: "syncly", BUGSPRAY_GITHUB_WEBHOOK_INSTALLATION_ID: "146993279" }),
  [{ tenantId: "syncly", installationId: "146993279", fetcher: webhookFetcher }]);
assert.deepEqual(routesFor({
  GITHUB_WEBHOOK_TENANT_SYNCLY: webhookFetcher, GITHUB_WEBHOOK_TENANT_ES_CONSULTING: webhookFetcher,
  BUGSPRAY_GITHUB_WEBHOOK_ROUTES: JSON.stringify([
    { tenantId: "syncly", installationId: "1", binding: "GITHUB_WEBHOOK_TENANT_SYNCLY" },
    { tenantId: "es-consulting", installationId: "2", binding: "GITHUB_WEBHOOK_TENANT_ES_CONSULTING" }
  ])
}), [
  { tenantId: "syncly", installationId: "1", fetcher: webhookFetcher },
  { tenantId: "es-consulting", installationId: "2", fetcher: webhookFetcher }
]);
assert.deepEqual(routesFor({ BUGSPRAY_GITHUB_WEBHOOK_ROUTES: "not json" }), []);
const foreignBinding = routesFor({ CONTROL_DB: webhookFetcher, GITHUB_WEBHOOK_TENANT_MISSING: undefined,
  BUGSPRAY_GITHUB_WEBHOOK_ROUTES: JSON.stringify([
    { tenantId: "syncly", installationId: "1", binding: "CONTROL_DB" },
    { tenantId: "other", installationId: "2", binding: "GITHUB_WEBHOOK_TENANT_MISSING" }
  ]) });
assert.deepEqual(foreignBinding.map((route) => route.fetcher), [undefined, undefined], "Routes never reach non-webhook or absent bindings");
// The tenant needs the failing step's code; free-text 5xx details stay inside the broker.
assert.equal(brokerErrorMessage(500, "records_github_http_403"), "records_github_http_403");
assert.equal(brokerErrorMessage(500, "GitHub said: https://api.github.com/x?token=secret"), "The integration broker could not complete the request.");
assert.equal(brokerErrorMessage(400, "Records pilot is not enabled for this tenant."), "Records pilot is not enabled for this tenant.");
console.log("integration broker worker self-check passed");
