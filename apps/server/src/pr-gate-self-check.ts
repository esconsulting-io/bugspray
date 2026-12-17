import { routesManifestTree } from "./pr-gate-routes-tree-fixture.js";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { once } from "node:events";
import { createHmac, generateKeyPairSync } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { BugsprayBindings, RunnerQueueMessage, SqlValue } from "./cloudflare-storage.js";
import {
  completePrGateRun,
  getPrRun,
  pruneGitHubWebhookEvents,
  readPrGateConnection,
  startPrGateRun,
  GITHUB_WEBHOOK_EVENT_RETENTION_DAYS
} from "./pr-gate.js";
import { createWorkerApp } from "./worker-app.js";
import {
  githubAppConfig,
  githubIssueState,
  githubPriorityLabel,
  updateGitHubFindingIssue
} from "./github-app.js";

const rootDir = path.resolve(import.meta.dirname, "../../..");
const migrationsDir = path.join(rootDir, "migrations");
const database = new DatabaseSync(":memory:");
database.exec("PRAGMA foreign_keys = ON");
const migrationFiles = (await readdir(migrationsDir)).filter((name) => name.endsWith(".sql")).sort();
for (const file of migrationFiles) {
  database.exec(await readFile(path.join(migrationsDir, file), "utf8"));
}

/** Set to fail the write that persists a freshly created check run id, and nothing else. */
let failCheckRunPersist = false;

function boundStatement(sql: string, values: SqlValue[]) {
  if (failCheckRunPersist && sql.includes("SET check_run_id")) {
    const failed = async () => {
      throw new Error("D1_ERROR: the check run id could not be persisted.");
    };
    return { first: failed, all: failed, run: failed };
  }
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
  QA_SUITE_PUBLIC_URL: "https://syncly.bugspray.io",
  QA_SUITE_TOKEN: "local-cloudflare-token-at-least-32-characters"
} as unknown as BugsprayBindings;

database.prepare(
  "UPDATE settings SET github_installation_id = 123, github_account = 'acme', github_repository_id = 456, github_repository = 'acme/widgets' WHERE id = 1"
).run();

const githubRequests: Array<{ method: string; pathname: string; body: Record<string, unknown> | null }> = [];
let checkRunId = 900;
let commentId = 500;

const createdCheckRuns: Array<{
  id: number;
  html_url: string;
  name: string;
  head_sha: string;
  external_id: string;
}> = [];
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
  if (url.pathname === "/repos/acme/widgets/check-runs" && method === "POST") {
    checkRunId += 1;
    const created = {
      id: checkRunId,
      html_url: `https://github.com/acme/widgets/runs/${checkRunId}`,
      name: String(body?.name),
      head_sha: String(body?.head_sha),
      external_id: String(body?.external_id)
    };
    createdCheckRuns.push(created);
    return Response.json(created, { status: 201 });
  }
  const listing = url.pathname.match(/^\/repos\/acme\/widgets\/commits\/([0-9a-f]+)\/check-runs$/);
  if (listing && method === "GET") {
    const name = url.searchParams.get("check_name");
    return Response.json({
      check_runs: createdCheckRuns.filter(
        (checkRun) => checkRun.head_sha === listing[1] && (!name || checkRun.name === name)
      )
    });
  }
  const update = url.pathname.match(/^\/repos\/acme\/widgets\/check-runs\/(\d+)$/);
  if (update && method === "PATCH") {
    return Response.json({ id: Number(update[1]), html_url: `https://github.com/acme/widgets/runs/${update[1]}` });
  }
  // Concluding a run republishes the pull request comment; it has its own self-check.
  const thread = url.pathname.match(/^\/repos\/acme\/widgets\/issues\/(\d+)\/comments$/);
  if (thread && method === "GET") return Response.json([]);
  if (thread && method === "POST") {
    commentId += 1;
    return Response.json(
      { id: commentId, html_url: `https://github.com/acme/widgets/pull/${thread[1]}#issuecomment-${commentId}` },
      { status: 201 }
    );
  }
  const comment = url.pathname.match(/^\/repos\/acme\/widgets\/issues\/comments\/(\d+)$/);
  if (comment && method === "PATCH") {
    return Response.json({ id: Number(comment[1]), html_url: `https://github.com/acme/widgets/pull/1234#issuecomment-${comment[1]}` });
  }
  if (url.pathname === "/repos/acme/widgets/issues/42" && method === "GET") {
    return Response.json({ labels: [{ name: "bug" }, { name: "priority: low" }] });
  }
  if (url.pathname === "/repos/acme/widgets/labels/priority%3A%20critical" && method === "GET") {
    return Response.json({ message: "Not Found" }, { status: 404 });
  }
  if (url.pathname === "/repos/acme/widgets/labels" && method === "POST") {
    return Response.json({ name: "priority: critical" }, { status: 201 });
  }
  if (url.pathname === "/repos/acme/widgets/issues/42" && method === "PATCH") {
    return Response.json({ number: 42 });
  }
  const routes = routesManifestTree(url.pathname, "acme/widgets"); if (routes && method === "GET") return routes;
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
async function deliver(
  event: string,
  payload: unknown,
  options: { signature?: string; contentType?: string; deliveryId?: string } = {}
) {
  deliveryCount += 1;
  const body = JSON.stringify(payload);
  const signature = options.signature ?? `sha256=${createHmac("sha256", webhookSecret).update(body).digest("hex")}`;
  const deliveryId = options.deliveryId ?? `delivery-${deliveryCount}`;
  const response = await fetch(webhookUrl, {
    method: "POST",
    headers: {
      "Content-Type": options.contentType ?? "application/json",
      "X-GitHub-Event": event,
      ...(deliveryId ? { "X-GitHub-Delivery": deliveryId } : {}),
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
assert.equal(prRun.impact, null);
assert.deepEqual(prRun.reproRunIds, []);
assert.deepEqual(prRun.findings, []);

// The trigger opens a check run and advances it to in_progress.
assert.equal(prRun.checkRunId, 901);
assert.equal(prRun.checkRunUrl, "https://github.com/acme/widgets/runs/901");
assert.equal(prRun.status, "running");
assert.equal(labeled.body.checkRunId, 901);
const created = githubRequests.find(
  (request) => request.method === "POST" && request.pathname === "/repos/acme/widgets/check-runs"
);
assert.deepEqual(created?.body, {
  name: "PR quality gate",
  head_sha: headSha,
  status: "queued",
  details_url: "https://syncly.bugspray.io",
  external_id: prRunId,
  output: {
    title: "Queued",
    summary: `Bugspray queued the pull request quality gate for ${headSha.slice(0, 7)}.`
  }
});
const started = githubRequests.find(
  (request) => request.method === "PATCH" && request.pathname === "/repos/acme/widgets/check-runs/901"
);
assert.equal(started?.body?.status, "in_progress");
assert.equal((started?.body?.output as { title: string }).title, "Running");

// The gate's installation token is scoped to checks: write on the connected repository only.
const tokenBodies = githubRequests
  .filter((request) => request.pathname === "/app/installations/123/access_tokens")
  .map((request) => request.body);
assert.ok(tokenBodies.some((body) => body && JSON.stringify(body) === JSON.stringify({
  repository_ids: [456],
  permissions: { checks: "write" }
})), "check run calls request a checks: write token");
assert.equal(
  tokenBodies.some((body) => JSON.stringify(body || {}).includes("issues")),
  false,
  "the gate never requests issue write access"
);

// A redelivered trigger for the same head commit reuses the open run and its check run.
const redelivered = await deliver("pull_request", labeledPayload);
assert.equal(redelivered.body.prRunId, prRunId);
assert.equal(redelivered.body.checkRunId, 901);
assert.equal(database.prepare("SELECT COUNT(*) AS count FROM pr_runs").get()?.count, 1);
assert.equal(
  githubRequests.filter((request) => request.method === "POST" && request.pathname === "/repos/acme/widgets/check-runs").length,
  1,
  "a redelivered trigger does not open a second check run"
);

// A correctly signed comment from someone without write access reaches classification and is
// refused there: no run, no check run, no installation token, and a logged reason.
const prRunsBeforeDriveBy = database.prepare("SELECT COUNT(*) AS count FROM pr_runs").get()?.count;
const githubRequestsBeforeDriveBy = githubRequests.length;
const driveBy = await deliver("issue_comment", {
  action: "created",
  repository,
  installation,
  sender: { login: "random-drive-by" },
  comment: { body: "@bugspray run the gate", author_association: "NONE" },
  issue: {
    number: 1234,
    html_url: "https://github.com/acme/widgets/issues/1234",
    pull_request: { html_url: "https://github.com/acme/widgets/pull/1234" }
  }
});
assert.equal(driveBy.status, 202);
assert.match(String(driveBy.body.ignored), /requires write access/);
assert.equal(database.prepare("SELECT COUNT(*) AS count FROM pr_runs").get()?.count, prRunsBeforeDriveBy);
assert.equal(githubRequests.length, githubRequestsBeforeDriveBy, "a refused comment reaches no GitHub API call");
assert.match(
  String(webhookEvents().at(-1)?.reason),
  /random-drive-by has NONE repository association/,
  "the refusal is logged with the actor and the association"
);

// A comment trigger carries no head commit, so the gate resolves it through the GitHub API.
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

// Only the newest run for a pull request stays open. The run for the head that was replaced is
// concluded now rather than left in progress to report a verdict on a commit nobody is reviewing.
const superseded = await getPrRun(bindings, prRunId);
assert.equal(superseded?.status, "cancelled");
assert.equal(superseded?.conclusion, "cancelled");
assert.equal(superseded?.summary, `A newer bugspray gate run started for ${"bbbbbbb"}.`);
const supersededCheck = githubRequests.filter(
  (request) => request.method === "PATCH" && request.pathname === "/repos/acme/widgets/check-runs/901"
).at(-1);
assert.equal(supersededCheck?.body?.status, "completed");
assert.equal((supersededCheck?.body?.output as { title: string }).title, "Superseded");

// Reading the head is the one call a comment can reach, so its token is scoped like every other.
const headTokenBodies = githubRequests
  .filter((request) => request.pathname === "/app/installations/123/access_tokens")
  .map((request) => request.body);
assert.ok(headTokenBodies.some((body) => body && JSON.stringify(body) === JSON.stringify({
  repository_ids: [456],
  permissions: { pull_requests: "read" }
})), "the comment trigger reads the head with a pull_requests: read token");
assert.equal(
  headTokenBodies.some((body) => body === null),
  false,
  "the gate never mints an unscoped installation token"
);

// Closing the pull request cancels every run still open for it.
const closed = await deliver("pull_request", {
  action: "closed",
  repository,
  installation,
  pull_request: pullRequest
});
assert.equal(closed.status, 202);
assert.deepEqual(
  closed.body.cancelledPrRunIds,
  [commentRunId],
  "the superseded run was already concluded, so only the current one is left to cancel"
);
const cancelled = await getPrRun(bindings, commentRunId);
assert.equal(cancelled?.status, "cancelled");
assert.equal(cancelled?.conclusion, "cancelled");
assert.equal(cancelled?.summary, "The pull request closed before the quality gate finished.");
assert.ok(cancelled?.completedAt);
const closedCheck = githubRequests.filter(
  (request) => request.method === "PATCH" && request.pathname === "/repos/acme/widgets/check-runs/902"
).at(-1);
assert.equal(closedCheck?.body?.status, "completed");
assert.equal(closedCheck?.body?.conclusion, "cancelled");
assert.equal((closedCheck?.body?.output as { title: string }).title, "Cancelled");

// The conclusion seam the evaluating tier calls completes the check run and the record together.
const evaluated = await deliver("pull_request", {
  ...labeledPayload,
  pull_request: { ...pullRequest, number: 5678, html_url: "https://github.com/acme/widgets/pull/5678" }
});
const evaluatedRun = await getPrRun(bindings, String(evaluated.body.prRunId));
assert.ok(evaluatedRun);
const connection = await readPrGateConnection(bindings);
assert.ok(connection);
const finished = await completePrGateRun(bindings, connection, evaluatedRun, {
  conclusion: "success",
  output: { title: "No regressions", summary: "No impacted route reproduced a known finding." }
});
assert.equal(finished.status, "completed");
assert.equal(finished.conclusion, "success");
const finishedRequest = githubRequests.at(-1);
assert.equal(finishedRequest?.pathname, `/repos/acme/widgets/check-runs/${evaluatedRun.checkRunId}`);
assert.deepEqual(finishedRequest?.body, {
  status: "completed",
  conclusion: "success",
  output: { title: "No regressions", summary: "No impacted route reproduced a known finding.\n\nRepository receipt drift (merged commits): 0" }
});
const storedFinished = await getPrRun(bindings, evaluatedRun.id);
assert.equal(storedFinished?.status, "completed");
assert.equal(storedFinished?.conclusion, "success");
assert.equal(storedFinished?.summary, "No impacted route reproduced a known finding.");
assert.ok(storedFinished?.completedAt);

// A captured delivery replayed after its run finished must not open a second run or check run.
// startPrGateRun only reuses runs that are still queued or running, so nothing else stops this.
const replayPayload = {
  ...labeledPayload,
  pull_request: {
    number: 4242,
    html_url: "https://github.com/acme/widgets/pull/4242",
    head: { sha: "cccccccccccccccccccccccccccccccccccccccc" }
  }
};
const replayFirst = await deliver("pull_request", replayPayload, { deliveryId: "delivery-replayed" });
assert.equal(replayFirst.status, 202);
const replayRun = await getPrRun(bindings, String(replayFirst.body.prRunId));
assert.ok(replayRun);
await completePrGateRun(bindings, connection, replayRun, {
  conclusion: "success",
  output: { title: "No regressions", summary: "The gate finished." }
});
const prRunsBeforeReplay = database.prepare("SELECT COUNT(*) AS count FROM pr_runs").get()?.count;
const checkRunPosts = () => githubRequests.filter(
  (request) => request.method === "POST" && request.pathname === "/repos/acme/widgets/check-runs"
).length;
const checkRunsBeforeReplay = checkRunPosts();
const replayAttack = await deliver("pull_request", replayPayload, { deliveryId: "delivery-replayed" });
assert.equal(replayAttack.status, 202);
assert.match(String(replayAttack.body.ignored), /already processed/);
assert.equal(
  database.prepare("SELECT COUNT(*) AS count FROM pr_runs").get()?.count,
  prRunsBeforeReplay,
  "a replayed delivery opens no second run"
);
assert.equal(checkRunPosts(), checkRunsBeforeReplay, "a replayed delivery opens no second check run");
assert.equal(
  Number(webhookEvents().find((event) => event.delivery_id === "delivery-replayed")?.attempts),
  2,
  "the replay is counted against the delivery it replays rather than dropped silently"
);

// GitHub sends X-GitHub-Delivery on every delivery, so a signed delivery without one is refused
// rather than processed with nothing to deduplicate it against.
const headerless = await deliver("pull_request", labeledPayload, { deliveryId: "" });
assert.equal(headerless.status, 400);
assert.match(String(headerless.body.error), /X-GitHub-Delivery/);

// Two deliveries for one head commit racing the select-then-insert must still open one run. The
// awaits inside startPrGateRun interleave here exactly as two D1 round trips would.
const raceInput = {
  repositoryId: 456,
  repository: "acme/widgets",
  pullRequestNumber: 7777,
  pullRequestUrl: "https://github.com/acme/widgets/pull/7777",
  headSha: "dddddddddddddddddddddddddddddddddddddddd",
  triggerSource: "label" as const,
  triggeredBy: "octocat"
};
const [raceA, raceB] = await Promise.all([
  startPrGateRun(bindings, raceInput),
  startPrGateRun(bindings, raceInput)
]);
assert.equal(raceA.id, raceB.id, "concurrent triggers for one head commit open one run");
assert.equal(
  database.prepare("SELECT COUNT(*) AS count FROM pr_runs WHERE pull_request_number = 7777").get()?.count,
  1
);

// Creating the check run and persisting its id are two steps. If the write between them fails,
// the retry must adopt the check run that already exists on the commit, rather than opening a
// second one and leaving the first queued on the pull request forever.
const strandedPayload = {
  ...labeledPayload,
  pull_request: {
    number: 8888,
    html_url: "https://github.com/acme/widgets/pull/8888",
    head: { sha: "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee" }
  }
};
failCheckRunPersist = true;
const stranded = await deliver("pull_request", strandedPayload, { deliveryId: "delivery-stranded" });
failCheckRunPersist = false;
assert.equal(stranded.status, 502, "the delivery reports the failed write");
const strandedRun = database.prepare(
  "SELECT * FROM pr_runs WHERE pull_request_number = 8888"
).get() as Record<string, unknown>;
assert.equal(strandedRun.check_run_id, null, "the run is left with no check run id");
assert.equal(strandedRun.status, "queued");
const strandedCheckRun = createdCheckRuns.at(-1);
assert.equal(strandedCheckRun?.external_id, strandedRun.id, "a check run was created and stranded");
const checkRunPostsBeforeRetry = checkRunPosts();

const retried = await deliver("pull_request", strandedPayload, { deliveryId: "delivery-stranded-retry" });
assert.equal(retried.status, 202);
assert.equal(checkRunPosts(), checkRunPostsBeforeRetry, "the retry opens no second check run");
assert.equal(retried.body.checkRunId, strandedCheckRun?.id, "the retry adopts the stranded check run");
const recoveredRun = await getPrRun(bindings, String(retried.body.prRunId));
assert.equal(recoveredRun?.id, strandedRun.id, "the retry resumes the same run");
assert.equal(recoveredRun?.checkRunId, strandedCheckRun?.id);
assert.equal(recoveredRun?.status, "running", "the adopted check run is advanced to in_progress");

// The route is public and sits ahead of requireApiAccess, so an unauthenticated flood must not be
// able to grow the table. Identical pre-verification rejections collapse onto one row per hour and
// count attempts instead.
const rowsBeforeFlood = webhookEvents();
const prRunsBeforeFlood = database.prepare("SELECT COUNT(*) AS count FROM pr_runs").get()?.count;
const mismatchError = "The X-Hub-Signature-256 header did not match the delivery body.";
const mismatchAttempts = (rows: Array<Record<string, unknown>>) =>
  Number(rows.find((event) => event.error === mismatchError)?.attempts);
for (let index = 0; index < 50; index += 1) {
  const flooded = await deliver("pull_request", labeledPayload, { signature: `sha256=${"1".repeat(64)}` });
  assert.equal(flooded.status, 401);
}
const rowsAfterFlood = webhookEvents();
assert.equal(rowsAfterFlood.length, rowsBeforeFlood.length, "50 forged deliveries add no rows");
assert.equal(
  mismatchAttempts(rowsAfterFlood),
  mismatchAttempts(rowsBeforeFlood) + 50,
  "the collapsed row counts every forged delivery"
);
assert.equal(database.prepare("SELECT COUNT(*) AS count FROM pr_runs").get()?.count, prRunsBeforeFlood);

// Every attempt, verified or not, is logged the way ingestion events are.
const events = webhookEvents();
assert.equal(events.length, 17, "one row per verified delivery, one per pre-verification rejection kind");
assert.equal(
  events.reduce((total, event) => total + Number(event.attempts), 0),
  deliveryCount + 1,
  "no attempt is lost: the rows account for every delivery, including the malformed body"
);
// Only rows written after the signature matched are marked verified.
assert.deepEqual(
  events.map((event) => Number(event.verified)),
  [0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1]
);
assert.deepEqual(
  events.filter((event) => event.collapse_key).map((event) => String(event.collapse_key).split(":")[0]),
  ["signature_missing", "signature_mismatch", "body"]
);
assert.deepEqual(
  events.map((event) => event.outcome),
  [
    "unverified",
    "unverified",
    "invalid",
    "invalid",
    "ignored",
    "ignored",
    "ignored",
    "accepted",
    "accepted",
    "ignored",
    "accepted",
    "accepted",
    "accepted",
    "accepted",
    "invalid",
    "error",
    "accepted"
  ]
);
assert.deepEqual(
  events.map((event) => event.delivery_id),
  [
    "delivery-1",
    "delivery-2",
    "delivery-4",
    "delivery-malformed",
    "delivery-5",
    "delivery-6",
    "delivery-7",
    "delivery-8",
    "delivery-9",
    "delivery-10",
    "delivery-11",
    "delivery-12",
    "delivery-13",
    "delivery-replayed",
    null,
    "delivery-stranded",
    "delivery-stranded-retry"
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

assert.deepEqual(githubIssueState("needs_review"), null);
assert.deepEqual(githubIssueState("open"), { state: "open", state_reason: "reopened" });
assert.deepEqual(githubIssueState("in_progress"), { state: "open", state_reason: "reopened" });
assert.deepEqual(githubIssueState("fixed"), { state: "closed", state_reason: "completed" });
assert.deepEqual(githubIssueState("dismissed"), { state: "closed", state_reason: "not_planned" });
assert.deepEqual(githubIssueState("duplicate"), { state: "closed", state_reason: "not_planned" });
assert.deepEqual(
  [1, 3, 5, 7, 9].map(githubPriorityLabel),
  ["priority: negligible", "priority: low", "priority: medium", "priority: high", "priority: critical"]
);
await updateGitHubFindingIssue(githubAppConfig(bindings)!, 123, { id: 456, fullName: "acme/widgets" }, {
  issueNumber: 42,
  severity: 9,
  status: "fixed"
});
assert.deepEqual(githubRequests.find(({ method, pathname }) =>
  method === "PATCH" && pathname.endsWith("/issues/42"))?.body, {
  state: "closed",
  state_reason: "completed",
  labels: ["bug", "priority: critical"]
});
assert.deepEqual(githubRequests.find(({ method, pathname }) =>
  method === "POST" && pathname.endsWith("/labels"))?.body, {
  name: "priority: critical",
  color: "b60205",
  description: "Managed by Bugspray from finding severity."
});

// Every installation token minted anywhere in this self-check, on any path, is scoped to the one
// connected repository and to the single permission that call needs. `checks: write` cannot reach
// the issue path and `pull_requests: read` cannot open a check run.
//
// Five shapes are expected, one per capability: `checks: write` moves the check run,
// `contents: read` checks the head commit has a router manifest before analysing it,
// `issues: write` reconciles a linked finding,
// `pull_requests: read` resolves the head a comment trigger names, and `pull_requests: write`
// publishes the advisory comment. This list is an allowlist on purpose — a fourth shape, or an
// unscoped token, must fail here rather than pass unnoticed.
const allTokenBodies = githubRequests
  .filter((request) => request.pathname === "/app/installations/123/access_tokens")
  .map((request) => request.body);
assert.ok(allTokenBodies.length > 0);
for (const tokenBody of allTokenBodies) {
  assert.ok(tokenBody, "no installation token is minted without a scope");
  assert.deepEqual(tokenBody.repository_ids, [456], "tokens are scoped to the connected repository");
}
assert.deepEqual(
  [...new Set(allTokenBodies.map((tokenBody) => JSON.stringify(tokenBody!.permissions)))].sort(),
  ['{"checks":"write"}', '{"contents":"read"}', '{"issues":"write"}', '{"pull_requests":"read"}', '{"pull_requests":"write"}']
);

// Retention bounds the log in age as well as in rate. The prune is throttled to the first write of
// each hour, so a flood cannot turn one forged request into two database statements.
database.prepare(
  "INSERT INTO github_webhook_events (id, created_at, outcome, verified) VALUES (?, ?, 'unverified', 0)"
).run("gh_hook_ancient", new Date(Date.now() - (GITHUB_WEBHOOK_EVENT_RETENTION_DAYS + 1) * 86_400_000).toISOString());
assert.equal(webhookEvents().length, 18);
await pruneGitHubWebhookEvents(bindings, nowInAnHour());
assert.equal(
  database.prepare("SELECT COUNT(*) AS count FROM github_webhook_events WHERE id = 'gh_hook_ancient'").get()?.count,
  0,
  "an attempt past the retention window is dropped"
);
assert.equal(webhookEvents().length, 17, "retention keeps every attempt inside the window");

// The automatic registered-suites flow is scheduled before the gate. When that scheduling fails,
// a delivery that also asks for the gate still gets its gate rather than a 503 GitHub never retries.
let automaticSchedulingFails = false;
Object.defineProperty(bindings, "BUGSPRAY_AUTOMATIC_PR_ENABLED", {
  configurable: true,
  get() {
    if (automaticSchedulingFails) throw new Error("D1_ERROR: suite registry unavailable.");
    return undefined;
  }
});
const previewComment = (body: string) => deliver("issue_comment", {
  action: "created",
  repository,
  installation,
  sender: { login: "reviewer" },
  comment: { id: 77, body, author_association: "COLLABORATOR" },
  issue: {
    number: 1234,
    html_url: "https://github.com/acme/widgets/issues/1234",
    pull_request: { html_url: "https://github.com/acme/widgets/pull/1234" }
  }
});
automaticSchedulingFails = true;
const gateDespiteAutomatic = await previewComment("@bugspray api=default");
assert.equal(gateDespiteAutomatic.status, 202, JSON.stringify(gateDespiteAutomatic.body));
assert.ok(gateDespiteAutomatic.body.prRunId, "the gate request reached the gate");
assert.equal((gateDespiteAutomatic.body.automatic as { status: string }).status, "schedule_error",
  "and the delivery says the automatic flow was not scheduled");
// A delivery meant only for the automatic flow keeps its 503: that is its only path to a retry.
const automaticOnly = await previewComment("/preview api=default");
assert.equal(automaticOnly.status, 503);
automaticSchedulingFails = false;

function nowInAnHour() {
  return new Date(Date.now() + 3_600_000).toISOString();
}

server.close();
globalThis.fetch = originalFetch;
database.close();
console.log("PR gate self-check passed");
