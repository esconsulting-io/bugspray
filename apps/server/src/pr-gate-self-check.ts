import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { once } from "node:events";
import { createHmac, generateKeyPairSync } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { BugsprayBindings, RunnerQueueMessage, SqlValue } from "./cloudflare-storage.js";
import { getPrRun } from "./pr-gate.js";
import { createWorkerApp } from "./worker-app.js";

const rootDir = path.resolve(import.meta.dirname, "../../..");
const migrationsDir = path.join(rootDir, "migrations");
const database = new DatabaseSync(":memory:");
database.exec("PRAGMA foreign_keys = ON");
for (const file of (await readdir(migrationsDir)).filter((name) => name.endsWith(".sql")).sort()) {
  database.exec(await readFile(path.join(migrationsDir, file), "utf8"));
}

function boundStatement(sql: string, values: SqlValue[]) {
  const prepared = database.prepare(sql);
  return {
    first: async () => (prepared.get(...values) as Record<string, unknown> | undefined) || null,
    all: async () => ({ results: prepared.all(...values) as Record<string, unknown>[], success: true }),
    run: async () => {
      const result = prepared.run(...values);
      return { success: true, meta: { changes: Number(result.changes) }, results: [] };
    }
  };
}

const db = {
  prepare(sql: string) {
    return { bind: (...values: SqlValue[]) => boundStatement(sql, values) };
  }
};

const githubApiUrl = "https://github.self-check";
const webhookSecret = "self-check-webhook-secret";
const privateKey = generateKeyPairSync("rsa", { modulusLength: 2048 })
  .privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const bindings = {
  ARTIFACTS: {},
  DB: db,
  REPRO_QUEUE: { async send(_message: RunnerQueueMessage) {} },
  BUGSPRAY_ADMIN_PASSWORD: "local-cloudflare-password",
  BUGSPRAY_DATA_KEY: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
  BUGSPRAY_GITHUB_APP_ID: "321",
  BUGSPRAY_GITHUB_APP_SLUG: "bugspray",
  BUGSPRAY_GITHUB_APP_PRIVATE_KEY: privateKey,
  BUGSPRAY_GITHUB_WEBHOOK_SECRET: webhookSecret,
  GITHUB_API_URL: githubApiUrl,
  BUGSPRAY_TENANT_ID: "self-check",
  BUGSPRAY_TENANT_NAME: "PR gate self-check",
  QA_SUITE_PUBLIC_URL: "https://www.bugspray.io",
  QA_SUITE_TOKEN: "local-cloudflare-token-at-least-32-characters"
} as unknown as BugsprayBindings;

database.prepare(
  "UPDATE settings SET github_installation_id = 123, github_account = 'acme', github_repository_id = 456, github_repository = 'acme/widgets' WHERE id = 1"
).run();

const githubRequests: Array<{ method: string; pathname: string; body: Record<string, unknown> | null }> = [];
const originalFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.origin !== githubApiUrl) return originalFetch(input, init);
  const method = (init?.method || "GET").toUpperCase();
  const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : null;
  githubRequests.push({ method, pathname: url.pathname, body });
  const authorization = String(new Headers(init?.headers).get("authorization"));
  if (url.pathname === "/app/installations/123/access_tokens") {
    assert.match(authorization, /^Bearer [\w-]+\.[\w-]+\.[\w-]+$/, "installation tokens are minted with an app JWT");
    return Response.json({ token: "installation-token" }, { status: 201 });
  }
  assert.equal(authorization, "Bearer installation-token");
  if (url.pathname === "/repos/acme/widgets/pulls/1234") {
    return Response.json({
      html_url: "https://github.com/acme/widgets/pull/1234",
      head: { sha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" },
      state: "open"
    });
  }
  throw new Error(`Unexpected self-check GitHub request: ${method} ${url.pathname}`);
};

const app = createWorkerApp(bindings, async () => {});
const server = app.listen(0, "127.0.0.1");
await once(server, "listening");
const address = server.address();
assert.ok(address && typeof address === "object");
const webhookUrl = `http://127.0.0.1:${address.port}/api/integrations/github/webhook`;

const repository = { id: 456, full_name: "acme/widgets" };
const installation = { id: 123 };
const headSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const pullRequest = {
  number: 1234,
  html_url: "https://github.com/acme/widgets/pull/1234",
  head: { sha: headSha }
};

let deliveryCount = 0;
async function deliver(event: string, payload: unknown, options: { signature?: string; contentType?: string } = {}) {
  deliveryCount += 1;
  const body = JSON.stringify(payload);
  const signature = options.signature ?? `sha256=${createHmac("sha256", webhookSecret).update(body).digest("hex")}`;
  const response = await fetch(webhookUrl, {
    method: "POST",
    headers: {
      "Content-Type": options.contentType ?? "application/json",
      "X-GitHub-Event": event,
      "X-GitHub-Delivery": `delivery-${deliveryCount}`,
      ...(signature ? { "X-Hub-Signature-256": signature } : {})
    },
    body
  });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

function webhookEvents() {
  return database.prepare("SELECT * FROM github_webhook_events ORDER BY rowid").all() as Array<Record<string, unknown>>;
}

const labeledPayload = {
  action: "labeled",
  repository,
  installation,
  sender: { login: "octocat" },
  label: { name: "bugspray" },
  pull_request: pullRequest
};

// An unsigned delivery is rejected before its payload is read, and is still logged.
const unsigned = await deliver("pull_request", labeledPayload, { signature: "" });
assert.equal(unsigned.status, 401);
assert.match(String(unsigned.body.error), /signature could not be verified/);
assert.equal(database.prepare("SELECT COUNT(*) AS count FROM pr_runs").get()?.count, 0);

const forged = await deliver("pull_request", labeledPayload, { signature: `sha256=${"0".repeat(64)}` });
assert.equal(forged.status, 401);

// A signature computed over different bytes than the ones delivered must not verify.
const tampered = await deliver("pull_request", labeledPayload, {
  signature: `sha256=${createHmac("sha256", webhookSecret).update(JSON.stringify({ action: "closed" })).digest("hex")}`
});
assert.equal(tampered.status, 401);

const wrongContentType = await deliver("pull_request", labeledPayload, { contentType: "application/x-www-form-urlencoded" });
assert.equal(wrongContentType.status, 415);

const malformed = await fetch(webhookUrl, {
  method: "POST",
  headers: {
    "Content-Type": "application/json",
    "X-GitHub-Event": "pull_request",
    "X-GitHub-Delivery": "delivery-malformed",
    "X-Hub-Signature-256": `sha256=${createHmac("sha256", webhookSecret).update("{not json").digest("hex")}`
  },
  body: "{not json"
});
assert.equal(malformed.status, 400);
assert.match(String((await malformed.json() as { error: string }).error), /must be valid JSON/);

const ping = await deliver("ping", { zen: "Non-blocking is better than blocking." });
assert.equal(ping.status, 202);
assert.match(String(ping.body.ignored), /not a pull request gate event/);

const otherRepository = await deliver("pull_request", {
  ...labeledPayload,
  repository: { id: 999, full_name: "acme/other" }
});
assert.equal(otherRepository.status, 202);
assert.match(String(otherRepository.body.ignored), /not the repository connected to bugspray/);

const otherLabel = await deliver("pull_request", { ...labeledPayload, label: { name: "needs-review" } });
assert.equal(otherLabel.status, 202);
assert.match(String(otherLabel.body.ignored), /gate label/);
assert.equal(database.prepare("SELECT COUNT(*) AS count FROM pr_runs").get()?.count, 0);

// The label trigger opens a run for the labelled head commit.
const labeled = await deliver("pull_request", labeledPayload);
assert.equal(labeled.status, 202);
const prRunId = String(labeled.body.prRunId);
assert.match(prRunId, /^pr_run_/);
const prRun = await getPrRun(bindings, prRunId);
assert.ok(prRun);
assert.equal(prRun.repository, "acme/widgets");
assert.equal(prRun.repositoryId, 456);
assert.equal(prRun.pullRequestNumber, 1234);
assert.equal(prRun.pullRequestUrl, "https://github.com/acme/widgets/pull/1234");
assert.equal(prRun.headSha, headSha);
assert.equal(prRun.triggerSource, "label");
assert.equal(prRun.triggeredBy, "octocat");
assert.equal(prRun.impactedRoutes, null);
assert.deepEqual(prRun.reproRunIds, []);
assert.deepEqual(prRun.findings, []);

// A redelivered trigger for the same head commit reuses the open run instead of opening a second.
const redelivered = await deliver("pull_request", labeledPayload);
assert.equal(redelivered.body.prRunId, prRunId);
assert.equal(database.prepare("SELECT COUNT(*) AS count FROM pr_runs").get()?.count, 1);

// A comment trigger carries no head commit, so the gate resolves it through the GitHub API.
const commented = await deliver("issue_comment", {
  action: "created",
  repository,
  installation,
  sender: { login: "reviewer" },
  comment: { body: "@bugspray please run" },
  issue: {
    number: 1234,
    html_url: "https://github.com/acme/widgets/issues/1234",
    pull_request: { html_url: "https://github.com/acme/widgets/pull/1234" }
  }
});
assert.equal(commented.status, 202);
const commentRunId = String(commented.body.prRunId);
assert.notEqual(commentRunId, prRunId, "a different head commit opens its own run");
const commentRun = await getPrRun(bindings, commentRunId);
assert.equal(commentRun?.headSha, "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
assert.equal(commentRun?.triggerSource, "comment");
assert.equal(commentRun?.triggeredBy, "reviewer");
assert.ok(
  githubRequests.some((request) => request.method === "GET" && request.pathname === "/repos/acme/widgets/pulls/1234"),
  "the comment trigger reads the pull request head"
);

// Closing the pull request cancels every run still open for it.
const closed = await deliver("pull_request", {
  action: "closed",
  repository,
  installation,
  pull_request: pullRequest
});
assert.equal(closed.status, 202);
assert.deepEqual(closed.body.cancelledPrRunIds, [prRunId, commentRunId]);
for (const id of [prRunId, commentRunId]) {
  const cancelled = await getPrRun(bindings, id);
  assert.equal(cancelled?.status, "cancelled");
  assert.equal(cancelled?.conclusion, "cancelled");
  assert.ok(cancelled?.completedAt);
}

// Every attempt, verified or not, is logged the way ingestion events are.
const events = webhookEvents();
assert.equal(events.length, deliveryCount + 1, "one row per delivery, including the malformed body");
assert.deepEqual(
  events.map((event) => event.outcome),
  [
    "unverified",
    "unverified",
    "unverified",
    "invalid",
    "invalid",
    "ignored",
    "ignored",
    "ignored",
    "accepted",
    "accepted",
    "accepted",
    "accepted"
  ]
);
assert.deepEqual(
  events.map((event) => event.delivery_id),
  [
    "delivery-1",
    "delivery-2",
    "delivery-3",
    "delivery-4",
    "delivery-malformed",
    "delivery-5",
    "delivery-6",
    "delivery-7",
    "delivery-8",
    "delivery-9",
    "delivery-10",
    "delivery-11"
  ]
);
const accepted = events.filter((event) => event.outcome === "accepted");
assert.equal(accepted[0]?.repository, "acme/widgets");
assert.equal(accepted[0]?.pull_request_number, 1234);
assert.equal(accepted[0]?.sender, "octocat");
assert.equal(accepted[0]?.pr_run_id, prRunId);
assert.equal(events[0]?.error, "The X-Hub-Signature-256 header was missing.");
assert.equal(events[1]?.error, "The X-Hub-Signature-256 header did not match the delivery body.");
assert.equal(events[0]?.repository, null, "unverified payloads are never trusted for log fields");
assert.match(String(events.find((event) => event.outcome === "ignored")?.reason), /not a pull request gate event/);

server.close();
globalThis.fetch = originalFetch;
database.close();
console.log("PR gate self-check passed");
