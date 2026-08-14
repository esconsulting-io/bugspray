// Resolving a gate run from the coordinates CI actually holds.
//
// A workflow knows the repository, the pull request and the commit it built. It does not know the
// run id, which the webhook mints. This exercises `GET /api/pr-runs/lookup` over real HTTP against
// two independently provisioned tenants, and every run it looks for was opened by the real webhook
// handler rather than inserted here -- so the columns the lookup reads are the columns the gate
// writes, and a rename on either side fails this file instead of production.

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { once } from "node:events";
import { createHmac, generateKeyPairSync } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { PrRunDetail } from "../../shared/types.js";
import { hashToken, type BugsprayBindings, type SqlValue } from "./cloudflare-storage.js";
import { createWorkerApp } from "./worker-app.js";

const rootDir = path.resolve(import.meta.dirname, "../../..");
const migrations = (await readdir(path.join(rootDir, "migrations")))
  .filter((name) => name.endsWith(".sql"))
  .sort();

const githubApiUrl = "https://github.lookup-self-check";
const privateKey = generateKeyPairSync("rsa", { modulusLength: 2048 })
  .privateKey.export({ type: "pkcs8", format: "pem" }).toString();

let nextCheckRunId = 700;
const originalFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.origin !== githubApiUrl) return originalFetch(input, init);
  const method = (init?.method || "GET").toUpperCase();
  if (/^\/app\/installations\/\d+\/access_tokens$/.test(url.pathname)) {
    return Response.json({ token: "installation-token" }, { status: 201 });
  }
  if (/\/commits\/[0-9a-f]+\/check-runs$/.test(url.pathname) && method === "GET") {
    return Response.json({ check_runs: [] });
  }
  if (/\/check-runs$/.test(url.pathname) && method === "POST") {
    nextCheckRunId += 1;
    return Response.json({ id: nextCheckRunId, html_url: `https://github.test/runs/${nextCheckRunId}` }, { status: 201 });
  }
  if (/\/check-runs\/\d+$/.test(url.pathname) && method === "PATCH") {
    return Response.json({ id: nextCheckRunId, html_url: `https://github.test/runs/${nextCheckRunId}` });
  }
  if (/\/issues\/\d+\/comments$/.test(url.pathname)) {
    return method === "GET"
      ? Response.json([])
      : Response.json({ id: 1, html_url: "https://github.test/pull/1#issuecomment-1" }, { status: 201 });
  }
  throw new Error(`Unexpected self-check GitHub request: ${method} ${url.pathname}`);
};

type Tenant = Awaited<ReturnType<typeof createTenant>>;

/**
 * A whole tenant: its own SQLite database, its own worker app on its own port, and its own service
 * tokens. Isolation is what the deployment gives each tenant, so the check has to build two of
 * them rather than assert against one database twice.
 */
async function createTenant(input: {
  tenantId: string;
  repository: string;
  repositoryId: number;
  installationId: number;
}) {
  const database = new DatabaseSync(":memory:");
  database.exec("PRAGMA foreign_keys = ON");
  for (const file of migrations) database.exec(await readFile(path.join(rootDir, "migrations", file), "utf8"));

  const boundStatement = (sql: string, values: SqlValue[]) => {
    const prepared = database.prepare(sql);
    return {
      first: async () => (prepared.get(...values) as Record<string, unknown> | undefined) || null,
      all: async () => ({ results: prepared.all(...values) as Record<string, unknown>[], success: true }),
      run: async () => ({ success: true, meta: { changes: Number(prepared.run(...values).changes) }, results: [] })
    };
  };
  const DB = {
    prepare(sql: string) {
      return { bind: (...values: SqlValue[]) => boundStatement(sql, values) };
    },
    async batch(statements: Array<{ run: () => Promise<unknown> }>) {
      const results = [];
      for (const statement of statements) results.push(await statement.run());
      return results;
    }
  };

  const webhookSecret = `${input.tenantId}-webhook-secret`;
  const bindings = {
    ARTIFACTS: { async put() {}, async get() { return null; }, async delete() {} },
    DB,
    REPRO_QUEUE: { async send() {} },
    BUGSPRAY_ADMIN_PASSWORD: "local-cloudflare-password",
    BUGSPRAY_DATA_KEY: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    BUGSPRAY_GITHUB_APP_ID: "321",
    BUGSPRAY_GITHUB_APP_SLUG: "bugspray",
    BUGSPRAY_GITHUB_APP_PRIVATE_KEY: privateKey,
    BUGSPRAY_GITHUB_WEBHOOK_SECRET: webhookSecret,
    GITHUB_API_URL: githubApiUrl,
    BUGSPRAY_TENANT_ID: input.tenantId,
    BUGSPRAY_TENANT_NAME: `Lookup self-check ${input.tenantId}`,
    QA_SUITE_PUBLIC_URL: "https://www.bugspray.io",
    QA_SUITE_TOKEN: `deployment-token-${input.tenantId}-0123456789012345`
  } as unknown as BugsprayBindings;

  database.prepare(
    `UPDATE settings SET github_installation_id = ?, github_account = 'acme',
       github_repository_id = ?, github_repository = ?, app_base_url = 'https://app.example.com' WHERE id = 1`
  ).run(input.installationId, input.repositoryId, input.repository);

  const submitToken = `submit-token-${input.tenantId}-01234567890123456789`;
  const readToken = `read-token-${input.tenantId}-01234567890123456789`;
  const now = new Date().toISOString();
  database.prepare(
    `INSERT INTO service_tokens (id, name, token_hash, scopes, created_by, created_at)
     VALUES (?, 'CI', ?, '["submit"]', 'self-check', ?)`
  ).run(`svc_submit_${input.tenantId}`, await hashToken(submitToken), now);
  database.prepare(
    `INSERT INTO service_tokens (id, name, token_hash, scopes, created_by, created_at)
     VALUES (?, 'Reader', ?, '["read"]', 'self-check', ?)`
  ).run(`svc_read_${input.tenantId}`, await hashToken(readToken), now);

  const app = createWorkerApp(bindings, async () => {});
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;

  let deliveries = 0;
  /** Opens a gate run the way a `bugspray` label does, through the real webhook handler. */
  async function label(pullRequestNumber: number, headSha: string) {
    deliveries += 1;
    const body = JSON.stringify({
      action: "labeled",
      repository: { id: input.repositoryId, full_name: input.repository },
      installation: { id: input.installationId },
      sender: { login: "octocat" },
      label: { name: "bugspray" },
      pull_request: {
        number: pullRequestNumber,
        html_url: `https://github.com/${input.repository}/pull/${pullRequestNumber}`,
        head: { sha: headSha }
      }
    });
    const response = await fetch(`${origin}/api/integrations/github/webhook`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-GitHub-Event": "pull_request",
        "X-GitHub-Delivery": `${input.tenantId}-${deliveries}`,
        "X-Hub-Signature-256": `sha256=${createHmac("sha256", webhookSecret).update(body).digest("hex")}`
      },
      body
    });
    const accepted = await response.text();
    assert.equal(response.status, 202, accepted);
    return String((JSON.parse(accepted) as { prRunId: string }).prRunId);
  }

  return { ...input, database, origin, submitToken, readToken, label, close: () => server.close() };
}

function lookupUrl(tenant: Tenant, query: Record<string, string>) {
  const url = new URL(`${tenant.origin}/api/pr-runs/lookup`);
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
  return url;
}

async function lookup(tenant: Tenant, query: Record<string, string>, token = tenant.submitToken) {
  return fetch(lookupUrl(tenant, query), { headers: { Authorization: `Bearer ${token}` } });
}

const alpha = await createTenant({
  tenantId: "alpha",
  repository: "acme/widgets",
  repositoryId: 456,
  installationId: 123
});
const beta = await createTenant({
  tenantId: "beta",
  repository: "acme/widgets",
  repositoryId: 456,
  installationId: 987
});

const headSha = "1f0a2b3c4d5e6f708192a3b4c5d6e7f809a1b2c3";
const alphaRunId = await alpha.label(41, headSha);
// Beta holds a run of its own at a different commit, so a 404 from beta below is isolation and
// not an empty table.
const betaRunId = await beta.label(41, "9988776655443322110099887766554433221100");
assert.notEqual(alphaRunId, betaRunId);

// --- the run CI just built is findable, and comes back as the detail the caller reads ---------

const found = await lookup(alpha, { repository: "acme/widgets", pullRequest: "41", headSha });
const foundBody = await found.text();
assert.equal(found.status, 200, foundBody);
const detail = JSON.parse(foundBody) as PrRunDetail;
assert.equal(detail.id, alphaRunId);
assert.equal(detail.headSha, headSha);
assert.equal(detail.pullRequestNumber, 41);
assert.equal(detail.repository, "acme/widgets");
assert.equal(detail.status, "running", "a labelled pull request has an in-progress run to advance");
assert.ok(Array.isArray(detail.replays), "the lookup answers with the same detail shape as GET /api/pr-runs/:id");

// A workflow expression and a webhook payload are two sources for one identifier; a case
// difference between them is not a different commit.
const mixedCase = await lookup(alpha, {
  repository: "ACME/Widgets",
  pullRequest: "41",
  headSha: headSha.toUpperCase()
});
assert.equal(mixedCase.status, 200);
assert.equal((await mixedCase.json() as PrRunDetail).id, alphaRunId);

// --- nothing to advance is a 404, which is the caller's only cue to do nothing and pass --------

const unknownCommit = await lookup(alpha, {
  repository: "acme/widgets",
  pullRequest: "41",
  headSha: "0000000000000000000000000000000000000000"
});
assert.equal(unknownCommit.status, 404, "an unlabelled commit has no run");

const unknownPullRequest = await lookup(alpha, { repository: "acme/widgets", pullRequest: "999", headSha });
assert.equal(unknownPullRequest.status, 404, "the commit's own pull request is part of the identity");

const unknownRepository = await lookup(alpha, { repository: "acme/other", pullRequest: "41", headSha });
assert.equal(unknownRepository.status, 404, "another repository's run is not this one");

// --- one tenant never answers for another --------------------------------------------------

const crossTenant = await lookup(beta, { repository: "acme/widgets", pullRequest: "41", headSha });
assert.equal(
  crossTenant.status,
  404,
  "beta must not resolve alpha's run even though both tenants connected the same repository"
);

const crossTenantToken = await lookup(beta, { repository: "acme/widgets", pullRequest: "41", headSha }, alpha.submitToken);
assert.equal(crossTenantToken.status, 401, "alpha's service token is not a credential on beta");

// Beta still finds its own run, so the isolation above is not a broken lookup.
const betaOwn = await lookup(beta, {
  repository: "acme/widgets",
  pullRequest: "41",
  headSha: "9988776655443322110099887766554433221100"
});
assert.equal(betaOwn.status, 200);
assert.equal((await betaOwn.json() as PrRunDetail).id, betaRunId);

// --- the credential the caller may use ------------------------------------------------------

const anonymous = await fetch(lookupUrl(alpha, { repository: "acme/widgets", pullRequest: "41", headSha }));
assert.equal(anonymous.status, 401, "the lookup is not public");

const readOnly = await lookup(alpha, { repository: "acme/widgets", pullRequest: "41", headSha }, alpha.readToken);
assert.equal(readOnly.status, 401, "the lookup is reachable with `submit`, the scope that also posts the impact");

// --- unusable coordinates are a 400, never the 404 the caller treats as "no run" --------------

for (const [label, query] of [
  ["a missing repository", { pullRequest: "41", headSha }],
  ["a repository that is not owner/name", { repository: "widgets", pullRequest: "41", headSha }],
  ["a missing pull request", { repository: "acme/widgets", headSha }],
  ["a pull request that is not a number", { repository: "acme/widgets", pullRequest: "abc", headSha }],
  ["pull request zero", { repository: "acme/widgets", pullRequest: "0", headSha }],
  ["a missing commit", { repository: "acme/widgets", pullRequest: "41" }],
  ["a commit that is not hexadecimal", { repository: "acme/widgets", pullRequest: "41", headSha: "zzzzzzz" }],
  ["a commit too short to be one", { repository: "acme/widgets", pullRequest: "41", headSha: "1f0a2b" }]
] as Array<[string, Record<string, string>]>) {
  const response = await lookup(alpha, query);
  assert.equal(response.status, 400, `${label} is a bad request, not a missing run`);
}

// --- a commit whose gate ran before resolves to the run still open on it ---------------------

// Re-triggering an already finished commit opens a second run against the same head; the caller
// must be handed the one it can still advance.
alpha.database.prepare(
  "UPDATE pr_runs SET status = 'completed', conclusion = 'neutral', completed_at = ? WHERE id = ?"
).run(new Date().toISOString(), alphaRunId);
const retriggeredRunId = await alpha.label(41, headSha);
assert.notEqual(retriggeredRunId, alphaRunId, "a finished run does not absorb a fresh trigger");

const afterRetrigger = await lookup(alpha, { repository: "acme/widgets", pullRequest: "41", headSha });
assert.equal(afterRetrigger.status, 200);
assert.equal(
  (await afterRetrigger.json() as PrRunDetail).id,
  retriggeredRunId,
  "the active run wins over the finished one at the same commit"
);

// A commit whose only run has finished is still reported, so the caller can say "already
// concluded" rather than silently treating it as a commit the gate never saw.
alpha.database.prepare(
  "UPDATE pr_runs SET status = 'completed', conclusion = 'success', completed_at = ? WHERE id = ?"
).run(new Date().toISOString(), retriggeredRunId);
const allFinished = await lookup(alpha, { repository: "acme/widgets", pullRequest: "41", headSha });
assert.equal(allFinished.status, 200);
assert.equal((await allFinished.json() as PrRunDetail).status, "completed");

alpha.close();
beta.close();
globalThis.fetch = originalFetch;
console.log("PR gate run lookup self-check passed");
