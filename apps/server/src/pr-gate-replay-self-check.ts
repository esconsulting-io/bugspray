import { routesManifestTree } from "./pr-gate-routes-tree-fixture.js";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { once } from "node:events";
import { createHmac, generateKeyPairSync } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { RUNNER_TOKEN_TTL_SECONDS, type PrRunDetail, type PrRunImpact, type PrRunReplay } from "../../shared/types.js";
import { ANALYSIS_RUNNER_TOKEN_TTL_SECONDS, claimRunnerSlot, decryptJson, encryptJson, hashToken, type BugsprayBindings, type RunnerQueueMessage, type SqlValue } from "./cloudflare-storage.js";
import {
  decidePrGateConclusion,
  matchImpactedRoutePath,
  parsePrGateImpact,
  PR_GATE_MAX_REPLAYS,
  PR_GATE_PREVIEW_WAIT_MS,
  PR_GATE_RUN_TIMEOUT_MS,
  prGateChangeIsUnexercisable,
  replayOutcome,
  startPrGateReplays
} from "./pr-gate-replay.js";
import {
  changedFileClassifications,
  DEFAULT_CHANGED_FILE_RULES,
  NON_BLOCKING_CLASSIFICATIONS,
  type ChangedFileRule
} from "./changed-file-taxonomy.js";
import { classifyUncoveredChange } from "./route-impact.js";
import { buildPrGateComment } from "./pr-gate-comment.js";
import { getPrRun } from "./pr-gate.js";
import { recoverWorkerPrGateAnalysis, resumeWorkerPrGatePreviewWait, settleWorkerPrGateRunById } from "./worker-app.js";
import { createWorkerApp, startWorkerFixVerification, sweepWorkerPrGateRuns } from "./worker-app.js";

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
const apiToken = "local-cloudflare-token-at-least-32-characters";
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
  BUGSPRAY_TENANT_NAME: "PR gate replay self-check",
  QA_SUITE_PUBLIC_URL: "https://syncly.bugspray.io",
  QA_SUITE_TOKEN: apiToken
} as unknown as BugsprayBindings;

// CI drives the gate with a managed service token, the same way it submits findings.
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

type CheckRunUpdate = { checkRunId: number; status: string; conclusion?: string; output?: { title: string; summary: string; text?: string } };
const checkRunUpdates: CheckRunUpdate[] = [];
let nextCheckRunId = 900;
let nextCommentId = 500;
const originalFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.origin !== githubApiUrl) return originalFetch(input, init);
  const method = (init?.method || "GET").toUpperCase();
  const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : null;
  if (url.pathname === "/app/installations/123/access_tokens") {
    return Response.json({ token: "installation-token" }, { status: 201 });
  }
  // Before opening a check run the gate looks for a stranded one carrying this
  // run's external_id, so a failed check_run_id write cannot orphan it. No run in
  // this self-check is stranded, so the lookup finds nothing.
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
  const update = url.pathname.match(/^\/repos\/acme\/widgets\/check-runs\/(\d+)$/);
  if (update && method === "PATCH") {
    checkRunUpdates.push({ checkRunId: Number(update[1]), ...(body as Omit<CheckRunUpdate, "checkRunId">) });
    return Response.json({ id: Number(update[1]), html_url: `https://github.com/acme/widgets/runs/${update[1]}` });
  }
  // The advisory comment rides along with every run; it has its own self-check.
  const thread = url.pathname.match(/^\/repos\/acme\/widgets\/issues\/(\d+)\/comments$/);
  if (thread && method === "GET") return Response.json([]);
  if (thread && method === "POST") {
    nextCommentId += 1;
    return Response.json({ id: nextCommentId, html_url: `https://github.com/acme/widgets/pull/${thread[1]}#issuecomment-${nextCommentId}` }, { status: 201 });
  }
  const comment = url.pathname.match(/^\/repos\/acme\/widgets\/issues\/comments\/(\d+)$/);
  if (comment && method === "PATCH") {
    return Response.json({ id: Number(comment[1]), html_url: `https://github.com/acme/widgets/pull/1#issuecomment-${comment[1]}` });
  }
  const routes = routesManifestTree(url.pathname, "acme/widgets"); if (routes && method === "GET") return routes;
  throw new Error(`Unexpected self-check GitHub request: ${method} ${url.pathname}`);
};

const stoppedRunnerJobs: string[] = [];
const app = createWorkerApp(bindings, async (jobId) => { stoppedRunnerJobs.push(jobId); });
const server = app.listen(0, "127.0.0.1");
await once(server, "listening");
const address = server.address();
assert.ok(address && typeof address === "object");
const origin = `http://127.0.0.1:${address.port}`;

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const now = new Date().toISOString();

function addFinding(input: {
  id: string;
  title: string;
  url: string;
  status: string;
  withScript: boolean;
  validation?: string;
  authProfileId?: string;
}) {
  database.prepare(
    `INSERT INTO findings (id, title, description, url, severity, status, repro_steps, tags,
       requires_auth, auth_profile_id, created_at, updated_at, repro_validation_status)
     VALUES (?, ?, 'Self-check finding.', ?, 5.0, ?, '["Open the page"]', '[]', ?, ?, ?, ?, ?)`
  ).run(
    input.id,
    input.title,
    input.url,
    input.status,
    input.authProfileId ? 1 : 0,
    input.authProfileId || null,
    now,
    now,
    input.validation || "passed"
  );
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

addFinding({ id: "f_forecast_fixed", title: "Forecast totals wrong", url: "https://app.example.com/revenue/forecast", status: "fixed", withScript: true });
addFinding({ id: "f_forecast_open", title: "Forecast export stalls", url: "https://app.example.com/revenue/forecast", status: "open", withScript: true });
addFinding({ id: "f_records_noscript", title: "Records filter resets", url: "https://app.example.com/records", status: "fixed", withScript: false });
addFinding({ id: "f_account_fixed", title: "Account header blank", url: "https://app.example.com/accounts/9f2", status: "fixed", withScript: true });
addFinding({ id: "f_dismissed", title: "Not worth replaying", url: "https://app.example.com/revenue/forecast", status: "dismissed", withScript: true });
addFinding({ id: "f_settings_open", title: "Settings toggle flaps", url: "https://app.example.com/settings", status: "open", withScript: true });
// Both fixed, and ordered by finding id within that tier, so these two put the regressing finding
// last -- the position that exposes a run settled before the selection was finished. They have to
// share a tier for that: the cap replays fixed findings first, so an open finding here would sort
// behind the regression instead of ahead of it and the race would never be reached.
addFinding({ id: "f_exports_a_fixed", title: "Export filter forgets", url: "https://app.example.com/exports", status: "fixed", withScript: true });
addFinding({ id: "f_exports_b_fixed", title: "Export totals wrong", url: "https://app.example.com/exports", status: "fixed", withScript: true });
// Fixed findings whose repro script is mid-validation. The gate cannot trust the script, but it
// still has to say so: silently dropping them asserts there was nothing on the route to regress.
addFinding({ id: "f_billing_a_pending", title: "Billing total drifts", url: "https://app.example.com/billing", status: "fixed", withScript: true, validation: "pending" });
addFinding({ id: "f_billing_b_action", title: "Billing invoice blank", url: "https://app.example.com/billing", status: "fixed", withScript: true, validation: "action_required" });
// Same path, a different deployment. Its bug says nothing about this preview.
addFinding({ id: "f_forecast_other_host", title: "Forecast broken elsewhere", url: "https://staging.other-app.test/revenue/forecast", status: "fixed", withScript: true });

// A finding behind the application's login, replayed with the profile's stored session. This is
// the ordinary case on a real deployment and the one the preview rebase exists for.
const authProfileStateKey = "auth/profile_app/state.json.enc";
await artifacts.put(authProfileStateKey, await encryptJson(bindings.BUGSPRAY_DATA_KEY, { cookies: [], origins: [] }));
database.prepare(
  `INSERT INTO auth_profiles
     (id, name, login_url, verify_url, status, storage_state_object_key, preview_origin_patterns,
      created_at, updated_at)
   VALUES ('profile_app', 'Application', 'https://auth.example.com/login',
           'https://app.example.com/home', 'ready', ?, ?, ?, ?)`
).run(authProfileStateKey, JSON.stringify(["https://pr-*.next.syncly-dev.net"]), now, now);
addFinding({
  id: "f_workflow_fixed",
  title: "Workflow header blank",
  url: "https://app.example.com/workflows/8f2c",
  status: "fixed",
  withScript: true,
  authProfileId: "profile_app"
});

// Three routes carrying more findings than one run may replay, for the cap. Each is its own route
// so a cap test cannot be perturbed by the findings another one added.
//
//   /cap-open      3 fixed and 7 open. The cap falls only on findings that could not regress.
//   /cap-fixed    10 fixed. The cap cuts into the blocking tier itself.
//   /cap-priority  4 of each replayable status, so the budget has to choose between them.
for (let index = 1; index <= 10; index += 1) {
  addFinding({
    id: `f_cap_open_${index}`,
    title: `Capped open finding ${index}`,
    url: "https://app.example.com/cap-open",
    status: index <= 3 ? "fixed" : "open",
    withScript: true
  });
  addFinding({
    id: `f_cap_fixed_${index}`,
    title: `Capped fixed finding ${index}`,
    url: "https://app.example.com/cap-fixed",
    status: "fixed",
    withScript: true
  });
}
for (const [status, slug] of [["fixed", "fixed"], ["open", "open"], ["in_progress", "prog"]]) {
  for (let index = 1; index <= 4; index += 1) {
    addFinding({
      id: `f_prio_${slug}_${index}`,
      title: `Priority ${slug} finding ${index}`,
      url: "https://app.example.com/cap-priority",
      status,
      withScript: true
    });
  }
}

const routePaths = ["/", "/records", "/revenue", "/revenue/forecast", "/accounts/:uuid", "/settings", "/exports", "/billing", "/workflows/:uuid", "/cap-open", "/cap-fixed", "/cap-priority", "/:pathMatch(.*)*"];

function impact(input: {
  coverage: PrRunImpact["coverage"];
  paths: string[];
  uncovered?: PrRunImpact["uncoveredChanges"];
}): PrRunImpact {
  return {
    coverage: input.coverage,
    routePaths,
    impactedRoutes: input.paths.map((routePath, index) => ({
      path: routePath,
      name: routePath.replace(/\W+/g, " ").trim() || null,
      changedFiles: ["src/router/views/revenue/forecast.vue"],
      reasons: [{
        changedFile: "src/router/views/revenue/forecast.vue",
        componentFile: "src/router/views/revenue/forecast.vue",
        via: "route-component",
        distance: 0,
        chain: ["src/router/views/revenue/forecast.vue"]
      }],
      weight: 4 - index,
      budgetShare: 1 / input.paths.length
    })),
    uncoveredChanges: input.uncovered || [],
    changedFiles: ["src/router/views/revenue/forecast.vue", ...(input.uncovered || []).map(({ file }) => file)],
    warnings: []
  };
}

// ---------------------------------------------------------------------------
// Route matching: the impacted subset never gets to claim a URL a more specific
// untouched route owns.
// ---------------------------------------------------------------------------

const forecastImpact = impact({ coverage: "covered", paths: ["/revenue/forecast"] });
assert.equal(matchImpactedRoutePath(forecastImpact, "https://app.example.com/revenue/forecast"), "/revenue/forecast");
assert.equal(matchImpactedRoutePath(forecastImpact, "https://app.example.com/revenue"), null);
assert.equal(matchImpactedRoutePath(forecastImpact, "https://app.example.com/records"), null);
assert.equal(matchImpactedRoutePath(forecastImpact, null), null);

const catchAllImpact = impact({ coverage: "covered", paths: ["/:pathMatch(.*)*"] });
assert.equal(
  matchImpactedRoutePath(catchAllImpact, "https://app.example.com/records"),
  null,
  "a catch-all route does not claim a URL that a declared route owns"
);
assert.equal(
  matchImpactedRoutePath(catchAllImpact, "https://app.example.com/nowhere/at/all"),
  "/:pathMatch(.*)*",
  "a URL no declared route owns still belongs to the catch-all"
);
assert.equal(
  matchImpactedRoutePath(impact({ coverage: "covered", paths: ["/accounts/:uuid"] }), "https://app.example.com/accounts/9f2"),
  "/accounts/:uuid"
);

// ---------------------------------------------------------------------------
// Outcome rules
// ---------------------------------------------------------------------------

assert.equal(replayOutcome("replayed", "fixed", "reproduced"), "regressed");
assert.equal(replayOutcome("replayed", "open", "reproduced"), "reproduced", "an already open finding is not a regression");
assert.equal(replayOutcome("replayed", "in_progress", "reproduced"), "reproduced");
assert.equal(replayOutcome("replayed", "fixed", "not_reproduced"), "not_reproduced");
assert.equal(replayOutcome("replayed", "fixed", "inconclusive"), "inconclusive");
assert.equal(replayOutcome("replayed", "fixed", "failed_to_run"), "inconclusive");
assert.equal(replayOutcome("replayed", "fixed", null), "pending");
assert.equal(replayOutcome("uncovered", "fixed", null), "uncovered");
assert.equal(replayOutcome("blocked", "fixed", null), "blocked");

// A partly covered diff whose unreachable files still ship nowhere may pass; one that
// touches code no route can reach may not.
function conclusionFor(
  coverage: PrRunImpact["coverage"],
  unexercisable: string[],
  replays: PrRunReplay[] = [],
  warnings: string[] = []
) {
  return decidePrGateConclusion({
    coverage,
    previewUrl: "https://pr-1.next.syncly-dev.net",
    previewUrlTemplate: "https://pr-{number}.next.syncly-dev.net",
    impactedRouteCount: 1,
    unexercisableChanges: unexercisable,
    warnings,
    replays
  });
}
assert.equal(conclusionFor("covered", []).conclusion, "success");
assert.equal(conclusionFor("partial", []).conclusion, "success", "documentation and tests do not withhold a pass");
assert.equal(conclusionFor("partial", ["api/src/schema.ts"]).conclusion, "neutral");
assert.equal(conclusionFor("not_covered", []).conclusion, "neutral");
assert.equal(
  conclusionFor("covered", [], [], ["unresolved-component: src/router/index.ts names a component no file exports"]).conclusion,
  "neutral",
  "an analysis that admits it could not see something cannot be the basis of a pass"
);
assert.equal(
  decidePrGateConclusion({
    coverage: "covered",
    previewUrl: null,
    previewUrlTemplate: "https://pr-{number}.next.syncly-dev.net",
    impactedRouteCount: 1,
    unexercisableChanges: [],
    warnings: [],
    replays: []
  }).conclusion,
  "neutral",
  "with no preview deployment there is nothing to replay and nothing to pass"
);
// --- the gate and the analysis answer "does this block?" identically ----------------------
// This is the check that fails if the two lists ever diverge again. The gate no longer keeps a
// list to diverge with -- it derives its verdict from the taxonomy -- so what is asserted here
// is that the derivation actually holds for every classification the analysis can emit, and
// that a classification introduced later blocks on both sides without anyone editing anything.

// The safe list is exactly these three. Assets ship to the client and change what a user sees;
// infrastructure changes what the application runs on. The route walk touched neither, so
// neither can be reported as verified.
assert.deepEqual(NON_BLOCKING_CLASSIFICATIONS.slice().sort(), ["ci", "docs", "test"]);

// Every classification the analysis can produce gets the same verdict from both sides.
for (const classification of changedFileClassifications()) {
  const safe = NON_BLOCKING_CLASSIFICATIONS.includes(classification);
  assert.equal(
    prGateChangeIsUnexercisable(classification),
    !safe,
    `the gate and the taxonomy must agree about ${classification}`
  );
}

// The analysis's own per-file verdict agrees with the gate's per-classification verdict. These
// are computed by different code from different inputs -- a path against the rule patterns, a
// classification string against the rule ids -- so they can only agree by sharing the taxonomy.
for (const [file, classification] of [
  ["src/features/records/RecordsView.spec.ts", "test"],
  ["api/handlers/records.ts", "backend"],
  [".github/workflows/pr-build-main.yml", "ci"],
  ["infra/terraform/main.tf", "infrastructure"],
  ["Dockerfile", "infrastructure"],
  ["vite.config.ts", "build-config"],
  ["docs/architecture.md", "docs"],
  ["public/logo.svg", "assets"],
  ["src/assets/hero.png", "assets"]
] as const) {
  const change = classifyUncoveredChange(file, null);
  assert.equal(change.classification, classification, `${file} should classify as ${classification}`);
  assert.equal(
    prGateChangeIsUnexercisable(change.classification),
    change.blocking,
    `the gate and the analysis disagree about ${file}`
  );
}

// Both of the classifications the decision moved. `assets` blocks because it ships to the
// client; `infrastructure` blocks because it changes runtime behaviour.
assert.equal(prGateChangeIsUnexercisable("assets"), true);
assert.equal(prGateChangeIsUnexercisable("infrastructure"), true);
// And the one that went missing when there were two lists.
assert.equal(prGateChangeIsUnexercisable("hub-mediated"), true);
assert.equal(prGateChangeIsUnexercisable("backend"), true);
assert.equal(prGateChangeIsUnexercisable("docs"), false);

// A classification nobody has heard of blocks. This is the `hub-mediated` failure in the
// abstract: a value reaching the gate that no list mentions must not be waved through.
assert.equal(prGateChangeIsUnexercisable("something-invented-next-year"), true);
assert.equal(prGateChangeIsUnexercisable(""), true);

// A rule added later without a verdict blocks on both sides, with nothing else edited.
const futureRules: ChangedFileRule[] = [
  ...DEFAULT_CHANGED_FILE_RULES,
  { id: "future", pattern: /^weird\//, reason: "A classification added later." } as ChangedFileRule
];
assert.equal(classifyUncoveredChange("weird/thing.xyz", null, futureRules).blocking, true);
assert.equal(prGateChangeIsUnexercisable("future"), true);
assert.deepEqual(changedFileClassifications(futureRules).includes("future"), true);

// An unexercisable change is enough on its own to hold a run back from success.
assert.equal(conclusionFor("covered", ["public/logo.svg"]).conclusion, "neutral");
assert.equal(conclusionFor("covered", ["infra/terraform/main.tf"]).conclusion, "neutral");

// ---------------------------------------------------------------------------
// End to end, through the real webhook, endpoint, and runner callback
// ---------------------------------------------------------------------------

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

async function startReplays(prRunId: string, input: { previewUrl: string | null; impact: PrRunImpact }) {
  const response = await fetch(`${origin}/api/pr-runs/${prRunId}/replays`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${ciToken}` },
    body: JSON.stringify(input)
  });
  assert.equal(response.status, 202, `starting replays for ${prRunId}`);
  return await response.json() as PrRunDetail;
}

async function readPrRun(prRunId: string) {
  const response = await fetch(`${origin}/api/pr-runs/${prRunId}`, {
    headers: { Authorization: `Bearer ${ciToken}` }
  });
  assert.equal(response.status, 200);
  return await response.json() as PrRunDetail;
}

/** Finishes a queued replay the way the container does, video evidence included. */
async function finishReplay(reproRunId: string, outcome: "reproduced" | "not_reproduced") {
  const job = database.prepare("SELECT id FROM runner_jobs WHERE repro_run_id = ?").get(reproRunId) as { id: string };
  const message = queued.filter((entry) => entry.jobId === job.id).at(-1);
  assert.ok(message, `the replay for ${reproRunId} was queued`);
  database.prepare(
    `INSERT INTO artifacts (id, finding_id, repro_run_id, kind, filename, mime_type, size_bytes, object_key, created_at)
     VALUES (?, NULL, ?, 'video', 'run.webm', 'video/webm', 2048, ?, ?)`
  ).run(`artifact_video_${reproRunId}`, reproRunId, `runs/${reproRunId}/run.webm`, new Date().toISOString());
  const response = await fetch(`${origin}/api/internal/repro-runs/${job.id}/complete`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${message.token}`,
      "X-Bugspray-Tenant": tenantId
    },
    body: JSON.stringify({ outcome, summary: "Self-check replay finished.", exitCode: outcome === "reproduced" ? 1 : 0 })
  });
  assert.equal(response.status, 200, await response.text());
}

function replayFor(detail: PrRunDetail, findingId: string) {
  const replay = detail.replays.find((entry) => entry.findingId === findingId);
  assert.ok(replay, `${findingId} was selected for replay`);
  return replay;
}

function lastCheckRun(checkRunId: number | null) {
  const update = checkRunUpdates.filter((entry) => entry.checkRunId === checkRunId).at(-1);
  assert.ok(update, `check run ${checkRunId} was updated`);
  return update;
}

// 1. A previously fixed finding that reproduces on the preview fails the check.
const regressionRunId = await trigger(1001, "a".repeat(40));
const regressionStarted = await startReplays(regressionRunId, {
  previewUrl: "https://pr-1001.next.syncly-dev.net",
  impact: forecastImpact
});
assert.deepEqual(
  regressionStarted.replays.map((replay) => replay.findingId),
  ["f_forecast_fixed", "f_forecast_open"],
  "only findings on the impacted route of this deployment are selected; dismissed findings and " +
  "findings from another host never are"
);
assert.equal(replayFor(regressionStarted, "f_forecast_fixed").selection, "replayed");
assert.equal(replayFor(regressionStarted, "f_forecast_fixed").outcome, "pending");
assert.equal(regressionStarted.status, "running", "the gate stays open while replays are in flight");
assert.equal(regressionStarted.previewUrl, "https://pr-1001.next.syncly-dev.net");
assert.equal(regressionStarted.impact?.coverage, "covered");
assert.deepEqual(regressionStarted.findings, [
  { findingId: "f_forecast_fixed", relationship: "replayed" },
  { findingId: "f_forecast_open", relationship: "replayed" }
]);

const fixedReplay = replayFor(regressionStarted, "f_forecast_fixed");
const openReplay = replayFor(regressionStarted, "f_forecast_open");
assert.ok(fixedReplay.reproRunId && openReplay.reproRunId);
assert.deepEqual(
  regressionStarted.reproRunIds.slice().sort(),
  [fixedReplay.reproRunId, openReplay.reproRunId].sort(),
  "the replays are linked to the run"
);

await finishReplay(openReplay.reproRunId, "reproduced");
const halfway = await readPrRun(regressionRunId);
assert.equal(halfway.status, "running", "the check waits for every replay before concluding");
assert.equal(halfway.conclusion, null);

await finishReplay(fixedReplay.reproRunId, "reproduced");
const regressed = await readPrRun(regressionRunId);
assert.equal(regressed.status, "completed");
assert.equal(regressed.conclusion, "failure");
assert.equal(replayFor(regressed, "f_forecast_fixed").outcome, "regressed");
assert.equal(
  replayFor(regressed, "f_forecast_open").outcome,
  "reproduced",
  "a bug that was already open is reported, not blamed on this pull request"
);
assert.equal(
  replayFor(regressed, "f_forecast_fixed").selectedStatus,
  "fixed",
  "the status the gate selected on survives the replay rewriting findings.status"
);
assert.equal(
  database.prepare("SELECT status FROM findings WHERE id = 'f_forecast_fixed'").get()?.status,
  "fixed",
  "a gate replay asks what a diff would do, so it never rewrites the finding's canonical status"
);
assert.equal(
  database.prepare("SELECT last_repro_run_id FROM findings WHERE id = 'f_forecast_fixed'").get()?.last_repro_run_id,
  null,
  "nor does it become the finding's latest canonical verification"
);
const regressionCheck = lastCheckRun(regressed.checkRunId);
assert.equal(regressionCheck.status, "completed");
assert.equal(regressionCheck.conclusion, "failure");
assert.equal(regressionCheck.output?.title, "1 regression");
assert.match(String(regressionCheck.output?.text), /Forecast totals wrong/);
assert.match(String(regressionCheck.output?.text), /Regressed/);

// 1b. Re-running the same commit reaches the same verdict. Re-triggering a red check is the
// first thing a developer tries, and it must never be the way a regression turns green.
const rerunRunId = await trigger(1001, "a".repeat(40));
assert.notEqual(rerunRunId, regressionRunId, "a completed run is not reused for a new trigger");
const rerunStarted = await startReplays(rerunRunId, {
  previewUrl: "https://pr-1001.next.syncly-dev.net",
  impact: forecastImpact
});
assert.equal(
  replayFor(rerunStarted, "f_forecast_fixed").selectedStatus,
  "fixed",
  "the second run selects on the same status the first one saw"
);
await finishReplay(replayFor(rerunStarted, "f_forecast_open").reproRunId!, "reproduced");
await finishReplay(replayFor(rerunStarted, "f_forecast_fixed").reproRunId!, "reproduced");
const rerun = await readPrRun(rerunRunId);
assert.equal(rerun.conclusion, "failure", "re-running an unchanged commit reaches the same conclusion");
assert.equal(replayFor(rerun, "f_forecast_fixed").outcome, "regressed");

// 1c. A replay that does not reproduce never resolves a finding this pull request did not fix,
// which would otherwise hand the blame for it to whichever pull request the gate sees next.
const flakyRunId = await trigger(1008, "9".repeat(40));
const flaky = await startReplays(flakyRunId, {
  previewUrl: "https://pr-1008.next.syncly-dev.net",
  impact: impact({ coverage: "covered", paths: ["/settings"] })
});
await finishReplay(replayFor(flaky, "f_settings_open").reproRunId!, "not_reproduced");
assert.equal(
  database.prepare("SELECT status FROM findings WHERE id = 'f_settings_open'").get()?.status,
  "open",
  "a clean gate replay does not mark an open finding fixed for the next pull request to be blamed for"
);

// 1d. A runner callback that lands while the selection is still being written must not settle
// the run on a partial list. This starter returns the previous replay's result before the next
// finding has been selected, which is what a fast container does; the finding selected after it
// then regresses, and a run already concluded successful would never take the correction back.
const raceRunId = await trigger(1009, "8".repeat(40));
const raceRun = await getPrRun(bindings, raceRunId);
assert.ok(raceRun);
const inFlight: string[] = [];
await startPrGateReplays(
  bindings,
  raceRun,
  { previewUrl: "https://pr-1009.next.syncly-dev.net", impact: impact({ coverage: "covered", paths: ["/exports"] }) },
  async (findingId, input) => {
    for (const previous of inFlight.splice(0)) await finishReplay(previous, "not_reproduced");
    const started = await startWorkerFixVerification(bindings, findingId, input, { hypothetical: true });
    inFlight.push(started.reproRunId);
    return { reproRunId: started.reproRunId };
  }
);
const midSelection = await readPrRun(raceRunId);
assert.equal(midSelection.status, "running", "a partial selection never settles the run");
assert.equal(midSelection.conclusion, null);
await finishReplay(replayFor(midSelection, "f_exports_b_fixed").reproRunId!, "reproduced");
const raced = await readPrRun(raceRunId);
assert.equal(raced.conclusion, "failure", "the regression selected last still fails the check");
assert.equal(replayFor(raced, "f_exports_b_fixed").outcome, "regressed");

// 2. A finding with no canonical repro script is reported as uncovered, never as a pass.
const uncoveredRunId = await trigger(1002, "b".repeat(40));
const uncovered = await startReplays(uncoveredRunId, {
  previewUrl: "https://pr-1002.next.syncly-dev.net",
  impact: impact({ coverage: "covered", paths: ["/records"] })
});
assert.deepEqual(uncovered.replays.map((replay) => replay.findingId), ["f_records_noscript"]);
assert.equal(replayFor(uncovered, "f_records_noscript").selection, "uncovered");
assert.equal(replayFor(uncovered, "f_records_noscript").outcome, "uncovered");
assert.match(String(replayFor(uncovered, "f_records_noscript").reason), /no canonical repro script/);
assert.equal(uncovered.status, "completed");
assert.equal(uncovered.conclusion, "neutral", "an uncovered finding is never counted as a pass");
assert.equal(lastCheckRun(uncovered.checkRunId).output?.title, "Incomplete coverage");

// 2b. A finding whose repro script is still being validated cannot be replayed, but it is
// reported rather than dropped: leaving it out of the selection entirely lets the gate assert
// there was nothing on the route to regress when there plainly was.
const midValidationRunId = await trigger(1011, "6".repeat(40));
const midValidation = await startReplays(midValidationRunId, {
  previewUrl: "https://pr-1011.next.syncly-dev.net",
  impact: impact({ coverage: "covered", paths: ["/billing"] })
});
assert.deepEqual(
  midValidation.replays.map((replay) => replay.findingId),
  ["f_billing_a_pending", "f_billing_b_action"],
  "a finding mid-validation is still selected"
);
for (const findingId of ["f_billing_a_pending", "f_billing_b_action"]) {
  assert.equal(replayFor(midValidation, findingId).selection, "uncovered", findingId);
  assert.match(String(replayFor(midValidation, findingId).reason), /validation/i, findingId);
}
assert.equal(midValidation.conclusion, "neutral");
assert.equal(lastCheckRun(midValidation.checkRunId).output?.title, "Incomplete coverage");
assert.doesNotMatch(
  String(midValidation.summary),
  /nothing to regress/,
  "the gate never claims an empty route when it dropped every finding on it"
);

// 3. A diff no route can reach concludes neutral rather than success.
const backendRunId = await trigger(1003, "c".repeat(40));
const backend = await startReplays(backendRunId, {
  previewUrl: "https://pr-1003.next.syncly-dev.net",
  impact: impact({
    coverage: "not_covered",
    paths: [],
    uncovered: [{
      file: "api/src/utils/requestGuards.ts",
      classification: "backend",
      reason: "Backend code is outside the frontend route graph; a frontend sweep cannot exercise it."
    }]
  })
});
assert.deepEqual(backend.replays, []);
assert.equal(backend.status, "completed");
assert.equal(backend.conclusion, "neutral");
const backendCheck = lastCheckRun(backend.checkRunId);
assert.equal(backendCheck.output?.title, "Not covered");
assert.match(String(backendCheck.output?.summary), /cannot report a pass/);
assert.match(String(backendCheck.output?.text), /api\/src\/utils\/requestGuards\.ts/);

// 4. A clean replay on a fully covered diff passes.
const cleanRunId = await trigger(1004, "d".repeat(40));
const clean = await startReplays(cleanRunId, {
  previewUrl: "https://pr-1004.next.syncly-dev.net",
  impact: impact({ coverage: "covered", paths: ["/accounts/:uuid"] })
});
assert.deepEqual(clean.replays.map((replay) => replay.findingId), ["f_account_fixed"]);
await finishReplay(replayFor(clean, "f_account_fixed").reproRunId!, "not_reproduced");
const passed = await readPrRun(cleanRunId);
assert.equal(passed.conclusion, "success");
assert.equal(replayFor(passed, "f_account_fixed").outcome, "not_reproduced");
assert.equal(lastCheckRun(passed.checkRunId).output?.title, "No regressions");
assert.match(String(passed.summary), /none of them reproduced/);

// 4a. A replayed repro run must stay deletable. The replay row records the gate's verdict and
// outlives the evidence behind it; a schema in which the row can neither release the run nor be
// removed with it makes every repro run a gate ever replayed permanently undeletable.
const cleanupReplay = replayFor(passed, "f_account_fixed");
assert.equal(cleanupReplay.outcome, "not_reproduced");
database.prepare("DELETE FROM repro_runs WHERE id = ?").run(cleanupReplay.reproRunId);
const afterCleanup = await readPrRun(cleanRunId);
assert.equal(replayFor(afterCleanup, "f_account_fixed").reproRunId, null);
assert.equal(
  replayFor(afterCleanup, "f_account_fixed").outcome,
  "not_reproduced",
  "the verdict the gate concluded on survives its evidence being cleaned up"
);
assert.equal((await readPrRun(cleanRunId)).conclusion, "success", "and the run keeps its conclusion");

// 4b. A known open finding that still reproduces is not a regression and does not block, but
// the summary has to say it happened. Reporting it as though everything came back clean is the
// gate telling a reviewer something it did not observe.
const knownOpenRunId = await trigger(1010, "7".repeat(40));
const knownOpen = await startReplays(knownOpenRunId, {
  previewUrl: "https://pr-1010.next.syncly-dev.net",
  impact: impact({ coverage: "covered", paths: ["/settings"] })
});
await finishReplay(replayFor(knownOpen, "f_settings_open").reproRunId!, "reproduced");
const knownOpenDone = await readPrRun(knownOpenRunId);
assert.equal(replayFor(knownOpenDone, "f_settings_open").outcome, "reproduced");
assert.equal(knownOpenDone.conclusion, "success", "a bug that was already open does not fail this pull request");
assert.match(
  String(knownOpenDone.summary),
  /1 still reproduced and was already open/,
  "the summary accounts for the finding that reproduced instead of implying every replay came back clean"
);
assert.doesNotMatch(String(knownOpenDone.summary), /none of them reproduced/);

// 4c. A route whose component the analysis could not resolve is invisible to selection while
// coverage still reads `covered`. The gate has to consume that admission: a clean replay of the
// findings it could see is not evidence about the findings it could not.
const blindRunId = await trigger(1012, "5".repeat(40));
const blindWarning = "unresolved-component: src/router/index.ts names a component no file exports";
const blind = await startReplays(blindRunId, {
  previewUrl: "https://pr-1012.next.syncly-dev.net",
  impact: { ...impact({ coverage: "covered", paths: ["/accounts/:uuid"] }), warnings: [blindWarning] }
});
await finishReplay(replayFor(blind, "f_account_fixed").reproRunId!, "not_reproduced");
const blindDone = await readPrRun(blindRunId);
assert.equal(replayFor(blindDone, "f_account_fixed").outcome, "not_reproduced");
assert.equal(blindDone.conclusion, "neutral", "a warned analysis cannot reach success");
const blindCheck = lastCheckRun(blindDone.checkRunId);
assert.equal(blindCheck.output?.title, "Incomplete evidence");
assert.match(String(blindCheck.output?.text), /unresolved-component/, "the warning is shown, not just counted");

// 5. Without a preview deployment nothing is replayed and nothing passes.
const noPreviewRunId = await trigger(1006, "f".repeat(40));
const noPreview = await startReplays(noPreviewRunId, {
  previewUrl: null,
  impact: impact({ coverage: "covered", paths: ["/accounts/:uuid"] })
});
assert.equal(replayFor(noPreview, "f_account_fixed").selection, "blocked");
assert.equal(noPreview.conclusion, "neutral");
assert.equal(lastCheckRun(noPreview.checkRunId).output?.title, "No preview");

// A malformed impact payload is rejected with a descriptive error rather than a silent pass.
const malformedRunId = await trigger(1007, "1".repeat(40));
const malformed = await fetch(`${origin}/api/pr-runs/${malformedRunId}/replays`, {
  method: "POST",
  headers: { "Content-Type": "application/json", Authorization: `Bearer ${ciToken}` },
  body: JSON.stringify({ previewUrl: "https://pr-1007.next.syncly-dev.net", impact: { coverage: "maybe" } })
});
assert.equal(malformed.status, 400);
const malformedBody = await malformed.json() as { error: string; details?: string[] };
assert.match(malformedBody.error, /route impact analysis/);
assert.ok(malformedBody.details?.some((detail) => detail.startsWith("impact.coverage")));
assert.equal((await readPrRun(malformedRunId)).status, "running", "a rejected payload leaves the gate open");

// Every field the gate reads is required. A defaulted field is a field a caller can leave out,
// and each omission here is a silent behaviour change rather than an error: no routePaths means
// route matching runs against the impacted subset alone, which is the catch-all over-selection
// the whole-table match exists to prevent, and no warnings means the gate cannot tell whether
// the analysis admitted to blind spots.
const wholeImpact = impact({ coverage: "covered", paths: ["/revenue/forecast"] });
for (const field of ["routePaths", "impactedRoutes", "uncoveredChanges", "changedFiles", "warnings"]) {
  const partial = { ...wholeImpact, [field]: undefined };
  assert.throws(
    () => parsePrGateImpact(partial),
    (error: unknown) => (error as { details?: string[] }).details?.some((detail) => detail.startsWith(`impact.${field}`)) === true,
    `impact without ${field} is rejected`
  );
}
assert.throws(() => parsePrGateImpact({ coverage: "covered" }), /route impact analysis/);
assert.throws(
  () => parsePrGateImpact({ ...wholeImpact, routePaths: [] }),
  /route impact analysis/,
  "an empty route table means no URL can be resolved, which is a broken analysis rather than a pass"
);
// Impact analysis still owns fields the gate does not read.
assert.equal(parsePrGateImpact({ ...wholeImpact, routeCount: 12, scannedFileCount: 340 }).coverage, "covered");

// The preview deployment is a URL a pull request author controls, and the gate hands it to a
// browser carrying the deployment's authenticated session. It is constrained on the way in.
const previewRunId = await trigger(1014, "3".repeat(40));
for (const rejected of [
  "http://pr-1014.next.syncly-dev.net",
  "ftp://pr-1014.next.syncly-dev.net",
  "https://user:pass@pr-1014.next.syncly-dev.net",
  "https://pr-1014.next.syncly-dev.net:8443",
  "https://pr-1014.next.syncly-dev.net?token=leak",
  "https://pr-1014.next.syncly-dev.net#leak",
  "https://localhost",
  "https://127.0.0.1",
  "https://169.254.169.254",
  "https://pr-1014",
  "https://-bad.next.syncly-dev.net",
  "https://pr-1014.next.syncly-dev.net."
]) {
  const response = await fetch(`${origin}/api/pr-runs/${previewRunId}/replays`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${ciToken}` },
    body: JSON.stringify({ previewUrl: rejected, impact: forecastImpact })
  });
  assert.equal(response.status, 400, rejected);
  assert.match((await response.json() as { error: string }).error, /previewUrl/, rejected);
}
assert.equal((await readPrRun(previewRunId)).status, "running", "a rejected preview leaves the gate open");
const previewAccepted = await startReplays(previewRunId, {
  previewUrl: "https://pr-1014.next.syncly-dev.net/app",
  impact: forecastImpact
});
assert.equal(previewAccepted.previewUrl, "https://pr-1014.next.syncly-dev.net/app", "a path is part of a deployment");
for (const replay of previewAccepted.replays) await finishReplay(replay.reproRunId!, "not_reproduced");

// With no application URL configured the gate cannot tell which findings belong to the
// deployment it is gating, so it says so rather than replaying whatever it has.
database.prepare("UPDATE settings SET app_base_url = '' WHERE id = 1").run();
const unknownHostRunId = await trigger(1013, "4".repeat(40));
const unknownHost = await startReplays(unknownHostRunId, {
  previewUrl: "https://pr-1013.next.syncly-dev.net",
  impact: impact({ coverage: "covered", paths: ["/settings"] })
});
await finishReplay(replayFor(unknownHost, "f_settings_open").reproRunId!, "not_reproduced");
const unknownHostDone = await readPrRun(unknownHostRunId);
assert.equal(unknownHostDone.conclusion, "neutral", "an unknown application host cannot reach a pass");
assert.match(String(lastCheckRun(unknownHostDone.checkRunId).output?.text), /application URL/);
database.prepare("UPDATE settings SET app_base_url = 'https://app.example.com' WHERE id = 1").run();

// ---------------------------------------------------------------------------
// 7. Every run reaches a terminal conclusion. A required check left in progress
// blocks a merge indefinitely and nobody can tell it from one still working.
// ---------------------------------------------------------------------------

// A replay whose result landed but whose settle was lost -- a callback that failed midway, a
// worker restarted between the two -- is concluded on the evidence already recorded.
const lostRunId = await trigger(1016, "0".repeat(40));
const lost = await startReplays(lostRunId, {
  previewUrl: "https://pr-1016.next.syncly-dev.net",
  impact: impact({ coverage: "covered", paths: ["/accounts/:uuid"] })
});
database.prepare(
  "UPDATE repro_runs SET outcome = 'not_reproduced', finished_at = ?, runner_status = 'finished' WHERE id = ?"
).run(new Date().toISOString(), replayFor(lost, "f_account_fixed").reproRunId);
assert.equal((await readPrRun(lostRunId)).status, "running");
await sweepWorkerPrGateRuns(bindings);
const recovered = await readPrRun(lostRunId);
assert.equal(recovered.status, "completed", "a lost settle is picked up by the sweep");
assert.equal(recovered.conclusion, "success");

// A replay that never reports at all is concluded once the run outlives its timeout.
const stuckRunId = await trigger(1015, "2".repeat(40));
const stuck = await startReplays(stuckRunId, {
  previewUrl: "https://pr-1015.next.syncly-dev.net",
  impact: impact({ coverage: "covered", paths: ["/settings"] })
});
assert.equal(stuck.status, "running");
await sweepWorkerPrGateRuns(bindings);
assert.equal(
  (await readPrRun(stuckRunId)).status,
  "running",
  "a run still inside its timeout is left to finish"
);
await sweepWorkerPrGateRuns(bindings, { now: new Date(Date.now() + PR_GATE_RUN_TIMEOUT_MS + 60_000) });
const swept = await readPrRun(stuckRunId);
assert.equal(swept.status, "completed");
assert.equal(swept.conclusion, "timed_out");
assert.equal(replayFor(swept, "f_settings_open").outcome, "blocked");
assert.match(String(replayFor(swept, "f_settings_open").reason), /timed out/i);
assert.equal(lastCheckRun(swept.checkRunId).status, "completed");
assert.equal(lastCheckRun(swept.checkRunId).conclusion, "timed_out");

// ---------------------------------------------------------------------------
// 8. A replay authenticates against the preview it is about to drive.
//
// The bundle is fetched the way the container fetches it, because that is the only place the
// mistake was visible: every other view of the run -- the replay row, the check run, the comment
// -- looked exactly the same whether the browser verified against the preview or against the
// shared tenant host it would never visit again. Fourteen replays on SynclyUS/snc-spa#3137 came
// back `Inconclusive` for that reason and nothing in the gate said why.
// ---------------------------------------------------------------------------

async function reproBundle(reproRunId: string) {
  const job = database.prepare("SELECT id FROM runner_jobs WHERE repro_run_id = ?").get(reproRunId) as { id: string };
  const message = queued.filter((entry) => entry.jobId === job.id).at(-1);
  assert.ok(message, `the replay for ${reproRunId} was queued`);
  const response = await fetch(`${origin}/api/internal/repro-runs/${job.id}/bundle`, {
    headers: { Authorization: `Bearer ${message.token}`, "X-Bugspray-Tenant": tenantId }
  });
  const text = await response.text();
  assert.equal(response.status, 200, text);
  return JSON.parse(text) as { verifyUrl: string; loginUrl: string; authStateOrigin: string; appBaseUrl: string };
}

const previewAuthRunId = await trigger(1017, "5".repeat(40));
const previewAuth = await startReplays(previewAuthRunId, {
  previewUrl: "https://pr-1017.next.syncly-dev.net",
  impact: impact({ coverage: "covered", paths: ["/workflows/:uuid"] })
});
const previewAuthReplay = replayFor(previewAuth, "f_workflow_fixed");
assert.equal(previewAuthReplay.selection, "replayed");
const previewAuthBundle = await reproBundle(previewAuthReplay.reproRunId!);
assert.equal(previewAuthBundle.appBaseUrl, "https://pr-1017.next.syncly-dev.net");
assert.equal(
  previewAuthBundle.verifyUrl,
  "https://pr-1017.next.syncly-dev.net/workflows/8f2c",
  "the browser proves its session on the preview host, carrying the finding's own path onto it"
);
assert.equal(
  new URL(previewAuthBundle.verifyUrl).origin,
  new URL(previewAuthBundle.appBaseUrl).origin,
  "a replay never verifies against one host and then runs against another"
);
assert.equal(previewAuthBundle.loginUrl, "https://auth.example.com/login", "the identity provider is unchanged");
assert.equal(
  previewAuthBundle.authStateOrigin,
  "https://app.example.com",
  "the runner copies session state from the trusted application rather than the identity provider"
);

// Verifying on the preview copies the canonical session there, so what it writes back also holds
// that preview's cookies. The shared profile is the session every other finding replays with, and
// it keeps only what belongs to its own origin -- otherwise enabling preview replays would seed
// unreviewed pull-request code's cookies into every later run.
const previewAuthJob = database.prepare("SELECT id FROM runner_jobs WHERE repro_run_id = ?")
  .get(previewAuthReplay.reproRunId!) as { id: string };
const previewAuthToken = queued.find((entry) => entry.jobId === previewAuthJob.id)!.token;
const writeBack = await fetch(`${origin}/api/internal/repro-runs/${previewAuthJob.id}/auth-state`, {
  method: "PUT",
  headers: {
    "Content-Type": "application/json",
    Authorization: `Bearer ${previewAuthToken}`,
    "X-Bugspray-Tenant": tenantId
  },
  body: JSON.stringify({
    cookies: [
      { name: "app", value: "tenant", domain: "app.example.com", path: "/" },
      { name: "preview", value: "unreviewed", domain: "pr-1017.next.syncly-dev.net", path: "/" },
      { name: "tossed", value: "unreviewed", domain: ".next.syncly-dev.net", path: "/" }
    ],
    origins: [
      { origin: "https://app.example.com", localStorage: [{ name: "seen", value: "1" }] },
      { origin: "https://pr-1017.next.syncly-dev.net", localStorage: [{ name: "seen", value: "2" }] }
    ]
  })
});
assert.equal(writeBack.status, 200, await writeBack.text());
const persistedKey = String(database.prepare("SELECT storage_state_object_key FROM auth_profiles WHERE id = 'profile_app'")
  .get()?.storage_state_object_key);
const persisted = await decryptJson<{
  cookies: Array<{ name: string }>;
  origins: Array<{ origin: string }>;
}>(bindings.BUGSPRAY_DATA_KEY, new TextDecoder().decode(objects.get(persistedKey)!));
assert.deepEqual(persisted.cookies.map((cookie) => cookie.name), ["app"]);
assert.deepEqual(persisted.origins.map((entry) => entry.origin), ["https://app.example.com"]);

await finishReplay(previewAuthReplay.reproRunId!, "not_reproduced");
assert.equal((await readPrRun(previewAuthRunId)).conclusion, "success");

// A preview the profile does not permit is refused outright. The replay browser carries the
// deployment's real session, so the run says which origin it would not visit and concludes on it
// -- never a silent inconclusive, and never a pass.
const refusedRunId = await trigger(1018, "6".repeat(40));
const refused = await startReplays(refusedRunId, {
  previewUrl: "https://preview-1018.example.com",
  impact: impact({ coverage: "covered", paths: ["/workflows/:uuid"] })
});
const refusedReplay = replayFor(refused, "f_workflow_fixed");
assert.equal(refusedReplay.selection, "blocked");
assert.equal(
  refusedReplay.reproRunId,
  null,
  "nothing is created, so no browser is ever handed the session for the refused origin"
);
assert.match(
  String(refusedReplay.reason),
  /https:\/\/preview-1018\.example\.com does not match this authentication profile's preview origins/
);
const refusedDone = await readPrRun(refusedRunId);
assert.equal(refusedDone.status, "completed", "a refused preview still reaches a terminal conclusion");
assert.equal(refusedDone.conclusion, "neutral");
assert.notEqual(refusedDone.conclusion, "success");
assert.equal(replayFor(refusedDone, "f_workflow_fixed").outcome, "blocked");
assert.match(
  String(lastCheckRun(refusedDone.checkRunId).output?.summary),
  /produced no replay verdict/
);

// A profile that permits no preview origin at all permits none for replays either.
database.prepare("UPDATE auth_profiles SET preview_origin_patterns = '[]' WHERE id = 'profile_app'").run();
const unconfiguredRunId = await trigger(1019, "7".repeat(40));
const unconfigured = await startReplays(unconfiguredRunId, {
  previewUrl: "https://pr-1019.next.syncly-dev.net",
  impact: impact({ coverage: "covered", paths: ["/workflows/:uuid"] })
});
assert.equal(replayFor(unconfigured, "f_workflow_fixed").selection, "blocked");
assert.match(
  String(replayFor(unconfigured, "f_workflow_fixed").reason),
  /does not permit a preview origin override/
);
assert.equal((await readPrRun(unconfiguredRunId)).conclusion, "neutral");
database.prepare(
  "UPDATE auth_profiles SET preview_origin_patterns = ? WHERE id = 'profile_app'"
).run(JSON.stringify(["https://pr-*.next.syncly-dev.net"]));

// A repro run with no verification target is untouched: it verifies where it always did.
const adminLogin = await fetch(`${origin}/api/session`, {
  method: "POST",
  headers: { Origin: bindings.QA_SUITE_PUBLIC_URL, "Content-Type": "application/json" },
  body: JSON.stringify({ password: bindings.BUGSPRAY_ADMIN_PASSWORD })
});
assert.equal(adminLogin.status, 200, await adminLogin.text());
const plainRepro = await fetch(`${origin}/api/findings/f_workflow_fixed/repro`, {
  method: "POST",
  headers: {
    Origin: bindings.QA_SUITE_PUBLIC_URL,
    Cookie: String(adminLogin.headers.getSetCookie()[0]).split(";")[0]
  }
});
const plainReproBody = await plainRepro.text();
assert.equal(plainRepro.status, 202, plainReproBody);
const plainReproRunId = String((JSON.parse(plainReproBody) as { reproRunId: string }).reproRunId);
assert.equal(
  database.prepare("SELECT verification_target_url FROM repro_runs WHERE id = ?")
    .get(plainReproRunId)?.verification_target_url,
  null
);
const plainBundle = await reproBundle(plainReproRunId);
assert.equal(plainBundle.verifyUrl, "https://app.example.com/workflows/8f2c");
assert.equal(plainBundle.appBaseUrl, "https://app.example.com");

// ---------------------------------------------------------------------------
// The replay cap. Selection used to be unbounded, so a diff that marks every route would start a
// Playwright job for every finding in the tenant -- one real run selected 14 and took 28 minutes.
// The budget goes to findings that were `fixed`, because only those can regress, and what the cap
// leaves out is written down rather than dropped.
// ---------------------------------------------------------------------------

function skippedReplays(detail: PrRunDetail) {
  return detail.replays.filter((replay) => replay.outcome === "skipped");
}

function replayedReplays(detail: PrRunDetail) {
  return detail.replays.filter((replay) => replay.selection === "replayed");
}

// 9. The cap falls only on findings that could not have regressed, so a pass is still reachable.
// Ten findings on the route, three of them fixed: every fixed one is replayed, and the two open
// findings past the cap are named in the summary rather than quietly dropped from it.
const capOpenRunId = await trigger(1020, "1a".repeat(20));
const capOpen = await startReplays(capOpenRunId, {
  previewUrl: "https://pr-1020.next.syncly-dev.net",
  impact: impact({ coverage: "covered", paths: ["/cap-open"] })
});
assert.equal(capOpen.replays.length, 10, "every candidate is recorded, replayed or not");
assert.equal(replayedReplays(capOpen).length, PR_GATE_MAX_REPLAYS, "the cap bounds what actually runs");
assert.equal(skippedReplays(capOpen).length, 10 - PR_GATE_MAX_REPLAYS);
for (const replay of skippedReplays(capOpen)) {
  assert.notEqual(replay.selectedStatus, "fixed", `${replay.findingId} could not have regressed`);
  assert.match(String(replay.reason), /cap/, replay.findingId);
}
for (let index = 1; index <= 3; index += 1) {
  assert.equal(
    replayFor(capOpen, `f_cap_open_${index}`).selection,
    "replayed",
    "a fixed finding is never the one the cap drops"
  );
}
for (const replay of replayedReplays(capOpen)) await finishReplay(replay.reproRunId!, "not_reproduced");
const capOpenSettled = await readPrRun(capOpenRunId);
assert.equal(capOpenSettled.status, "completed");
assert.equal(
  capOpenSettled.conclusion,
  "success",
  "skipping findings that could only have reproduced does not cost the verdict"
);
assert.match(String(capOpenSettled.summary), /8 known findings on the impacted routes were replayed/);
assert.match(
  String(capOpenSettled.summary),
  /2 already-open findings on those routes were past the 8-replay cap/,
  "a pass still says what it left alone"
);
const capOpenCheck = lastCheckRun(capOpenSettled.checkRunId);
assert.equal(capOpenCheck.conclusion, "success");
assert.match(String(capOpenCheck.output?.text), /past this run's 8-replay cap/);

// 9b. The cap cuts into the fixed findings themselves. The gate did not verify what it was asked
// to verify, so the run is terminal neutral and says how many it skipped -- never success, because
// a false pass on a finding that could have regressed is worse than reporting no verdict at all.
const capFixedRunId = await trigger(1021, "2b".repeat(20));
const capFixed = await startReplays(capFixedRunId, {
  previewUrl: "https://pr-1021.next.syncly-dev.net",
  impact: impact({ coverage: "covered", paths: ["/cap-fixed"] })
});
assert.equal(replayedReplays(capFixed).length, PR_GATE_MAX_REPLAYS);
assert.equal(skippedReplays(capFixed).length, 2);
for (const replay of skippedReplays(capFixed)) assert.equal(replay.selectedStatus, "fixed");
for (const replay of replayedReplays(capFixed)) await finishReplay(replay.reproRunId!, "not_reproduced");
const capFixedSettled = await readPrRun(capFixedRunId);
assert.equal(capFixedSettled.status, "completed", "the run is terminal, not left in progress");
assert.equal(
  capFixedSettled.conclusion,
  "neutral",
  "a run that skipped a finding which could have regressed never passes"
);
assert.notEqual(capFixedSettled.conclusion, "success");
const capFixedCheck = lastCheckRun(capFixedSettled.checkRunId);
assert.equal(capFixedCheck.status, "completed");
assert.equal(capFixedCheck.conclusion, "neutral");
assert.equal(capFixedCheck.output?.title, "Replay cap reached");
assert.match(
  String(capFixedCheck.output?.summary),
  /2 previously fixed findings/,
  "the count it skipped is reported, not merely that something was skipped"
);
assert.match(String(capFixedCheck.output?.summary), /cannot report a pass/);
// The advisory comment carries the same one sentence, and stays four lines.
const capFixedComment = buildPrGateComment({
  prRun: capFixedSettled,
  discovered: [],
  publicUrl: bindings.QA_SUITE_PUBLIC_URL
});
assert.ok(capFixedComment.split("\n").length <= 10, capFixedComment);
assert.match(capFixedComment, /could not verify this pull request: 2 previously fixed findings/);

// 9c. Priority, with all three replayable statuses on one route and room for only some of them.
// Every fixed finding is replayed; the cap falls entirely on the ones that could not regress.
const capPriorityRunId = await trigger(1022, "3c".repeat(20));
const capPriority = await startReplays(capPriorityRunId, {
  previewUrl: "https://pr-1022.next.syncly-dev.net",
  impact: impact({ coverage: "covered", paths: ["/cap-priority"] })
});
assert.equal(capPriority.replays.length, 12);
assert.equal(replayedReplays(capPriority).length, PR_GATE_MAX_REPLAYS);
for (let index = 1; index <= 4; index += 1) {
  assert.equal(
    replayFor(capPriority, `f_prio_fixed_${index}`).selection,
    "replayed",
    "a fixed finding outranks every open and in_progress finding on the route"
  );
}
assert.deepEqual(
  skippedReplays(capPriority).map((replay) => replay.selectedStatus).sort(),
  ["in_progress", "in_progress", "in_progress", "in_progress"],
  "the budget is spent on fixed first, then in finding-id order, so the same commit always " +
  "selects the same findings"
);

// ---------------------------------------------------------------------------
// Superseding a run takes its queued work with it. Concluding the old run used to leave its
// replays queued, so three label cycles produced three overlapping runs and 42 queued jobs, all
// competing for the pool with the only run anybody was reading.
// ---------------------------------------------------------------------------

// 10. A second trigger on a new head cancels the first run's queued replays, leaves the replay
// already in flight to report, and leaves neither run half-concluded.
const supersededRunId = await trigger(1030, "4d".repeat(20));
const superseded = await startReplays(supersededRunId, {
  previewUrl: "https://pr-1030.next.syncly-dev.net",
  impact: impact({ coverage: "covered", paths: ["/exports"] })
});
const supersededReplays = replayedReplays(superseded);
assert.equal(supersededReplays.length, 2);
const startedReplay = supersededReplays[0]!;
const claimedReplay = supersededReplays[1]!;
// This one's container has already been handed the job, so it is seconds from reporting.
database.prepare("UPDATE runner_jobs SET status = 'running' WHERE repro_run_id = ?").run(startedReplay.reproRunId!);
// This one crossed the queue boundary while supersession was being handled but has not started a
// container. It still belongs to the obsolete run and must not escape the queued-work cleanup.
database.prepare("UPDATE runner_jobs SET status = 'starting' WHERE repro_run_id = ?").run(claimedReplay.reproRunId!);
const claimedJobId = String(
  (database.prepare("SELECT id FROM runner_jobs WHERE repro_run_id = ?").get(claimedReplay.reproRunId!) as { id: string }).id
);

const newHeadRunId = await trigger(1030, "5e".repeat(20));
assert.notEqual(newHeadRunId, supersededRunId, "a new head opens its own run");

const supersededAfter = await readPrRun(supersededRunId);
assert.equal(supersededAfter.status, "cancelled");
assert.equal(
  supersededAfter.conclusion,
  "cancelled",
  "the superseded run is concluded, never left half-way between running and cancelled"
);
const supersededCheck = lastCheckRun(supersededAfter.checkRunId);
assert.equal(supersededCheck.status, "completed");
assert.equal(supersededCheck.conclusion, "cancelled");
assert.equal(supersededCheck.output?.title, "Superseded");

function reproRow(reproRunId: string) {
  return database.prepare("SELECT outcome, finished_at FROM repro_runs WHERE id = ?")
    .get(reproRunId) as { outcome: string | null; finished_at: string | null };
}

// The replay that had not started is cancelled through the same path a person clicking Stop uses.
assert.equal(reproRow(claimedReplay.reproRunId!).outcome, "cancelled");
assert.ok(reproRow(claimedReplay.reproRunId!).finished_at, "the cancelled replay is finished");
assert.equal(
  String((database.prepare("SELECT status FROM runner_jobs WHERE id = ?").get(claimedJobId) as { status: string }).status),
  "finished"
);
assert.ok(stoppedRunnerJobs.includes(claimedJobId), "the claimed container is stopped if it started during cancellation");
// Which is what the queue consumer reads when the message finally arrives: the job is no longer
// waiting, so admission drops it instead of starting a container for a run nobody is reading.
assert.equal(
  await claimRunnerSlot(bindings.DB, claimedJobId, false),
  "unavailable",
  "a cancelled replay's queue message starts nothing"
);

// The replay already in flight is left alone to finish and report cleanly.
assert.equal(reproRow(startedReplay.reproRunId!).outcome, null, "a started replay is not stopped mid-flight");
assert.equal(reproRow(startedReplay.reproRunId!).finished_at, null);

// And the run that superseded it is open and untouched.
const newHead = await readPrRun(newHeadRunId);
assert.equal(newHead.status, "running");
assert.equal(newHead.conclusion, null);
assert.equal(newHead.headSha, "5e".repeat(20));

const missing = await fetch(`${origin}/api/pr-runs/pr_run_missing`, { headers: { Authorization: `Bearer ${ciToken}` } });
assert.equal(missing.status, 404);

// ---------------------------------------------------------------------------
// An analysis container that dies without reporting
// ---------------------------------------------------------------------------

const analysisJobs = (prRunId: string) => database.prepare(
  "SELECT id, status, token_expires_at FROM runner_jobs WHERE kind = 'analyze_routes' AND pr_run_id = ? ORDER BY created_at, rowid"
).all(prRunId) as Array<{ id: string; status: string; token_expires_at: string }>;
// What `finishFailedJob` does to the row before it hands the run on.
const dieSilently = (jobId: string) => database.prepare(
  "UPDATE runner_jobs SET status = 'finished', finished_at = ?, error = 'expired' WHERE id = ?"
).run(new Date().toISOString(), jobId);
const analysisMinutesLeft = (prRunId: string, index: number) =>
  (Date.parse(analysisJobs(prRunId)[index]!.token_expires_at) - Date.now()) / 60_000;
const expiredAnalysis = "The disposable runner did not complete before its callback token expired.";

// The analysis token is short, because its expiry is how a silent container is noticed.
const silentRunId = await trigger(1040, "6f".repeat(20));
const [firstAnalysis] = analysisJobs(silentRunId);
assert.ok(firstAnalysis, "the label queued an analysis job");
assert.ok(ANALYSIS_RUNNER_TOKEN_TTL_SECONDS < RUNNER_TOKEN_TTL_SECONDS, "shorter than a browser job's token");
assert.ok(analysisMinutesLeft(silentRunId, 0) <= ANALYSIS_RUNNER_TOKEN_TTL_SECONDS / 60 + 0.1);
assert.equal(await claimRunnerSlot(bindings.DB, firstAnalysis.id, false), "claimed");
assert.ok(analysisMinutesLeft(silentRunId, 0) <= ANALYSIS_RUNNER_TOKEN_TTL_SECONDS / 60 + 0.1,
  "admission keeps the analysis deadline rather than a browser job's");

// A container that dies once is tried again, and the run stays open for it.
dieSilently(firstAnalysis.id);
queued.length = 0;
await recoverWorkerPrGateAnalysis(bindings, silentRunId, expiredAnalysis);
const retriedAnalysis = analysisJobs(silentRunId);
assert.equal(retriedAnalysis.length, 2, "one more analysis job");
assert.equal(retriedAnalysis[1]!.status, "queued");
assert.deepEqual(queued.map((message) => message.jobId), [retriedAnalysis[1]!.id], "and it is on the queue");
assert.equal((await readPrRun(silentRunId)).status, "running");

// A second silent death concludes the run neutral, with the reason, instead of waiting six hours.
dieSilently(retriedAnalysis[1]!.id);
queued.length = 0;
await recoverWorkerPrGateAnalysis(bindings, silentRunId, expiredAnalysis);
assert.equal(analysisJobs(silentRunId).length, 2, "no third attempt");
assert.equal(queued.length, 0);
const silentRun = await readPrRun(silentRunId);
assert.equal(silentRun.status, "completed");
assert.equal(silentRun.conclusion, "neutral");
const silentCheck = lastCheckRun(silentRun.checkRunId);
assert.equal(silentCheck.conclusion, "neutral");
assert.equal(silentCheck.output?.title, "Analysis failed");
assert.match(silentCheck.output?.summary || "", /stopped without reporting, twice/);

// A run that has already moved on is left alone: a late expiry must not reopen or retry it.
await recoverWorkerPrGateAnalysis(bindings, silentRunId, expiredAnalysis);
await recoverWorkerPrGateAnalysis(bindings, "pr_run_missing", expiredAnalysis);
assert.equal(analysisJobs(silentRunId).length, 2);
assert.equal(queued.length, 0);

// ---------------------------------------------------------------------------
// Replays wait for the head commit's preview
// ---------------------------------------------------------------------------

database.prepare("UPDATE settings SET pr_preview_url_template = 'https://pr-{number}.preview.example.com' WHERE id = 1").run();
let previewServes = false;
const previewAnnouncements = new Map<number, string>();
const gateFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.hostname.endsWith(".preview.example.com")) return new Response("<html></html>", { status: previewServes ? 200 : 403 });
  const thread = url.origin === githubApiUrl && url.pathname.match(/^\/repos\/acme\/widgets\/issues\/(\d+)\/comments$/);
  const announcement = thread && (init?.method || "GET") === "GET" ? previewAnnouncements.get(Number(thread[1])) : undefined;
  if (announcement) return Response.json([{ id: 41, html_url: "https://github.com/acme/widgets/pull/1#issuecomment-41", body: announcement }]);
  return gateFetch(input, init);
};
type PreviewWake = { kind: "pr-gate-preview"; prRunId: string; poll: boolean };
const previewWakes = (prRunId: string) => (queued as unknown as PreviewWake[])
  .filter((message) => message.kind === "pr-gate-preview" && message.prRunId === prRunId);
const waitingSince = (prRunId: string) => (database.prepare("SELECT preview_wait_started_at FROM pr_runs WHERE id = ?")
  .get(prRunId) as { preview_wait_started_at: string | null }).preview_wait_started_at;

/** Triggers a gate run and reports its analysis the way the container does. */
async function analysedRun(pullRequestNumber: number, headSha: string) {
  const prRunId = await trigger(pullRequestNumber, headSha);
  const job = analysisJobs(prRunId).at(-1)!;
  const message = queued.filter((entry) => entry.jobId === job.id).at(-1)!;
  const response = await fetch(`${origin}/api/internal/repro-runs/${job.id}/analysis`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${message.token}`, "X-Bugspray-Tenant": tenantId },
    body: JSON.stringify({ ok: true, impact: forecastImpact })
  });
  assert.equal(response.status, 202, await response.clone().text());
  return prRunId;
}

// The analysis reports before the preview of this commit exists: nothing is replayed yet, the run
// stays open, and it schedules its own check.
queued.length = 0;
const heldSha = "7a".repeat(20);
const heldRunId = await analysedRun(1050, heldSha);
const held = await readPrRun(heldRunId);
assert.equal(held.status, "running");
assert.equal(held.replays.length, 0, "no replay runs against a preview that is not this commit's");
assert.equal(held.previewUrl, "https://pr-1050.preview.example.com");
assert.ok(waitingSince(heldRunId));
assert.deepEqual(previewWakes(heldRunId).map((message) => message.poll), [true]);

// The sweep neither settles it on its empty selection nor gives up on it.
await sweepWorkerPrGateRuns(bindings);
assert.equal((await readPrRun(heldRunId)).status, "running");
assert.equal((await readPrRun(heldRunId)).replays.length, 0);

// Its poll finds no preview yet and schedules the next one; a wake does not start a second chain.
queued.length = 0;
assert.equal(await resumeWorkerPrGatePreviewWait(bindings, heldRunId, { poll: true }), "waiting");
assert.equal(await resumeWorkerPrGatePreviewWait(bindings, heldRunId, { poll: false }), "waiting");
assert.deepEqual(previewWakes(heldRunId).map((message) => message.poll), [true]);

// A preview of an older push, announced and serving, is not this commit's preview.
previewServes = true;
previewAnnouncements.set(1050, `SPA preview ready: https://pr-1050.preview.example.com\n\nBuilt from \`${"7b".repeat(20)}\`.`);
assert.equal(await resumeWorkerPrGatePreviewWait(bindings, heldRunId, { poll: false }), "waiting");
// Announced for this commit but not yet served at the edge: still waiting.
previewServes = false;
previewAnnouncements.set(1050, `SPA preview ready: https://pr-1050.preview.example.com\n\nBuilt from \`${heldSha}\`.`);
assert.equal(await resumeWorkerPrGatePreviewWait(bindings, heldRunId, { poll: false }), "waiting");

// Announced and served: the replays start, once.
previewServes = true;
assert.equal(await resumeWorkerPrGatePreviewWait(bindings, heldRunId, { poll: false }), "advanced");
assert.equal(await resumeWorkerPrGatePreviewWait(bindings, heldRunId, { poll: true }), "gone");
const released = await readPrRun(heldRunId);
assert.equal(waitingSince(heldRunId), null);
assert.ok(replayedReplays(released).length > 0, "the held replays start once the preview is live");

// A preview that never arrives does not hold the gate past its deadline: it replays anyway.
previewServes = false;
const overdueRunId = await analysedRun(1051, "7c".repeat(20));
assert.ok(waitingSince(overdueRunId));
assert.equal(
  await resumeWorkerPrGatePreviewWait(bindings, overdueRunId, { poll: true, now: Date.now() + PR_GATE_PREVIEW_WAIT_MS + 1000 }),
  "advanced"
);
assert.ok(replayedReplays(await readPrRun(overdueRunId)).length > 0);

// A finished workflow (the preview deploy is one) wakes every held run at once.
const wokenRunId = await analysedRun(1052, "7d".repeat(20));
queued.length = 0;
const workflowBody = JSON.stringify({
  action: "completed",
  installation: { id: 123 },
  repository: { id: 456, full_name: "acme/widgets" },
  workflow_run: { id: 9001, name: "PR Preview Deploy" }
});
const workflowDelivery = await fetch(`${origin}/api/integrations/github/webhook`, {
  method: "POST",
  headers: {
    "Content-Type": "application/json",
    "X-GitHub-Event": "workflow_run",
    "X-GitHub-Delivery": "delivery-preview-workflow",
    "X-Hub-Signature-256": `sha256=${createHmac("sha256", webhookSecret).update(workflowBody).digest("hex")}`
  },
  body: workflowBody
});
assert.equal(workflowDelivery.status, 202, await workflowDelivery.clone().text());
assert.deepEqual(previewWakes(wokenRunId).map((message) => message.poll), [false]);
globalThis.fetch = gateFetch;

// ---------------------------------------------------------------------------
// Replays share their auth profile, and never log in while they do
// ---------------------------------------------------------------------------

addFinding({
  id: "f_workflow_second",
  title: "Workflow footer blank",
  url: "https://app.example.com/workflows/77aa",
  status: "fixed",
  withScript: true,
  authProfileId: "profile_app"
});
database.prepare("UPDATE auth_profiles SET automatic_reauth_credentials = ?, automatic_reauth_origins = '[]' WHERE id = 'profile_app'")
  .run(await encryptJson(bindings.BUGSPRAY_DATA_KEY, { username: "replayer@example.com", password: "replay-password" }));
// Only this section's jobs hold the pool.
database.prepare("UPDATE runner_jobs SET status = 'finished' WHERE status IN ('queued', 'starting', 'running')").run();

const latestToken = (jobId: string) => queued.filter((entry) => entry.jobId === jobId).at(-1)!.token;
const runnerHeaders = (jobId: string) => ({ Authorization: `Bearer ${latestToken(jobId)}`, "X-Bugspray-Tenant": tenantId });
const jobsFor = (reproRunId: string) => database.prepare(
  "SELECT id, status FROM runner_jobs WHERE repro_run_id = ? ORDER BY created_at, rowid"
).all(reproRunId) as Array<{ id: string; status: string }>;
async function jobBundle(jobId: string) {
  const response = await fetch(`${origin}/api/internal/repro-runs/${jobId}/bundle`, { headers: runnerHeaders(jobId) });
  assert.equal(response.status, 200, await response.clone().text());
  return await response.json() as { storageState?: unknown; automaticReauth?: { username: string } };
}
async function completeJob(jobId: string, body: Record<string, unknown>) {
  const response = await fetch(`${origin}/api/internal/repro-runs/${jobId}/complete`, {
    method: "POST",
    headers: { ...runnerHeaders(jobId), "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  assert.equal(response.status, 200, await response.clone().text());
  return await response.json() as { retried?: boolean };
}

const sharedRunId = await trigger(1060, "8a".repeat(20));
const shared = await startReplays(sharedRunId, {
  previewUrl: "https://pr-1060.next.syncly-dev.net",
  impact: impact({ coverage: "covered", paths: ["/workflows/:uuid"] })
});
const firstReplay = replayFor(shared, "f_workflow_fixed");
const secondReplay = replayFor(shared, "f_workflow_second");
const [firstJob] = jobsFor(firstReplay.reproRunId!);
const [secondJob] = jobsFor(secondReplay.reproRunId!);

// Both replays drive the same stored session, at the same time.
assert.equal(await claimRunnerSlot(bindings.DB, firstJob!.id, false, Date.now(), await hashToken(latestToken(firstJob!.id))), "claimed");
assert.equal(await claimRunnerSlot(bindings.DB, secondJob!.id, false, Date.now(), await hashToken(latestToken(secondJob!.id))), "claimed",
  "a second replay on the profile starts beside the first");
// They get the cookies but not the credentials, so neither can sign the other out.
const sharedBundle = await jobBundle(firstJob!.id);
assert.ok(sharedBundle.storageState, "a shared replay reuses the stored session");
assert.equal(sharedBundle.automaticReauth, undefined, "and cannot log in");

// The stored session was rejected. The replay never ran, so it is retried on its own, allowed to
// log in, rather than reported as a failure to run.
const rejected = await completeJob(firstJob!.id, {
  outcome: "failed_to_run",
  summary: "Authentication state is invalid.",
  error: "Authentication validation redirected to the login page.",
  exitCode: null,
  artifactIds: []
});
assert.equal(rejected.retried, true);
const firstJobs = jobsFor(firstReplay.reproRunId!);
assert.deepEqual(firstJobs.map((job) => job.status), ["finished", "queued"]);
const retryJob = firstJobs[1]!;
assert.equal(reproRow(firstReplay.reproRunId!).finished_at, null, "the replay is still pending");
assert.equal((await readPrRun(sharedRunId)).status, "running");
// It waits for the shared replay still on the profile, then gets it, with the credentials.
assert.equal(await claimRunnerSlot(bindings.DB, retryJob.id, false, Date.now(), await hashToken(latestToken(retryJob.id))), "no_capacity");
await completeJob(secondJob!.id, { outcome: "not_reproduced", summary: "Footer present.", exitCode: 0, artifactIds: [] });
assert.equal(await claimRunnerSlot(bindings.DB, retryJob.id, false, Date.now(), await hashToken(latestToken(retryJob.id))), "claimed");
assert.equal((await jobBundle(retryJob.id)).automaticReauth?.username, "replayer@example.com");
// A retry that is rejected too is a real failure: it is not retried again.
const rejectedAgain = await completeJob(retryJob.id, {
  outcome: "failed_to_run",
  summary: "Authentication state is invalid.",
  error: "Authentication validation redirected to the login page.",
  exitCode: null,
  artifactIds: []
});
assert.equal(rejectedAgain.retried, undefined);
assert.equal(jobsFor(firstReplay.reproRunId!).length, 2);
assert.equal(reproRow(firstReplay.reproRunId!).outcome, "failed_to_run");

// ---------------------------------------------------------------------------
// The last replays report together, and the run still concludes
// ---------------------------------------------------------------------------

database.prepare("UPDATE runner_jobs SET status = 'finished' WHERE status IN ('queued', 'starting', 'running')").run();
const forecastPair = async (pullRequestNumber: number, headSha: string) => {
  const prRunId = await trigger(pullRequestNumber, headSha);
  const detail = await startReplays(prRunId, { previewUrl: `https://pr-${pullRequestNumber}.next.syncly-dev.net`, impact: forecastImpact });
  const reproRunIds = replayedReplays(detail).map((replay) => replay.reproRunId!);
  // Reports come from containers that are running, not from jobs still waiting for a slot.
  for (const reproRunId of reproRunIds) {
    database.prepare("UPDATE runner_jobs SET status = 'running' WHERE repro_run_id = ?").run(reproRunId);
  }
  return { prRunId, reproRunIds };
};

// Two replays report at the same moment. Whichever reads last sees both results and concludes.
const together = await forecastPair(1070, "9a".repeat(20));
assert.ok(together.reproRunIds.length >= 2, "the run replays at least two findings");
await Promise.all(together.reproRunIds.map((reproRunId) => finishReplay(reproRunId, "not_reproduced")));
assert.equal((await readPrRun(together.prRunId)).status, "completed", "concurrent final reports conclude the run");

// The final report's settle fails on GitHub. The run is not left for the cron: the callback queued
// a check that settles it again.
const failing = await forecastPair(1071, "9b".repeat(20));
const [earlier, ...rest] = failing.reproRunIds;
await finishReplay(earlier!, "not_reproduced");
let failCheckRunUpdates = true;
const settleFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (failCheckRunUpdates && url.origin === githubApiUrl && (init?.method || "GET") === "PATCH" &&
    /\/check-runs\/\d+$/.test(url.pathname)) {
    return Response.json({ message: "Server Error" }, { status: 502 });
  }
  return settleFetch(input, init);
};
const queuedBeforeFailure = queued.length;
for (const reproRunId of rest) await finishReplay(reproRunId, "not_reproduced");
assert.equal((await readPrRun(failing.prRunId)).status, "running", "GitHub refused the conclusion");
const settleChecks = (queued.slice(queuedBeforeFailure) as unknown as Array<{ kind?: string; prRunId?: string }>)
  .filter((message) => message.kind === "pr-gate-settle" && message.prRunId === failing.prRunId);
assert.ok(settleChecks.length >= 1, "the callback queued a settle check");
// A queued check that also fails throws, so the queue retries it.
await assert.rejects(settleWorkerPrGateRunById(bindings, failing.prRunId));
failCheckRunUpdates = false;
await settleWorkerPrGateRunById(bindings, failing.prRunId);
assert.equal((await readPrRun(failing.prRunId)).status, "completed", "the retried check concludes the run");
// Once concluded, a late check changes nothing.
await settleWorkerPrGateRunById(bindings, failing.prRunId);
globalThis.fetch = settleFetch;

server.close();
globalThis.fetch = originalFetch;
database.close();
console.log("PR gate replay self-check passed");
