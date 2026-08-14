// The pull request quality gate on a brokered tenant.
//
// Every other gate self-check hands the deployment a GitHub App config, which is exactly why the
// brokered path could ship without existing: a hosted tenant holds no App id, no slug and no
// private key, because the App's private key lives only on the integration broker. This one runs
// the whole gate on a tenant configured the way www.bugspray.io is -- a webhook secret and a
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
// The broker Worker's handler, compiled against the Workers runtime types rather than this project's.
const broker = brokerWorker.fetch as unknown as (request: Request, env: unknown, ctx: unknown) => Promise<Response>;

const tenantBindings = {
  ARTIFACTS: {},
  DB: bindings(tenantDatabase),
  REPRO_QUEUE: { async send(_message: RunnerQueueMessage) {} },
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

const tokenRequests: Array<Record<string, unknown> | null> = [];
const githubCalls: string[] = [];
const checkRuns = new Map<number, { id: number; head_sha: string; name: string; external_id: string; status: string; conclusion: string | null }>();
const comments = new Map<number, { id: number; body: string; pullRequestNumber: number }>();
let nextCheckRunId = 900;
let nextCommentId = 500;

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
  if (url.pathname === "/repos/acme/widgets/pulls/1234" && method === "GET") {
    return Response.json({ html_url: "https://github.com/acme/widgets/pull/1234", head: { sha: "b".repeat(40) } });
  }
  if (url.pathname === "/repos/acme/widgets/pulls/1234/files" && method === "GET") {
    return Response.json(Number(url.searchParams.get("page")) === 1
      ? [{ filename: "src/features/revenue/totals.ts" }]
      : []);
  }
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
assert.match(published[0]!.body, /## Bugspray PR quality gate/);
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

// ---------------------------------------------------------------------------
// What the broker minted on the tenant's behalf.
// ---------------------------------------------------------------------------

// Token scoping survives the extra hop: the broker mints the same narrow tokens the self-hosted
// path does, one repository each, and never issue write. Reading the tree adds `contents: read`
// and nothing else -- it is a read of one repository, not a key to the installation.
assert.ok(tokenRequests.length > 0);
for (const tokenBody of tokenRequests) {
  assert.ok(tokenBody, "no installation token is minted without a scope");
  assert.deepEqual(tokenBody.repository_ids, [456], "tokens are scoped to the connected repository");
}
assert.deepEqual(
  [...new Set(tokenRequests.map((tokenBody) => JSON.stringify(tokenBody!.permissions)))].sort(),
  ['{"checks":"write"}', '{"contents":"read"}', '{"pull_requests":"read"}', '{"pull_requests":"write"}']
);
const archiveTokens = tokenRequests.filter(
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

server.close();
globalThis.fetch = originalFetch;
tenantDatabase.close();
controlDatabase.close();
console.log("brokered PR gate self-check passed");
