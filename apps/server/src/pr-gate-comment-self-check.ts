import { routesManifestTree } from "./pr-gate-routes-tree-fixture.js";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { once } from "node:events";
import { createHmac, generateKeyPairSync } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { PrRunDetail, PrRunImpact } from "../../shared/types.js";
import { hashToken, type BugsprayBindings, type RunnerQueueMessage, type SqlValue } from "./cloudflare-storage.js";
import { buildPrGateComment, PR_GATE_COMMENT_MARKER } from "./pr-gate-comment.js";
import { decidePrGateConclusion, PR_GATE_MAX_REPLAYS } from "./pr-gate-replay.js";
import { createWorkerApp } from "./worker-app.js";

const rootDir = path.resolve(import.meta.dirname, "../../..");
const database = new DatabaseSync(":memory:");
database.exec("PRAGMA foreign_keys = ON");
for (const file of (await readdir(path.join(rootDir, "migrations"))).filter((name) => name.endsWith(".sql")).sort()) {
  database.exec(await readFile(path.join(rootDir, "migrations", file), "utf8"));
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
  },
  async batch(statements: Array<{ run: () => Promise<unknown> }>) {
    const results = [];
    for (const statement of statements) results.push(await statement.run());
    return results;
  }
};

const objects = new Map<string, Uint8Array>();
const artifacts = {
  async put(key: string, value: ArrayBuffer | Uint8Array | string) {
    objects.set(key, typeof value === "string"
      ? new TextEncoder().encode(value)
      : value instanceof Uint8Array ? value : new Uint8Array(value));
  },
  async get(key: string) {
    const value = objects.get(key);
    if (!value) return null;
    return {
      text: async () => new TextDecoder().decode(value),
      arrayBuffer: async () => value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength)
    };
  },
  async delete(keys: string | string[]) {
    for (const key of Array.isArray(keys) ? keys : [keys]) objects.delete(key);
  }
};

const githubApiUrl = "https://github.self-check";
const webhookSecret = "self-check-webhook-secret";
const tenantId = "self-check";
const publicUrl = "https://bugspray.self-check";
const privateKey = generateKeyPairSync("rsa", { modulusLength: 2048 })
  .privateKey.export({ type: "pkcs8", format: "pem" }).toString();

const queued: RunnerQueueMessage[] = [];
const bindings = {
  ARTIFACTS: artifacts,
  DB: db,
  REPRO_QUEUE: { async send(message: RunnerQueueMessage) { queued.push(message); } },
  BUGSPRAY_ADMIN_PASSWORD: "local-cloudflare-password",
  BUGSPRAY_DATA_KEY: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
  BUGSPRAY_GITHUB_APP_ID: "321",
  BUGSPRAY_GITHUB_APP_SLUG: "bugspray",
  BUGSPRAY_GITHUB_APP_PRIVATE_KEY: privateKey,
  BUGSPRAY_GITHUB_WEBHOOK_SECRET: webhookSecret,
  GITHUB_API_URL: githubApiUrl,
  BUGSPRAY_TENANT_ID: tenantId,
  BUGSPRAY_TENANT_NAME: "PR gate comment self-check",
  QA_SUITE_PUBLIC_URL: publicUrl,
  QA_SUITE_TOKEN: "local-cloudflare-token-at-least-32-characters"
} as unknown as BugsprayBindings;

const ciToken = "pr-gate-ci-service-token-value-0123456789";
database.prepare(
  `INSERT INTO service_tokens (id, name, token_hash, scopes, created_by, created_at)
   VALUES ('svc_pr_gate', 'PR gate CI', ?, '["read","submit"]', 'self-check', ?)`
).run(await hashToken(ciToken), new Date().toISOString());
database.prepare(
  `UPDATE settings SET github_installation_id = 123, github_account = 'acme',
     github_repository_id = 456, github_repository = 'acme/widgets',
     app_base_url = 'https://app.example.com' WHERE id = 1`
).run();

// ---------------------------------------------------------------------------
// A GitHub stand-in that stores comments the way the real thread does.
// ---------------------------------------------------------------------------

type StoredComment = { id: number; body: string; pullRequestNumber: number };
const comments = new Map<number, StoredComment>();
const tokenRequests: Array<Record<string, unknown> | null> = [];
let commentRequests = 0;
let commentApiAvailable = true;
let nextCommentId = 500;
let nextCheckRunId = 900;
const originalFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.origin !== githubApiUrl) return originalFetch(input, init);
  const method = (init?.method || "GET").toUpperCase();
  const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : null;
  if (url.pathname === "/app/installations/123/access_tokens") {
    tokenRequests.push(body);
    return Response.json({ token: "installation-token" }, { status: 201 });
  }
  // The gate looks for a stranded check run carrying this run's external_id before
  // opening a new one. Nothing is stranded here, so the lookup finds nothing.
  if (/^\/repos\/acme\/widgets\/commits\/[0-9a-f]+\/check-runs$/.test(url.pathname) && method === "GET") {
    return Response.json({ check_runs: [] });
  }
  if (url.pathname === "/repos/acme/widgets/check-runs" && method === "POST") {
    nextCheckRunId += 1;
    return Response.json(
      { id: nextCheckRunId, html_url: `https://github.com/acme/widgets/runs/${nextCheckRunId}` },
      { status: 201 }
    );
  }
  const checkRun = url.pathname.match(/^\/repos\/acme\/widgets\/check-runs\/(\d+)$/);
  if (checkRun && method === "PATCH") {
    return Response.json({ id: Number(checkRun[1]), html_url: `https://github.com/acme/widgets/runs/${checkRun[1]}` });
  }
  const thread = url.pathname.match(/^\/repos\/acme\/widgets\/issues\/(\d+)\/comments$/);
  if (thread && !commentApiAvailable) return Response.json({ message: "Resource not accessible by integration" }, { status: 403 });
  if (thread) {
    const pullRequestNumber = Number(thread[1]);
    commentRequests += 1;
    if (method === "GET") {
      return Response.json([...comments.values()]
        .filter((comment) => comment.pullRequestNumber === pullRequestNumber)
        .map((comment) => ({ id: comment.id, html_url: commentUrl(comment.id), body: comment.body })));
    }
    nextCommentId += 1;
    comments.set(nextCommentId, { id: nextCommentId, body: String(body?.body || ""), pullRequestNumber });
    return Response.json({ id: nextCommentId, html_url: commentUrl(nextCommentId), body: body?.body }, { status: 201 });
  }
  const edit = url.pathname.match(/^\/repos\/acme\/widgets\/issues\/comments\/(\d+)$/);
  if (edit && method === "PATCH") {
    commentRequests += 1;
    const id = Number(edit[1]);
    const existing = comments.get(id);
    if (!existing) return Response.json({ message: "Not Found" }, { status: 404 });
    existing.body = String(body?.body || "");
    return Response.json({ id, html_url: commentUrl(id), body: existing.body });
  }
  const routes = routesManifestTree(url.pathname, "acme/widgets"); if (routes && method === "GET") return routes;
  throw new Error(`Unexpected self-check GitHub request: ${method} ${url.pathname}`);
};

function commentUrl(id: number) {
  return `https://github.com/acme/widgets/pull/1234#issuecomment-${id}`;
}

const app = createWorkerApp(bindings, async () => {});
const server = app.listen(0, "127.0.0.1");
await once(server, "listening");
const address = server.address();
assert.ok(address && typeof address === "object");
const origin = `http://127.0.0.1:${address.port}`;

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const now = new Date().toISOString();

function addFinding(input: { id: string; title: string; url: string; status: string; withScript: boolean }) {
  database.prepare(
    `INSERT INTO findings (id, title, description, url, severity, status, repro_steps, tags,
       requires_auth, created_at, updated_at, repro_validation_status)
     VALUES (?, ?, 'Self-check finding.', ?, 7.5, ?, '["Open the page"]', '[]', 0, ?, ?, 'passed')`
  ).run(input.id, input.title, input.url, input.status, now, now);
  if (!input.withScript) return;
  const artifactId = `artifact_${input.id}`;
  const objectKey = `findings/${input.id}/repro.spec.ts`;
  objects.set(objectKey, new TextEncoder().encode("// step 1\nimport { test } from '@playwright/test';\n"));
  database.prepare(
    `INSERT INTO artifacts (id, finding_id, repro_run_id, kind, filename, mime_type, size_bytes, object_key, created_at)
     VALUES (?, ?, NULL, 'repro_script', 'repro.spec.ts', 'text/plain', 64, ?, ?)`
  ).run(artifactId, input.id, objectKey, now);
  database.prepare("UPDATE findings SET active_repro_script_artifact_id = ? WHERE id = ?").run(artifactId, input.id);
}

addFinding({ id: "f_forecast", title: "Forecast totals wrong", url: "https://app.example.com/revenue/forecast", status: "fixed", withScript: true });
addFinding({ id: "f_swept", title: "Sweep found a broken filter", url: "https://app.example.com/revenue/forecast", status: "needs_review", withScript: false });

function findingNumber(id: string) {
  const publicNumber = Number(database.prepare("SELECT public_number FROM findings WHERE id = ?").get(id)?.public_number);
  assert.ok(Number.isSafeInteger(publicNumber) && publicNumber > 0, `${id} has a public number`);
  return publicNumber;
}

const impact: PrRunImpact = {
  coverage: "partial",
  routePaths: ["/", "/records", "/revenue", "/revenue/forecast"],
  impactedRoutes: [{
    path: "/revenue/forecast",
    name: "revenue forecast",
    changedFiles: ["src/features/revenue/forecastUtils.ts"],
    reasons: [{
      changedFile: "src/features/revenue/forecastUtils.ts",
      componentFile: "src/router/views/revenue/forecast.vue",
      via: "import-chain",
      distance: 1,
      chain: ["src/features/revenue/forecastUtils.ts", "src/router/views/revenue/forecast.vue"]
    }],
    weight: 6.5,
    budgetShare: 1
  }],
  uncoveredChanges: [{
    file: "README.md",
    classification: "docs",
    reason: "Documentation does not ship to a route."
  }],
  changedFiles: ["src/features/revenue/forecastUtils.ts", "README.md"],
  warnings: []
};

let deliveryCount = 0;
async function trigger(pullRequestNumber: number, headSha: string) {
  deliveryCount += 1;
  const body = JSON.stringify({
    action: "labeled",
    repository: { id: 456, full_name: "acme/widgets" },
    installation: { id: 123 },
    sender: { login: "octocat" },
    label: { name: "bugspray" },
    pull_request: {
      number: pullRequestNumber,
      html_url: `https://github.com/acme/widgets/pull/${pullRequestNumber}`,
      head: { sha: headSha }
    }
  });
  const response = await fetch(`${origin}/api/integrations/github/webhook`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-GitHub-Event": "pull_request",
      "X-GitHub-Delivery": `delivery-${deliveryCount}`,
      "X-Hub-Signature-256": `sha256=${createHmac("sha256", webhookSecret).update(body).digest("hex")}`
    },
    body
  });
  assert.equal(response.status, 202);
  return String((await response.json() as { prRunId: string }).prRunId);
}

async function startReplays(prRunId: string) {
  const response = await fetch(`${origin}/api/pr-runs/${prRunId}/replays`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${ciToken}` },
    body: JSON.stringify({ previewUrl: "https://pr-1234.next.syncly-dev.net", impact })
  });
  const body = await response.text();
  assert.equal(response.status, 202, body);
  return JSON.parse(body) as PrRunDetail;
}

async function finishReplay(reproRunId: string, outcome: "reproduced" | "not_reproduced" | "inconclusive" | "failed_to_run") {
  const job = database.prepare("SELECT id FROM runner_jobs WHERE repro_run_id = ?").get(reproRunId) as { id: string };
  const message = queued.filter((entry) => entry.jobId === job.id).at(-1);
  assert.ok(message);
  if (outcome !== "failed_to_run") {
    const videoKey = `runs/${reproRunId}/run.webm`;
    database.prepare(`INSERT INTO artifacts (id, repro_run_id, kind, filename, mime_type, size_bytes, object_key, created_at)
      VALUES (?, ?, 'video', 'run.webm', 'video/webm', 2048, ?, ?)`)
      .run(`artifact_video_${reproRunId}`, reproRunId, videoKey, new Date().toISOString());
  }
  const response = await fetch(`${origin}/api/internal/repro-runs/${job.id}/complete`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${message.token}`,
      "X-Bugspray-Tenant": tenantId
    },
    body: JSON.stringify({ outcome, summary: "Self-check replay finished.",
      ...(outcome === "failed_to_run" ? { error: "Application unavailable during authentication validation: preview returned HTTP 403." } : {}) })
  });
  assert.equal(response.status, 200, await response.text());
}

function gateComment() {
  const found = [...comments.values()].filter((comment) => comment.body.includes(PR_GATE_COMMENT_MARKER));
  assert.equal(found.length, 1, "exactly one bugspray comment exists on the pull request");
  return found[0]!;
}

async function readPrRun(prRunId: string) {
  const response = await fetch(`${origin}/api/pr-runs/${prRunId}`, {
    headers: { Authorization: `Bearer ${ciToken}` }
  });
  assert.equal(response.status, 200);
  return await response.json() as PrRunDetail;
}

function gateCommentFor(pullRequestNumber: number) {
  const found = [...comments.values()].filter((comment) =>
    comment.pullRequestNumber === pullRequestNumber && comment.body.includes(PR_GATE_COMMENT_MARKER));
  assert.equal(found.length, 1, `exactly one bugspray comment exists on pull request ${pullRequestNumber}`);
  return found[0]!;
}

/** Closes a pull request the way GitHub reports it, merged or abandoned. */
async function closePullRequest(pullRequestNumber: number) {
  deliveryCount += 1;
  const body = JSON.stringify({
    action: "closed",
    repository: { id: 456, full_name: "acme/widgets" },
    installation: { id: 123 },
    sender: { login: "octocat" },
    pull_request: {
      number: pullRequestNumber,
      html_url: `https://github.com/acme/widgets/pull/${pullRequestNumber}`,
      head: { sha: "0".repeat(40) }
    }
  });
  const response = await fetch(`${origin}/api/integrations/github/webhook`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-GitHub-Event": "pull_request",
      "X-GitHub-Delivery": `delivery-${deliveryCount}`,
      "X-Hub-Signature-256": `sha256=${createHmac("sha256", webhookSecret).update(body).digest("hex")}`
    },
    body
  });
  assert.equal(response.status, 202, await response.text());
}

// ---------------------------------------------------------------------------
// First trigger: the comment is created while the replays run.
// ---------------------------------------------------------------------------

const firstRunId = await trigger(1234, "a".repeat(40));
const firstRun = await startReplays(firstRunId);
// Execution failures must remain visible even when analysis warnings and the replay cap coexist.
const failedReplay = { ...firstRun.replays[0]!, outcome: "inconclusive" as const,
  reason: "Replay could not run: Authentication validation returned 403." };
const skippedReplay = { ...failedReplay, findingId: "skipped", selection: "skipped" as const,
  outcome: "skipped" as const, reason: "Replay cap" };
const failureDecision = decidePrGateConclusion({ coverage: "partial", previewUrl: firstRun.previewUrl,
  previewUrlTemplate: "https://pr-{number}.next.syncly-dev.net", impactedRouteCount: 1,
  unexercisableChanges: [], warnings: ["dynamic route", "root guard", "logout guard"],
  replays: [failedReplay, skippedReplay] });
assert.equal(failureDecision.conclusion, "neutral");
assert.equal(failureDecision.output.title, "Replay execution blocked");
assert.match(failureDecision.output.summary, /403/);
const failedComment = buildPrGateComment({ prRun: { ...firstRun, conclusion: "neutral",
  summary: failureDecision.output.summary,
  impact: { ...impact, warnings: ["dynamic route", "root guard", "logout guard"] },
  replays: [failedReplay, skippedReplay] }, discovered: [], publicUrl });
assert.match(failedComment, /1 could not run, 1 not attempted/);
assert.match(failedComment, /3 route-analysis limitations/);
assert.match(failedComment, /not discovered product bugs/);
assert.match(failedComment, /separate merge check/);
assert.match(failureDecision.output.text || "", /403/);
assert.equal(comments.size, 1, "the gate opens exactly one comment");
const created = gateComment();
assert.equal(created.pullRequestNumber, 1234);
// One sentence, not a heading and a table: a four-line comment does not need a section header.
assert.match(created.body, /\*\*Bugspray\*\* /);
assert.match(created.body, /is checking the/);
assert.match(created.body, /1 route this PR touches/);
assert.match(created.body, /is checking the/);
// The detail the comment used to inline is on the run page, which every one of these links to.
assert.equal(
  /forecastUtils\.ts/.test(created.body),
  false,
  "an impacted route is named by its path; the import chain that justifies it stays on the run page"
);
assert.equal(
  /README\.md/.test(created.body),
  false,
  "the changed files no route can reach stay on the run page"
);
assert.equal(created.body.includes("|"), false, "the comment carries no tables at all");
assert.equal(
  created.body.split("\n").length <= 12,
  true,
  `the comment is short enough to read in the thread:\n${created.body}`
);
assert.match(created.body, new RegExp(`\\[Run details\\]\\(${publicUrl}/pr-runs/${firstRunId}\\)`));
assert.match(created.body, /\[Preview deployment\]\(https:\/\/pr-1234\.next\.syncly-dev\.net\)/);
assert.equal(
  /<video|!\[.*\]\(.*\.(?:mp4|webm|gif)\)/.test(created.body),
  false,
  "evidence is linked, never embedded"
);
assert.match(created.body, /\[Run details\]/);
assert.equal(firstRun.replays.length, 1);

// The comment token is scoped to pull request write on the connected repository alone.
assert.ok(tokenRequests.some((body) => JSON.stringify(body) === JSON.stringify({
  repository_ids: [456],
  permissions: { pull_requests: "write" }
})), "the comment path requests a pull_requests: write token");
assert.equal(
  tokenRequests.some((body) => JSON.stringify(body || {}).includes("issues")),
  false,
  "the gate never requests issue write access"
);

// ---------------------------------------------------------------------------
// The gate concludes: the same comment is rewritten, not appended to.
// ---------------------------------------------------------------------------

const commentIdBeforeConclusion = created.id;
// What the advisory tier found is linked to the run the way a sweep reports it.
database.prepare(
  "INSERT INTO pr_run_findings (pr_run_id, finding_id, relationship, created_at) VALUES (?, 'f_swept', 'discovered', ?)"
).run(firstRunId, new Date().toISOString());

await finishReplay(firstRun.replays[0]!.reproRunId!, "reproduced");
const concluded = gateComment();
assert.equal(concluded.id, commentIdBeforeConclusion, "concluding edits the comment in place");
assert.equal(comments.size, 1);
assert.match(concluded.body, /found a regression:/);
assert.match(
  concluded.body,
  new RegExp(`\\[Forecast totals wrong\\]\\(${publicUrl}/findings/${findingNumber("f_forecast")}\\) is back on \`/revenue/forecast\``),
  "the one result that blocks a merge is named in the comment, not counted and linked"
);
assert.match(concluded.body, /found a regression:/);
assert.equal(/is checking the/.test(concluded.body), false, "the running headline is replaced, not appended to");
assert.match(
  concluded.body,
  new RegExp(`The sweep also filed \\[Sweep found a broken filter\\]\\(${publicUrl}/findings/${findingNumber("f_swept")}\\)`),
  "what was explored is reported alongside what was replayed, and the run page never lists it"
);

// ---------------------------------------------------------------------------
// Re-trigger on a new head commit: still one comment, still edited in place.
// ---------------------------------------------------------------------------

const secondRunId = await trigger(1234, "b".repeat(40));
assert.notEqual(secondRunId, firstRunId, "a new head commit opens a new run");
const secondRun = await startReplays(secondRunId);
const rewritten = gateComment();
assert.equal(rewritten.id, commentIdBeforeConclusion, "a re-trigger updates the existing comment");
assert.equal(comments.size, 1, "a re-trigger never opens a second comment");
assert.match(rewritten.body, /is checking the/);
assert.match(rewritten.body, new RegExp(`\\[Run details\\]\\(${publicUrl}/pr-runs/${secondRunId}\\)`));
assert.equal(
  database.prepare("SELECT comment_id FROM pr_runs WHERE id = ?").get(secondRunId)?.comment_id,
  commentIdBeforeConclusion,
  "the run records the comment it is keeping up to date"
);

await finishReplay(secondRun.replays[0]!.reproRunId!, "not_reproduced");
const passed = gateComment();
assert.equal(passed.id, commentIdBeforeConclusion);
assert.match(passed.body, /no regressions/);

// ---------------------------------------------------------------------------
// A deleted comment is rewritten rather than lost, and a thread bugspray has
// commented on before is recovered without a local record.
// ---------------------------------------------------------------------------

comments.delete(commentIdBeforeConclusion);
const thirdRunId = await trigger(1234, "c".repeat(40));
await startReplays(thirdRunId);
const recreated = gateComment();
assert.notEqual(recreated.id, commentIdBeforeConclusion, "a deleted comment is replaced");
assert.equal(comments.size, 1);

database.prepare("UPDATE pr_runs SET comment_id = NULL, comment_url = NULL").run();
const fourthRunId = await trigger(1234, "d".repeat(40));
await startReplays(fourthRunId);
const recovered = gateComment();
assert.equal(
  recovered.id,
  recreated.id,
  "with no local record the comment is found by its marker instead of duplicated"
);
assert.equal(comments.size, 1);
assert.ok(commentRequests > 0);

// A second pull request gets its own comment.
const otherRunId = await trigger(4321, "e".repeat(40));
await startReplays(otherRunId);
assert.equal(comments.size, 2, "each pull request keeps its own comment");
assert.equal(
  [...comments.values()].filter((comment) => comment.pullRequestNumber === 4321).length,
  1
);

// ---------------------------------------------------------------------------
// A run whose head commit was force-pushed over never writes over the current
// head's comment, however late its replays report back.
// ---------------------------------------------------------------------------

const supersededRunId = await trigger(5678, "1".repeat(40));
const supersededRun = await startReplays(supersededRunId);
const currentRunId = await trigger(5678, "2".repeat(40));
const currentRun = await startReplays(currentRunId);
assert.notEqual(currentRunId, supersededRunId);
assert.equal(
  (await readPrRun(supersededRunId)).status,
  "cancelled",
  "a run whose head was replaced is cancelled rather than left to report on a commit nobody is reviewing"
);
assert.equal((await readPrRun(supersededRunId)).conclusion, "cancelled");

// The stale run's replay comes back last, and regresses.
await finishReplay(supersededRun.replays[0]!.reproRunId!, "reproduced");
const afterStraggler = gateCommentFor(5678);
assert.match(
  afterStraggler.body,
  new RegExp(`\\[Run details\\]\\(${publicUrl}/pr-runs/${currentRunId}\\)`),
  "the comment still describes the head being reviewed"
);
assert.equal(
  /found a regression:/.test(afterStraggler.body),
  false,
  "a superseded run does not publish its verdict over the current head's comment"
);
await finishReplay(currentRun.replays[0]!.reproRunId!, "not_reproduced");
assert.match(gateCommentFor(5678).body, /no regressions/, "the current head still publishes its own verdict");

// ---------------------------------------------------------------------------
// Closing a pull request concludes the check and says so on the comment.
// ---------------------------------------------------------------------------

const closingRunId = await trigger(2468, "3".repeat(40));
await startReplays(closingRunId);
assert.match(gateCommentFor(2468).body, /is checking the/);
await closePullRequest(2468);
assert.equal((await readPrRun(closingRunId)).status, "cancelled");
const afterClose = gateCommentFor(2468);
assert.match(afterClose.body, /could not verify this pull request/);
assert.equal(
  /is checking the/.test(afterClose.body),
  false,
  "a closed pull request stops claiming the gate is still running"
);

// ---------------------------------------------------------------------------
// A run at the scale the gate actually reaches.
//
// SynclyUS/snc-spa#3137 selected fourteen findings across three routes. Rendered the old way that
// is a per-route table carrying three file paths a row, fourteen replay rows, a list of changed
// files no route reaches and a list of everything the analysis could not resolve -- and a reviewer
// reads none of it. The comment has to stay short at this size, and the run page has to keep every
// item that left it.
// ---------------------------------------------------------------------------

const workflowRoutes = ["/workflows/:uuid", "/workflows", "/journeys"];
for (let index = 1; index <= 14; index += 1) {
  addFinding({
    id: `f_wf_${String(index).padStart(2, "0")}`,
    title: `Workflow detail regression candidate ${index}`,
    url: `https://app.example.com/workflows/${index}`,
    status: index === 1 ? "fixed" : "open",
    withScript: true
  });
}

const wideImpact: PrRunImpact = {
  coverage: "partial",
  routePaths: [...workflowRoutes, "/", "/records"],
  impactedRoutes: workflowRoutes.map((path, index) => ({
    path,
    name: path,
    changedFiles: ["src/features/workflows/hub.ts"],
    reasons: [0, 1, 2].map((step) => ({
      changedFile: "src/features/workflows/hub.ts",
      componentFile: `src/router/views/workflows/view${step}.vue`,
      via: "import-chain",
      distance: 2,
      chain: [
        "src/features/workflows/hub.ts",
        `src/features/workflows/composables/useWorkflow${step}.ts`,
        `src/router/views/workflows/view${step}.vue`
      ]
    })),
    weight: 6 - index,
    budgetShare: [0.5, 0.3, 0.2][index]!
  })),
  uncoveredChanges: [
    { file: "infra/terraform/main.tf", classification: "infrastructure", reason: "Infrastructure does not ship to a route." },
    { file: "docs/workflows.md", classification: "docs", reason: "Documentation does not ship to a route." }
  ],
  changedFiles: ["src/features/workflows/hub.ts", "infra/terraform/main.tf", "docs/workflows.md"],
  warnings: [
    "src/router/views/workflows/lazy.vue could not be resolved to a route component.",
    "src/features/workflows/dynamic.ts is imported through an expression the analysis cannot follow."
  ]
};

const wideRunId = await trigger(3137, "9".repeat(40));
const wideResponse = await fetch(`${origin}/api/pr-runs/${wideRunId}/replays`, {
  method: "POST",
  headers: { "Content-Type": "application/json", Authorization: `Bearer ${ciToken}` },
  body: JSON.stringify({ previewUrl: "https://pr-3137.next.syncly-dev.net", impact: wideImpact })
});
const wideBody = await wideResponse.text();
assert.equal(wideResponse.status, 202, wideBody);
const wideStarted = JSON.parse(wideBody) as PrRunDetail;
assert.equal(wideStarted.replays.length, 14, "every candidate is still recorded");

function replayFor(detail: PrRunDetail, findingId: string) {
  const replay = detail.replays.find((entry) => entry.findingId === findingId);
  assert.ok(replay, `${findingId} was selected`);
  return replay;
}
// This is the run that took 28 minutes. All fourteen are still selected and still listed, but only
// PR_GATE_MAX_REPLAYS of them start a container now, and the one finding that was fixed -- the only
// one that could regress -- is always among them.
const wideReplayed = wideStarted.replays.filter((replay) => replay.selection === "replayed");
assert.equal(wideReplayed.length, PR_GATE_MAX_REPLAYS, "the replay cap bounds the containers this run starts");
assert.equal(
  wideStarted.replays.filter((replay) => replay.outcome === "skipped").length,
  14 - PR_GATE_MAX_REPLAYS
);
assert.equal(replayFor(wideStarted, "f_wf_01").selection, "replayed", "the fixed finding is never skipped");
// The regression reports last, so the comment is written once every replay has a verdict. A run
// that settles on a regression does not wait for the rest, which is deliberate and unchanged.
for (const replay of wideReplayed.filter((entry) => entry.findingId !== "f_wf_01")) {
  await finishReplay(replay.reproRunId!, "inconclusive");
}
await finishReplay(replayFor(wideStarted, "f_wf_01").reproRunId!, "reproduced");

const wide = gateCommentFor(3137);
assert.match(wide.body, /found a regression:/);
assert.match(
  wide.body,
  new RegExp(`\\[Workflow detail regression candidate 1\\]\\(${publicUrl}/findings/${findingNumber("f_wf_01")}\\) is back on \`/workflows/:uuid\``),
  "the regression is legible in the comment itself, at any scale"
);
// The regression is named; the other thirteen results are on the run page, not counted here.
assert.match(wide.body, /found a regression:/);
assert.doesNotMatch(wide.body, /%/, "percentages are sweep-budget internals and belong on the run page");
// What the analysis could not resolve qualifies the verdict, and the run page is where it is
// explained; the comment carries the verdict itself.
assert.doesNotMatch(wide.body, /could not resolve/);
assert.match(wide.body, /\[Preview deployment\]\(https:\/\/pr-3137\.next\.syncly-dev\.net\)/);
assert.equal(
  wide.body.split("\n").length <= 10,
  true,
  `fourteen replays across three routes still fit in a comment:\n${wide.body}`
);
assert.equal(wide.body.length <= 1400, true, `the comment stays bounded at this scale (${wide.body.length} characters)`);
for (const absent of ["useWorkflow0.ts", "→", "|", "infra/terraform/main.tf", "could not be resolved to a route component"]) {
  assert.equal(wide.body.includes(absent), false, `${absent} belongs on the run page, not in the thread`);
}
assert.equal(
  wideStarted.replays.filter((replay) => wide.body.includes(replay.findingTitle)).length,
  1,
  "only the regression is named; the other thirteen are a count"
);

// Everything the comment stopped printing is still on the run page in full -- including the
// findings the cap skipped, which are recorded rather than dropped so a reader can see them.
const widePage = await readPrRun(wideRunId);
assert.equal(widePage.replays.length, 14, "the run page still lists every replay");
assert.deepEqual(
  widePage.replays.map((replay) => replay.outcome).filter((outcome) => outcome === "inconclusive").length,
  PR_GATE_MAX_REPLAYS - 1
);
assert.deepEqual(
  widePage.replays.map((replay) => replay.outcome).filter((outcome) => outcome === "skipped").length,
  14 - PR_GATE_MAX_REPLAYS,
  "a finding past the cap is on the run page, never silently dropped"
);
assert.deepEqual(widePage.impact?.impactedRoutes.map((route) => route.path), workflowRoutes);
assert.deepEqual(
  widePage.impact?.impactedRoutes[0]?.reasons.map((reason) => reason.chain),
  wideImpact.impactedRoutes[0]!.reasons.map((reason) => reason.chain),
  "the import chains the comment no longer prints are unchanged on the run page"
);
assert.deepEqual(widePage.impact?.uncoveredChanges, wideImpact.uncoveredChanges);
assert.deepEqual(widePage.impact?.warnings, wideImpact.warnings);
assert.equal(widePage.conclusion, "failure");
// A regression names the finding rather than echoing the run summary: "1 previously fixed finding
// reproduced" tells a reviewer less than which finding, on which route. The run's own summary is
// still what the comment reuses for every conclusion it cannot name that specifically.
assert.match(
  wide.body,
  /is back on `\/workflows\/:uuid`/,
  "a regression is described by what regressed, not by a count"
);

// ---------------------------------------------------------------------------
// The advisory comment never decides the gate. If GitHub refuses it, the check
// run has already been published and must stand.
// ---------------------------------------------------------------------------

const deniedRunId = await trigger(4321, "9".repeat(40));
const canonicalBeforeDenial = database.prepare("SELECT status,last_repro_run_id,updated_at FROM findings WHERE id = 'f_forecast'").get();
assert.ok(canonicalBeforeDenial);
const deniedRun = await startReplays(deniedRunId);
const deniedReproId = deniedRun.replays[0]!.reproRunId!;
const reproCountBeforeDenial = database.prepare("SELECT COUNT(*) AS n FROM repro_runs").get()?.n;
await finishReplay(deniedReproId, "failed_to_run");
const deniedDone = await readPrRun(deniedRunId);
assert.equal(deniedDone.conclusion, "neutral");
assert.match(deniedDone.summary || "", /execution failure, not a product verdict/);
assert.match(gateCommentFor(4321).body, /403/);
assert.match(gateCommentFor(4321).body, /1 could not run/);
assert.equal(database.prepare("SELECT COUNT(*) AS n FROM repro_runs").get()?.n, reproCountBeforeDenial,
  "an unavailable PR preview must not create a generic retry that mutates a canonical finding");
assert.deepEqual(database.prepare("SELECT status,last_repro_run_id,updated_at FROM findings WHERE id = 'f_forecast'").get(), canonicalBeforeDenial);
const recordedReason = deniedDone.replays[0]!.reason;
assert.match(recordedReason || "", /403/);
database.prepare("UPDATE repro_runs SET error = 'Late changed error' WHERE id = ?").run(deniedReproId);
assert.equal((await readPrRun(deniedRunId)).replays[0]!.reason, recordedReason,
  "a concluded gate preserves the execution reason it published");

console.log("Expected below: warnings proving a refused comment is logged rather than swallowed.");
commentApiAvailable = false;
const degradedRunId = await trigger(9876, "f".repeat(40));
const degraded = await startReplays(degradedRunId);
await finishReplay(degraded.replays[0]!.reproRunId!, "not_reproduced");
const settled = await fetch(`${origin}/api/pr-runs/${degradedRunId}`, { headers: { Authorization: `Bearer ${ciToken}` } });
assert.equal(settled.status, 200);
const settledRun = await settled.json() as PrRunDetail;
assert.equal(settledRun.status, "completed", "a comment the API refused does not hold the gate open");
assert.equal(settledRun.conclusion, "success");
assert.equal(
  [...comments.values()].some((comment) => comment.pullRequestNumber === 9876),
  false
);
commentApiAvailable = true;

server.close();
globalThis.fetch = originalFetch;
database.close();
console.log("PR gate comment self-check passed");
