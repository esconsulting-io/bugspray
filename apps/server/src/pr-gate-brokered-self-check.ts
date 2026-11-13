import { routesManifestTree } from "./pr-gate-routes-tree-fixture.js";
// The pull request quality gate on a brokered tenant.
//
// Every other gate self-check hands the deployment a GitHub App config, which is exactly why the
// brokered path could ship without existing: a hosted tenant holds no App id, no slug and no
// private key, because the App's private key lives only on the integration broker. This one runs
// the whole gate on a tenant configured the way syncly.bugspray.io is -- a webhook secret and a
// broker, and nothing else -- against the real broker worker over a stubbed GitHub API.

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { once } from "node:events";
import { createHmac, generateKeyPairSync } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { exportJWK, generateKeyPair } from "jose";
import type { PrRunDetail, PrRunImpact } from "../../shared/types.js";
import brokerWorker from "../../../cloudflare/integration-broker.js";
import { hashToken, type BugsprayBindings, type RunnerQueueMessage, type SqlValue } from "./cloudflare-storage.js";
import { githubAppConfig } from "./github-app.js";
import { parseBundle } from "../../repro-runner/src/index.js";
import { PR_GATE_COMMENT_MARKER } from "./pr-gate-comment.js";
import { readPrGateGitHub } from "./pr-gate-github.js";
import { createWorkerApp } from "./worker-app.js";

const rootDir = path.resolve(import.meta.dirname, "../../..");

function sqliteDatabase(statements: string[]) {
  const database = new DatabaseSync(":memory:");
  database.exec("PRAGMA foreign_keys = ON");
  for (const statement of statements) database.exec(statement);
  return database;
}

function bindings(database: DatabaseSync) {
  const boundStatement = (sql: string, values: SqlValue[]) => {
    const prepared = database.prepare(sql);
    return {
      first: async () => (prepared.get(...values) as Record<string, unknown> | undefined) || null,
      all: async () => ({ results: prepared.all(...values) as Record<string, unknown>[], success: true }),
      run: async () => {
        const result = prepared.run(...values);
        return { success: true, meta: { changes: Number(result.changes) }, results: [] };
      }
    };
  };
  return {
    prepare(sql: string) {
      return { bind: (...values: SqlValue[]) => boundStatement(sql, values) };
    },
    async batch(statements: Array<{ run: () => Promise<unknown> }>) {
      const results = [];
      for (const statement of statements) results.push(await statement.run());
      return results;
    }
  };
}

const tenantDatabase = sqliteDatabase(await Promise.all(
  (await readdir(path.join(rootDir, "migrations")))
    .filter((name) => name.endsWith(".sql"))
    .sort()
    .map((name) => readFile(path.join(rootDir, "migrations", name), "utf8"))
));
const controlDatabase = sqliteDatabase([
  await readFile(path.join(rootDir, "broker-migrations", "0001_initial.sql"), "utf8"),
  await readFile(path.join(rootDir, "broker-migrations", "0002_linear_oauth.sql"), "utf8")
]);

const tenantId = "self-check";
const publicOrigin = "https://self-check.bugspray.io";
const brokerUrl = "https://integrations.bugspray.io";
const brokerToken = "brokered-gate-tenant-token-at-least-32-characters";
const githubApiUrl = "https://github.self-check";
const webhookSecret = "brokered-self-check-webhook-secret";
const now = new Date().toISOString();

controlDatabase.prepare(
  "INSERT INTO broker_tenants (id, public_origin, token_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?)"
).run(tenantId, publicOrigin, await hashToken(brokerToken), now, now);
// The installation this tenant connected, recorded on the broker the way the OAuth callback does.
controlDatabase.prepare(
  `INSERT INTO broker_github_installations (installation_id, tenant_id, account, created_at, updated_at)
   VALUES (?, ?, ?, ?, ?)`
).run(123, tenantId, "acme", now, now);
tenantDatabase.prepare(
  `UPDATE settings SET github_installation_id = 123, github_account = 'acme',
     github_repository_id = 456, github_repository = 'acme/widgets',
     app_base_url = 'https://app.example.com' WHERE id = 1`
).run();
// The token CI reports the impact analysis with.
const ciToken = "brokered-pr-gate-ci-service-token-0123456789";
tenantDatabase.prepare(
  `INSERT INTO service_tokens (id, name, token_hash, scopes, created_by, created_at)
   VALUES ('svc_pr_gate', 'PR gate CI', ?, '["read","submit"]', 'self-check', ?)`
).run(await hashToken(ciToken), now);

const { privateKey, publicKey } = await generateKeyPair("ES256", { extractable: true });
const brokerSigningJwk = JSON.stringify({ ...await exportJWK(privateKey), alg: "ES256", use: "sig" });
const brokerPublicJwk = JSON.stringify({ ...await exportJWK(publicKey), alg: "ES256", use: "sig" });

// The App's private key exists on the broker and nowhere else. That is the whole point.
const brokerEnv = {
  CONTROL_DB: bindings(controlDatabase),
  BUGSPRAY_BROKER_PUBLIC_JWK: brokerPublicJwk,
  BUGSPRAY_BROKER_PUBLIC_URL: brokerUrl,
  BUGSPRAY_BROKER_SIGNING_JWK: brokerSigningJwk,
  BUGSPRAY_MCP_PUBLIC_URL: "https://mcp.bugspray.io",
  BUGSPRAY_PORTAL_PUBLIC_URL: "https://bugspray.io",
  BUGSPRAY_GITHUB_APP_ID: "321",
  BUGSPRAY_GITHUB_APP_SLUG: "bugspray",
  BUGSPRAY_GITHUB_APP_PRIVATE_KEY: generateKeyPairSync("rsa", { modulusLength: 2048 })
    .privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  BUGSPRAY_LINEAR_CLIENT_ID: "linear-client",
  BUGSPRAY_LINEAR_CLIENT_SECRET: "linear-secret",
  BUGSPRAY_SLACK_CLIENT_ID: "slack-client",
  BUGSPRAY_SLACK_CLIENT_SECRET: "slack-secret",
  GITHUB_API_URL: githubApiUrl
};

/** True while the broker is handling a request, so a direct GitHub call from the tenant stands out. */
let insideBroker = false;
const brokerRequests: string[] = [];
const queuedRunnerJobs: RunnerQueueMessage[] = [];
// The broker Worker's handler, compiled against the Workers runtime types rather than this project's.
const broker = brokerWorker.fetch as unknown as (request: Request, env: unknown, ctx: unknown) => Promise<Response>;

const tenantBindings = {
  ARTIFACTS: {},
  DB: bindings(tenantDatabase),
  // Recorded rather than discarded: the queue message is how the analysis container learns its
  // job id and its callback token, so it is what the container half of this check replays.
  REPRO_QUEUE: { async send(message: RunnerQueueMessage) { queuedRunnerJobs.push(message); } },
  INTEGRATION_BROKER: {
    async fetch(request: Request) {
      brokerRequests.push(new URL(request.url).pathname);
      insideBroker = true;
      try {
        return await broker(request, brokerEnv, {});
      } finally {
        insideBroker = false;
      }
    }
  },
  BUGSPRAY_ADMIN_PASSWORD: "local-cloudflare-password",
  BUGSPRAY_BROKER_PUBLIC_JWK: brokerPublicJwk,
  BUGSPRAY_BROKER_PUBLIC_URL: brokerUrl,
  BUGSPRAY_BROKER_TOKEN: brokerToken,
  BUGSPRAY_DATA_KEY: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
  BUGSPRAY_GITHUB_WEBHOOK_SECRET: webhookSecret,
  BUGSPRAY_TENANT_ID: tenantId,
  BUGSPRAY_TENANT_NAME: "Brokered PR gate self-check",
  QA_SUITE_PUBLIC_URL: publicOrigin,
  QA_SUITE_TOKEN: "local-cloudflare-token-at-least-32-characters"
} as unknown as BugsprayBindings;

// The premise: this tenant has no GitHub App configuration at all.
assert.equal(githubAppConfig(tenantBindings), null, "a brokered tenant holds no GitHub App credentials");

// ---------------------------------------------------------------------------
// GitHub, as the broker sees it.
// ---------------------------------------------------------------------------

// Whether the repository has the Vue router manifest the route analysis reads.
let routesManifestPresent = true;
const tokenRequests: Array<Record<string, unknown> | null> = [];
const githubCalls: string[] = [];
const checkRuns = new Map<number, { id: number; head_sha: string; name: string; external_id: string; status: string; conclusion: string | null }>();
const comments = new Map<number, { id: number; body: string; pullRequestNumber: number }>();
let nextCheckRunId = 900;
let nextCommentId = 500;
let githubIssueCreationStatus = 410;

// GitHub serves repository archives from a host of its own, which the tarball endpoint redirects
// to. Nothing about that host is authenticated with the installation token.
const codeloadOrigin = "https://codeload.self-check";
const archiveBytes = new Uint8Array([0x1f, 0x8b, 8, 0, 7, 6, 5, 4]);
let archiveAuthorization: string | null = "not-requested";

const originalFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.origin === codeloadOrigin) {
    assert.ok(insideBroker, `the tenant downloaded the archive directly: ${url.pathname}`);
    archiveAuthorization = new Headers(init?.headers).get("authorization");
    return new Response(archiveBytes, { headers: { "Content-Type": "application/x-gzip" } });
  }
  if (url.origin !== githubApiUrl) return originalFetch(input, init);
  const method = (init?.method || "GET").toUpperCase();
  const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : null;
  githubCalls.push(`${method} ${url.pathname}`);
  assert.ok(insideBroker, `the tenant reached GitHub directly: ${method} ${url.pathname}`);
  if (url.pathname === "/app/installations/123/access_tokens") {
    tokenRequests.push(body);
    return Response.json({ token: "installation-token" }, { status: 201 });
  }
  assert.equal(String(new Headers(init?.headers).get("authorization")), "Bearer installation-token");
  if (url.pathname === "/repos/acme/widgets/issues" && method === "POST") {
    return Response.json({ message: githubIssueCreationStatus === 410
      ? "Issues are disabled for this repo" : "Private upstream diagnostic" }, { status: githubIssueCreationStatus });
  }
  if (url.pathname === "/repos/acme/widgets/pulls/1234" && method === "GET") {
    return Response.json({ html_url: "https://github.com/acme/widgets/pull/1234", head: { sha: "b".repeat(40) } });
  }
  // Any pull request, not only the one the CI-driven section uses: the gate now opens runs for
  // pull requests this stub was never told about.
  if (/^\/repos\/acme\/widgets\/pulls\/\d+\/files$/.test(url.pathname) && method === "GET") {
    return Response.json(Number(url.searchParams.get("page")) === 1
      ? [{ filename: "src/features/revenue/totals.ts" }]
      : []);
  }
  const routes = routesManifestTree(url.pathname, "acme/widgets", routesManifestPresent); if (routes && method === "GET") return routes;
  const tarball = url.pathname.match(/^\/repos\/acme\/widgets\/tarball\/([0-9a-f]+)$/);
  if (tarball && method === "GET") {
    return new Response(null, {
      status: 302,
      headers: { Location: `${codeloadOrigin}/acme/widgets/legacy.tar.gz/${tarball[1]}?token=signed` }
    });
  }
  if (url.pathname === "/repos/acme/widgets/check-runs" && method === "POST") {
    nextCheckRunId += 1;
    checkRuns.set(nextCheckRunId, {
      id: nextCheckRunId,
      head_sha: String(body?.head_sha),
      name: String(body?.name),
      external_id: String(body?.external_id),
      status: String(body?.status),
      conclusion: null
    });
    return Response.json(
      { id: nextCheckRunId, html_url: `https://github.com/acme/widgets/runs/${nextCheckRunId}` },
      { status: 201 }
    );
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
    const existing = checkRuns.get(Number(update[1]));
    assert.ok(existing, "a check run is only updated after it was created");
    existing.status = String(body?.status);
    existing.conclusion = body?.conclusion === undefined ? null : String(body.conclusion);
    return Response.json({ id: existing.id, html_url: `https://github.com/acme/widgets/runs/${existing.id}` });
  }
  const thread = url.pathname.match(/^\/repos\/acme\/widgets\/issues\/(\d+)\/comments$/);
  if (thread && method === "GET") {
    return Response.json([...comments.values()]
      .filter((comment) => comment.pullRequestNumber === Number(thread[1]))
      .map((comment) => ({ id: comment.id, html_url: commentUrl(comment.id), body: comment.body })));
  }
  if (thread && method === "POST") {
    nextCommentId += 1;
    comments.set(nextCommentId, {
      id: nextCommentId,
      body: String(body?.body || ""),
      pullRequestNumber: Number(thread[1])
    });
    return Response.json({ id: nextCommentId, html_url: commentUrl(nextCommentId), body: body?.body }, { status: 201 });
  }
  const edit = url.pathname.match(/^\/repos\/acme\/widgets\/issues\/comments\/(\d+)$/);
  if (edit && method === "PATCH") {
    const existing = comments.get(Number(edit[1]));
    if (!existing) return Response.json({ message: "Not Found" }, { status: 404 });
    existing.body = String(body?.body || "");
    return Response.json({ id: existing.id, html_url: commentUrl(existing.id), body: existing.body });
  }
  throw new Error(`Unexpected self-check GitHub request: ${method} ${url.pathname}`);
};

function commentUrl(id: number) {
  return `https://github.com/acme/widgets/pull/1234#issuecomment-${id}`;
}

const app = createWorkerApp(tenantBindings, async () => {});
const server = app.listen(0, "127.0.0.1");
await once(server, "listening");
const address = server.address();
assert.ok(address && typeof address === "object");
const origin = `http://127.0.0.1:${address.port}`;

// ---------------------------------------------------------------------------
// Deliveries
// ---------------------------------------------------------------------------

let deliveryCount = 0;
async function deliver(event: string, payload: unknown, options: { signature?: string } = {}) {
  deliveryCount += 1;
  const body = JSON.stringify(payload);
  const response = await originalFetch(`${origin}/api/integrations/github/webhook`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-GitHub-Event": event,
      "X-GitHub-Delivery": `delivery-${deliveryCount}`,
      ...(options.signature === undefined
        ? { "X-Hub-Signature-256": `sha256=${createHmac("sha256", webhookSecret).update(body).digest("hex")}` }
        : options.signature ? { "X-Hub-Signature-256": options.signature } : {})
    },
    body
  });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

const repository = { id: 456, full_name: "acme/widgets" };
const installation = { id: 123 };

// A forged delivery is rejected because the signature does not verify -- not because the
// deployment claims the webhook is unconfigured. That 409 is what a brokered tenant used to get
// for every delivery, correct secret or not.
const forged = await deliver("pull_request", { action: "labeled" }, { signature: `sha256=${"0".repeat(64)}` });
assert.equal(forged.status, 401, "a tenant with a webhook secret and no App config verifies rather than refuses");
assert.match(String(forged.body.error), /signature could not be verified/);
const unconfigured = tenantDatabase.prepare(
  "SELECT COUNT(*) AS count FROM github_webhook_events WHERE error LIKE '%not configured%'"
).get()?.count;
assert.equal(unconfigured, 0, "no delivery is logged as unconfigured");

// A signed trigger opens the run, and the check run with it.
const labeled = await deliver("pull_request", {
  action: "labeled",
  repository,
  installation,
  sender: { login: "octocat" },
  label: { name: "bugspray" },
  pull_request: {
    number: 1234,
    html_url: "https://github.com/acme/widgets/pull/1234",
    head: { sha: "a".repeat(40) }
  }
});
assert.equal(labeled.status, 202, `a brokered tenant accepts a signed delivery: ${JSON.stringify(labeled.body)}`);
const firstRunId = String(labeled.body.prRunId);
assert.match(firstRunId, /^pr_run_/);
assert.equal(labeled.body.status, "running");
const openedCheckRunId = Number(labeled.body.checkRunId);
assert.ok(openedCheckRunId, "the gate opened a check run through the broker");
assert.equal(checkRuns.get(openedCheckRunId)?.status, "in_progress");
assert.equal(checkRuns.get(openedCheckRunId)?.external_id, firstRunId);
assert.ok(
  brokerRequests.includes("/internal/github/check-runs/create"),
  "the check run was created through the broker rather than directly"
);

// ---------------------------------------------------------------------------
// The gate concludes and publishes its comment, all of it brokered.
// ---------------------------------------------------------------------------

const impact: PrRunImpact = {
  coverage: "partial",
  routePaths: ["/", "/revenue"],
  impactedRoutes: [{
    path: "/revenue",
    name: "revenue",
    changedFiles: ["src/features/revenue/totals.ts"],
    reasons: [{
      changedFile: "src/features/revenue/totals.ts",
      componentFile: "src/router/views/revenue.vue",
      via: "import-chain",
      distance: 1,
      chain: ["src/features/revenue/totals.ts", "src/router/views/revenue.vue"]
    }],
    weight: 4,
    budgetShare: 1
  }],
  uncoveredChanges: [],
  changedFiles: ["src/features/revenue/totals.ts"],
  warnings: []
};

async function reportImpact(prRunId: string) {
  const response = await originalFetch(`${origin}/api/pr-runs/${prRunId}/replays`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${ciToken}`
    },
    body: JSON.stringify({ previewUrl: "https://pr-1234.next.syncly-dev.net", impact })
  });
  const body = await response.text();
  assert.equal(response.status, 202, body);
  return JSON.parse(body) as PrRunDetail;
}

// No known finding lives on the impacted route, so the run settles as soon as the analysis lands.
const firstSettled = await reportImpact(firstRunId);
assert.equal(firstSettled.status, "completed");
assert.equal(checkRuns.get(openedCheckRunId)?.status, "completed");
assert.equal(checkRuns.get(openedCheckRunId)?.conclusion, firstSettled.conclusion);
assert.ok(brokerRequests.includes("/internal/github/check-runs/update"), "the verdict reached GitHub through the broker");

const published = [...comments.values()];
assert.equal(published.length, 1, "the gate published exactly one comment");
assert.match(published[0]!.body, new RegExp(PR_GATE_COMMENT_MARKER));
assert.match(published[0]!.body, /\*\*Bugspray\*\* /);
assert.match(published[0]!.body, new RegExp(`\\[Run details\\]\\(${publicOrigin}/pr-runs/${firstRunId}\\)`));
assert.ok(brokerRequests.includes("/internal/github/comments/create"), "the comment was published through the broker");

// ---------------------------------------------------------------------------
// A comment trigger carries no head commit, so the gate resolves it -- brokered
// -- and the next run rewrites the same comment in place.
// ---------------------------------------------------------------------------

const commented = await deliver("issue_comment", {
  action: "created",
  repository,
  installation,
  sender: { login: "reviewer" },
  comment: { body: "@bugspray please run", author_association: "COLLABORATOR" },
  issue: {
    number: 1234,
    html_url: "https://github.com/acme/widgets/issues/1234",
    pull_request: { html_url: "https://github.com/acme/widgets/pull/1234" }
  }
});
assert.equal(commented.status, 202, JSON.stringify(commented.body));
const secondRunId = String(commented.body.prRunId);
assert.notEqual(secondRunId, firstRunId);
assert.ok(
  brokerRequests.includes("/internal/github/pull-request/head"),
  "the head a comment trigger names is read through the broker"
);
assert.ok(githubCalls.includes("GET /repos/acme/widgets/pulls/1234"));
assert.equal(
  tenantDatabase.prepare("SELECT head_sha FROM pr_runs WHERE id = ?").get(secondRunId)?.head_sha,
  "b".repeat(40)
);

const commentIdBefore = published[0]!.id;
await reportImpact(secondRunId);
assert.equal(comments.size, 1, "the second run rewrites the comment rather than opening another");
assert.equal([...comments.values()][0]!.id, commentIdBefore);
assert.match(
  [...comments.values()][0]!.body,
  new RegExp(`\\[Run details\\]\\(${publicOrigin}/pr-runs/${secondRunId}\\)`),
  "the comment now describes the head being reviewed"
);
assert.ok(brokerRequests.includes("/internal/github/comments/update"), "the comment was rewritten through the broker");

// ---------------------------------------------------------------------------
// What the gate has to read to analyse a pull request at all: the changed
// files, and the repository tree at the head commit. A tenant with no App
// credentials reaches both only through the broker.
// ---------------------------------------------------------------------------

const github = await readPrGateGitHub(tenantBindings, 123);
assert.ok(github, "a brokered tenant still resolves a way to reach GitHub");
const repositoryRef = { id: 456, fullName: "acme/widgets" };

assert.deepEqual(
  await github.listChangedFiles(repositoryRef, 1234),
  { files: ["src/features/revenue/totals.ts"], truncated: false }
);
assert.ok(
  brokerRequests.includes("/internal/github/pull-request/files"),
  "the changed files were listed through the broker rather than directly"
);

const tokensBeforeArchive = tokenRequests.length;
const archive = await github.fetchTarball(repositoryRef, "b".repeat(40));
assert.equal(archive.headers.get("content-type"), "application/gzip");
assert.deepEqual(
  new Uint8Array(await archive.arrayBuffer()),
  archiveBytes,
  "the archive arrives byte for byte through the broker"
);
assert.ok(
  brokerRequests.includes("/internal/github/repository/tarball"),
  "the archive was streamed through the broker rather than downloaded directly"
);
assert.equal(archiveAuthorization, null, "the installation token is not carried to the archive host");
assert.ok(githubCalls.includes(`GET /repos/acme/widgets/tarball/${"b".repeat(40)}`));
const tokensAfterArchive = tokenRequests.length;

// ---------------------------------------------------------------------------
// What the broker minted on the tenant's behalf.
// ---------------------------------------------------------------------------

// Token scoping survives the extra hop: the broker mints the same narrow tokens the self-hosted
// path does, one repository each, and never issue write. Reading the tree adds `contents: read`
// and nothing else -- it is a read of one repository, not a key to the installation. The routes
// manifest preflight is the same `contents: read` scope.
assert.ok(tokenRequests.length > 0);
for (const tokenBody of tokenRequests) {
  assert.ok(tokenBody, "no installation token is minted without a scope");
  assert.deepEqual(tokenBody.repository_ids, [456], "tokens are scoped to the connected repository");
}
assert.deepEqual(
  [...new Set(tokenRequests.map((tokenBody) => JSON.stringify(tokenBody!.permissions)))].sort(),
  ['{"checks":"write"}', '{"contents":"read"}', '{"pull_requests":"read"}', '{"pull_requests":"write"}']
);
const archiveTokens = tokenRequests.slice(tokensBeforeArchive, tokensAfterArchive).filter(
  (tokenBody) => JSON.stringify(tokenBody?.permissions) === '{"contents":"read"}'
);
assert.equal(archiveTokens.length, 1, "the archive minted exactly one token");
assert.equal(
  (archiveTokens[0]!.repository_ids as number[]).length,
  1,
  "the archive token reaches exactly one repository"
);

// The broker recorded what it did with the shared App on this tenant's behalf. The archive is
// audited alongside the writes: it takes source out of GitHub.
assert.deepEqual(
  [...new Set(controlDatabase.prepare(
    "SELECT action FROM broker_audit_events WHERE tenant_id = ? ORDER BY rowid"
  ).all(tenantId).map((row) => String(row.action)))].sort(),
  [
    "CREATE_GITHUB_CHECK_RUN",
    "CREATE_GITHUB_PR_COMMENT",
    "READ_GITHUB_MANIFEST",
    "READ_GITHUB_TARBALL",
    "UPDATE_GITHUB_CHECK_RUN",
    "UPDATE_GITHUB_PR_COMMENT"
  ]
);
assert.equal(
  controlDatabase.prepare(
    "SELECT target FROM broker_audit_events WHERE tenant_id = ? AND action = 'READ_GITHUB_TARBALL'"
  ).get(tenantId)?.target,
  `acme/widgets@${"b".repeat(40)}`
);

// ---------------------------------------------------------------------------
// The whole gate, with nobody calling it.
// ---------------------------------------------------------------------------
//
// Everything above still involved an external caller: CI posted the impact analysis and the
// preview URL. That is the dependency this feature exists to remove, and a customer who installs
// the App has no CI to do it. So the rest of this file drives the path a customer actually gets
// -- a webhook arrives, and bugspray does the remaining work itself -- and the service token is
// never used again.

tenantDatabase.prepare(
  "UPDATE settings SET pr_preview_url_template = 'https://pr-{number}.next.syncly-dev.net' WHERE id = 1"
).run();

const runnerCallsBefore = githubCalls.length;
queuedRunnerJobs.length = 0;

const autonomous = await deliver("pull_request", {
  action: "labeled",
  number: 4321,
  label: { name: "bugspray" },
  pull_request: { number: 4321, html_url: "https://github.com/acme/widgets/pull/4321", head: { sha: "c".repeat(40) } },
  repository: { id: repository.id, full_name: repository.full_name },
  installation
});
assert.equal(autonomous.status, 202, JSON.stringify(autonomous.body));
const autonomousRunId = String(autonomous.body.prRunId);

// Triggering the gate is what starts the work now. Before this, a run reached "in progress" and
// then waited for a caller that a customer does not have.
assert.equal(queuedRunnerJobs.length, 1, "the trigger queued exactly one analysis job");
const analysisJob = queuedRunnerJobs[0]!;
assert.equal(analysisJob.tenantId, tenantId);
const analysisJobRow = tenantDatabase.prepare(
  "SELECT kind, pr_run_id, status FROM runner_jobs WHERE id = ?"
).get(analysisJob.jobId) as { kind: string; pr_run_id: string; status: string } | undefined;
assert.equal(analysisJobRow?.kind, "analyze_routes");
assert.equal(analysisJobRow?.pr_run_id, autonomousRunId, "the job knows which gate run it reports to");

// The container half. It authenticates with the run-scoped token from the queue message, which
// is the only credential it ever holds -- no GitHub token reaches it.
const runnerHeaders = {
  Authorization: `Bearer ${analysisJob.token}`,
  "X-Bugspray-Tenant": tenantId
};
const runnerEndpoint = (suffix: string) =>
  `${origin}/api/internal/repro-runs/${encodeURIComponent(analysisJob.jobId)}/${suffix}`;

const bundleResponse = await originalFetch(runnerEndpoint("bundle"), { headers: runnerHeaders });
assert.equal(bundleResponse.status, 200);
const analysisBundle = await bundleResponse.json() as Record<string, unknown>;
assert.equal(analysisBundle.mode, "analyze_routes");
assert.equal(analysisBundle.prRunId, autonomousRunId);
assert.deepEqual(
  analysisBundle.changedFiles,
  ["src/features/revenue/totals.ts"],
  "the diff came from GitHub through the broker, not from a caller"
);
assert.ok(
  brokerRequests.includes("/internal/github/pull-request/files"),
  "the changed files were fetched through the broker"
);

// The bundle the gate actually sends, through the parser the container actually runs.
//
// Reading the JSON and asserting fields off it is not the same test: this endpoint sent a
// `timeoutSeconds` the runner refused, so every real analysis died in `parseBundle` before it
// fetched anything, and no test noticed -- the runner's self-check parses a bundle it writes
// itself, and this one only ever read the wire. The two are joined here so a field this endpoint
// starts sending, or a bound the runner starts enforcing, has to satisfy the other one.
const parsedAnalysisBundle = parseBundle(analysisBundle);
assert.equal(parsedAnalysisBundle.mode, "analyze_routes");
assert.equal(
  parsedAnalysisBundle.mode === "analyze_routes" ? parsedAnalysisBundle.prRunId : "",
  autonomousRunId
);
assert.deepEqual(
  parsedAnalysisBundle.mode === "analyze_routes" ? parsedAnalysisBundle.changedFiles : [],
  ["src/features/revenue/totals.ts"]
);
assert.equal(
  parsedAnalysisBundle.timeoutSeconds,
  analysisBundle.timeoutSeconds,
  "the runner must run on the budget the gate gave it, not a clamped one"
);

const tarballResponse = await originalFetch(runnerEndpoint("tarball"), { headers: runnerHeaders });
assert.equal(tarballResponse.status, 200);
assert.equal(tarballResponse.headers.get("content-type"), "application/gzip");
assert.deepEqual(
  new Uint8Array(await tarballResponse.arrayBuffer()),
  archiveBytes,
  "the repository archive reaches the container byte for byte"
);
assert.ok(githubCalls.includes(`GET /repos/acme/widgets/tarball/${"c".repeat(40)}`), "the archive was taken at the head commit");

// The container reports the analysis it computed from that checkout.
const analysisResponse = await originalFetch(runnerEndpoint("analysis"), {
  method: "POST",
  headers: { ...runnerHeaders, "Content-Type": "application/json" },
  body: JSON.stringify({ ok: true, impact })
});
assert.equal(analysisResponse.status, 202, await analysisResponse.clone().text());
assert.equal((await analysisResponse.json() as Record<string, unknown>).accepted, true);

const autonomousDetail = await originalFetch(`${origin}/api/pr-runs/${autonomousRunId}`, {
  headers: { Authorization: `Bearer ${ciToken}` }
}).then((response) => response.json()) as PrRunDetail;
assert.equal(autonomousDetail.status, "completed", "the gate concluded without an external caller");
// This one really is a pass, and for the reason the merged conclusion matrix allows: the
// analysis ran, the impacted routes are known, a preview was resolved, and no known finding
// lives on those routes. "Nothing to regress" is a verdict; it is not the same as not looking.
assert.equal(autonomousDetail.conclusion, "success");
assert.match(String(autonomousDetail.summary), /nothing to regress/i);
// The preview URL was derived from the template rather than supplied.
assert.equal(autonomousDetail.previewUrl, "https://pr-4321.next.syncly-dev.net");
assert.ok(githubCalls.length > runnerCallsBefore, "the verdict reached GitHub");
assert.equal(
  tenantDatabase.prepare("SELECT status FROM runner_jobs WHERE id = ?").get(analysisJob.jobId)?.status,
  "finished",
  "the analysis job is closed out rather than left for the reaper"
);

// A change the analysis could not attribute to any route must not reach that pass.
//
// This is the outcome the hub rule produces for a change to a store namespace or an icon
// registry: the file is imported, but which routes use the member that changed cannot be read
// from imports, so no route claim is made for it. The gate has to treat that as something it
// failed to exercise. It is reported through the same uncovered-change channel as a backend
// file, and if the gate did not recognise the classification it would fall straight through to
// success -- a diff nobody looked at, reported green.
queuedRunnerJobs.length = 0;
const hubDelivery = await deliver("pull_request", {
  action: "labeled",
  number: 7777,
  label: { name: "bugspray" },
  pull_request: { number: 7777, html_url: "https://github.com/acme/widgets/pull/7777", head: { sha: "f".repeat(40) } },
  repository: { id: repository.id, full_name: repository.full_name },
  installation
});
assert.equal(hubDelivery.status, 202, JSON.stringify(hubDelivery.body));
const hubJob = queuedRunnerJobs[0]!;
await originalFetch(`${origin}/api/internal/repro-runs/${encodeURIComponent(hubJob.jobId)}/analysis`, {
  method: "POST",
  headers: {
    Authorization: `Bearer ${hubJob.token}`,
    "X-Bugspray-Tenant": tenantId,
    "Content-Type": "application/json"
  },
  body: JSON.stringify({
    ok: true,
    // The dangerous shape is a mixed diff, not a wholly unattributable one: most files reach a
    // route, so coverage is partial and the run sails past the not_covered branch. The one file
    // the hub absorbed is the only thing standing between this and a green check.
    impact: {
      ...impact,
      coverage: "partial",
      changedFiles: ["src/features/revenue/totals.ts", "src/state/modules/auth.js"],
      uncoveredChanges: [{
        file: "src/state/modules/auth.js",
        classification: "hub-mediated",
        reason: "Every route this file reaches runs through `src/state/modules/index.js`."
      }]
    }
  })
});
const hubDetail = await originalFetch(`${origin}/api/pr-runs/${String(hubDelivery.body.prRunId)}`, {
  headers: { Authorization: `Bearer ${ciToken}` }
}).then((response) => response.json()) as PrRunDetail;
assert.equal(hubDetail.status, "completed");
assert.notEqual(
  hubDetail.conclusion,
  "success",
  "a change no route could be attributed to must never be reported as a pass"
);
assert.equal(hubDetail.conclusion, "neutral");

// ---------------------------------------------------------------------------
// The ways the analysis fails
// ---------------------------------------------------------------------------
//
// A tarball that does not arrive, an archive that does not unpack and an analysis that outruns
// its budget all reach the same callback as a reported failure. Each must land the run on a
// terminal, non-success conclusion: a gate that could not look at the diff has verified nothing,
// and reporting that as a pass is the failure this system exists to avoid.

async function failedAnalysisRun(pullRequestNumber: number, headSha: string, error: string) {
  queuedRunnerJobs.length = 0;
  const delivery = await deliver("pull_request", {
    action: "labeled",
    number: pullRequestNumber,
    label: { name: "bugspray" },
    pull_request: {
      number: pullRequestNumber,
      html_url: `https://github.com/acme/widgets/pull/${pullRequestNumber}`,
      head: { sha: headSha }
    },
    repository: { id: repository.id, full_name: repository.full_name },
    installation
  });
  assert.equal(delivery.status, 202, JSON.stringify(delivery.body));
  const job = queuedRunnerJobs[0]!;
  const response = await originalFetch(
    `${origin}/api/internal/repro-runs/${encodeURIComponent(job.jobId)}/analysis`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${job.token}`,
        "X-Bugspray-Tenant": tenantId,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ ok: false, error })
    }
  );
  assert.equal(response.status, 202, await response.clone().text());
  assert.equal((await response.json() as Record<string, unknown>).accepted, false);
  return await originalFetch(`${origin}/api/pr-runs/${String(delivery.body.prRunId)}`, {
    headers: { Authorization: `Bearer ${ciToken}` }
  }).then((result) => result.json()) as PrRunDetail;
}

for (const [label, message] of [
  ["tarball fetch", "Repository tarball fetch failed: GitHub rejected the request with HTTP 502."],
  ["unpack", "Repository tarball could not be unpacked: gzip: unexpected end of file"],
  ["timeout", "Route impact analysis exceeded its 900s budget."]
] as const) {
  const failed = await failedAnalysisRun(5000 + label.length, "d".repeat(40), message);
  assert.equal(failed.status, "completed", `a ${label} failure still reaches a terminal state`);
  assert.equal(failed.conclusion, "neutral", `a ${label} failure concludes neutral, never success or failure`);
  assert.ok(
    failed.summary?.includes(message),
    `a ${label} failure says what actually went wrong rather than reporting an empty result`
  );
  assert.equal(failed.impact, null, "a failed analysis records no impact");
}

// An unconfigured preview template is the same class of answer: nothing was verified, so the
// gate says so rather than passing. This is the state every customer starts in.
tenantDatabase.prepare("UPDATE settings SET pr_preview_url_template = NULL WHERE id = 1").run();
queuedRunnerJobs.length = 0;
const noTemplate = await deliver("pull_request", {
  action: "labeled",
  number: 6789,
  label: { name: "bugspray" },
  pull_request: { number: 6789, html_url: "https://github.com/acme/widgets/pull/6789", head: { sha: "e".repeat(40) } },
  repository: { id: repository.id, full_name: repository.full_name },
  installation
});
assert.equal(noTemplate.status, 202, JSON.stringify(noTemplate.body));
const unconfiguredJob = queuedRunnerJobs[0]!;
await originalFetch(`${origin}/api/internal/repro-runs/${encodeURIComponent(unconfiguredJob.jobId)}/analysis`, {
  method: "POST",
  headers: {
    Authorization: `Bearer ${unconfiguredJob.token}`,
    "X-Bugspray-Tenant": tenantId,
    "Content-Type": "application/json"
  },
  body: JSON.stringify({ ok: true, impact })
});
const unconfiguredDetail = await originalFetch(`${origin}/api/pr-runs/${String(noTemplate.body.prRunId)}`, {
  headers: { Authorization: `Bearer ${ciToken}` }
}).then((response) => response.json()) as PrRunDetail;
assert.equal(unconfiguredDetail.status, "completed");
assert.equal(unconfiguredDetail.conclusion, "neutral", "an unconfigured preview never passes the gate");
assert.equal(unconfiguredDetail.previewUrl, null);
assert.match(
  String(unconfiguredDetail.summary),
  /preview URL template/i,
  "the summary tells the operator what to configure"
);

// A runner token is scoped to its own job. One analysis job cannot report for another run.
const borrowed = await originalFetch(
  `${origin}/api/internal/repro-runs/${encodeURIComponent(analysisJob.jobId)}/analysis`,
  {
    method: "POST",
    headers: {
      Authorization: `Bearer ${unconfiguredJob.token}`,
      "X-Bugspray-Tenant": tenantId,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ ok: true, impact })
  }
);
assert.ok(borrowed.status >= 400, "a runner token from another job cannot report this one's analysis");

tenantDatabase.prepare(`INSERT INTO findings
  (id, title, description, severity, status, repro_steps, created_at, updated_at)
  VALUES ('finding_github_error', 'Meeting name sorting', 'Meetings remain unsorted.', 3.8, 'open', '[]', ?, ?)`
).run(now, now);
const loginResponse = await originalFetch(`${origin}/api/session`, {
  method: "POST",
  headers: { "Content-Type": "application/json", Origin: publicOrigin },
  body: JSON.stringify({ password: tenantBindings.BUGSPRAY_ADMIN_PASSWORD })
});
assert.equal(loginResponse.status, 200);
const sessionCookie = loginResponse.headers.get("set-cookie")!.split(";")[0]!;
for (const [upstreamStatus, expectedStatus, expectedMessage] of [
  [410, 400, "GitHub Issues are disabled for acme/widgets. Choose a repository with Issues enabled in Bugspray Settings."],
  [403, 502, "Bugspray could not complete the request."]
] as const) {
  githubIssueCreationStatus = upstreamStatus;
  const response = await originalFetch(`${origin}/api/findings/finding_github_error/github`, {
    method: "POST", headers: { Cookie: sessionCookie, Origin: publicOrigin }
  });
  assert.equal(response.status, expectedStatus);
  assert.deepEqual(await response.json(), { error: expectedMessage });
  assert.equal(tenantDatabase.prepare("SELECT github_issue_url FROM findings WHERE id = 'finding_github_error'")
    .get()?.github_issue_url, null);
}
assert.equal(tenantDatabase.prepare("SELECT github_repository FROM settings WHERE id = 1").get()?.github_repository,
  "acme/widgets");

// A repository without a Vue router manifest (an API, a Python service) concludes neutral at once,
// with the reason, instead of queueing an analysis container that has nothing to read.
routesManifestPresent = false;
queuedRunnerJobs.length = 0;
const nonVue = await deliver("pull_request", {
  action: "labeled",
  number: 5150,
  label: { name: "bugspray" },
  pull_request: { number: 5150, html_url: "https://github.com/acme/widgets/pull/5150", head: { sha: "e".repeat(40) } },
  repository: { id: repository.id, full_name: repository.full_name },
  installation
});
assert.equal(nonVue.status, 202, JSON.stringify(nonVue.body));
assert.equal(queuedRunnerJobs.length, 0, "no analysis job is queued for a repository without a router manifest");
const nonVueRun = tenantDatabase.prepare("SELECT status, conclusion, summary, error FROM pr_runs WHERE id = ?").get(String(nonVue.body.prRunId)) as
  { status: string; conclusion: string; summary: string; error: string | null };
assert.equal(nonVueRun.status, "completed");
assert.equal(nonVueRun.conclusion, "neutral", "a repository the analysis does not apply to is neither passed nor failed");
assert.match(nonVueRun.summary, /No Vue router manifest \(`src\/router\/routes\.ts`\)/);
assert.equal(nonVueRun.error, null, "not applying is not an analysis error");
assert.equal(checkRuns.get(Number(nonVue.body.checkRunId))?.conclusion, "neutral", "the check run concluded neutral on GitHub");
assert.equal(tenantDatabase.prepare("SELECT COUNT(*) AS count FROM runner_jobs WHERE pr_run_id = ?").get(String(nonVue.body.prRunId))?.count, 0);
routesManifestPresent = true;

server.close();
globalThis.fetch = originalFetch;
tenantDatabase.close();
controlDatabase.close();
console.log("brokered PR gate self-check passed");
