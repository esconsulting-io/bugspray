// The gate's CI caller, end to end.
//
// This runs the real `scripts/pr-gate-impact.ts` as a subprocess against a real bugspray app
// serving a real database, over HTTP, with the gate run opened by the real webhook handler. The
// impact payload is whatever the analysis makes of a real checkout on disk -- nothing here hands
// the server a payload written by hand, which is exactly how earlier versions of this feature
// passed their own checks while shipping a gate that concluded nothing.
//
// The subprocess is launched from a copy of the repository holding only the directories the
// consuming workflow sparse-checks-out, with no `node_modules` anywhere above it. A dependency
// added to the analysis modules, or an import reaching outside that set, fails here rather than in
// another repository's CI.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHmac, generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { PrRunDetail, PrRunImpact } from "../apps/shared/types.js";
import { hashToken, type BugsprayBindings, type SqlValue } from "../apps/server/src/cloudflare-storage.js";
import { createWorkerApp } from "../apps/server/src/worker-app.js";

const rootDir = path.resolve(import.meta.dirname, "..");

/**
 * Exactly the sparse-checkout cone `.github/workflows/pr-preview-deploy.yml` in snc-spa declares.
 * Keep the two in step: widening it there without widening it here means the next dependency the
 * caller grows is discovered by a red gate on somebody's pull request.
 */
const SPARSE_CHECKOUT = ["apps", "scripts", "package.json"];

// ---------------------------------------------------------------------------
// A real bugspray deployment
// ---------------------------------------------------------------------------

const database = new DatabaseSync(":memory:");
database.exec("PRAGMA foreign_keys = ON");
const migrationsDir = path.join(rootDir, "migrations");
for (const file of (await readdir(migrationsDir)).filter((name) => name.endsWith(".sql")).sort()) {
  database.exec(await readFile(path.join(migrationsDir, file), "utf8"));
}

function boundStatement(sql: string, values: SqlValue[]) {
  const prepared = database.prepare(sql);
  return {
    first: async () => (prepared.get(...values) as Record<string, unknown> | undefined) || null,
    all: async () => ({ results: prepared.all(...values) as Record<string, unknown>[], success: true }),
    run: async () => ({ success: true, meta: { changes: Number(prepared.run(...values).changes) }, results: [] })
  };
}

const objects = new Map<string, Uint8Array>();
const bindings = {
  ARTIFACTS: {
    async put(key: string, value: ArrayBuffer | Uint8Array | string) {
      objects.set(key, typeof value === "string" ? new TextEncoder().encode(value) : new Uint8Array(value as ArrayBuffer));
    },
    async get(key: string) {
      const value = objects.get(key);
      return value
        ? {
          text: async () => new TextDecoder().decode(value),
          arrayBuffer: async () => value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength)
        }
        : null;
    },
    async delete(keys: string | string[]) {
      for (const key of Array.isArray(keys) ? keys : [keys]) objects.delete(key);
    }
  },
  DB: {
    prepare(sql: string) {
      return { bind: (...values: SqlValue[]) => boundStatement(sql, values) };
    },
    async batch(statements: Array<{ run: () => Promise<unknown> }>) {
      const results = [];
      for (const statement of statements) results.push(await statement.run());
      return results;
    }
  },
  REPRO_QUEUE: { async send() {} },
  BUGSPRAY_ADMIN_PASSWORD: "local-cloudflare-password",
  BUGSPRAY_DATA_KEY: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
  BUGSPRAY_GITHUB_APP_ID: "321",
  BUGSPRAY_GITHUB_APP_SLUG: "bugspray",
  BUGSPRAY_GITHUB_APP_PRIVATE_KEY: generateKeyPairSync("rsa", { modulusLength: 2048 })
    .privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  BUGSPRAY_GITHUB_WEBHOOK_SECRET: "impact-cli-self-check-secret",
  GITHUB_API_URL: "https://github.impact-cli-self-check",
  BUGSPRAY_TENANT_ID: "impact-cli",
  BUGSPRAY_TENANT_NAME: "Impact CLI self-check",
  QA_SUITE_PUBLIC_URL: "https://www.bugspray.io",
  QA_SUITE_TOKEN: "deployment-token-impact-cli-0123456789012345"
} as unknown as BugsprayBindings;

let nextCheckRunId = 800;
const checkRunUpdates: Array<{ status?: string; conclusion?: string; output?: { title: string } }> = [];
const originalFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.origin !== "https://github.impact-cli-self-check") return originalFetch(input, init);
  const method = (init?.method || "GET").toUpperCase();
  if (/access_tokens$/.test(url.pathname)) return Response.json({ token: "installation-token" }, { status: 201 });
  if (/\/commits\/[0-9a-f]+\/check-runs$/.test(url.pathname) && method === "GET") {
    return Response.json({ check_runs: [] });
  }
  if (/\/check-runs$/.test(url.pathname) && method === "POST") {
    nextCheckRunId += 1;
    return Response.json({ id: nextCheckRunId, html_url: `https://github.test/runs/${nextCheckRunId}` }, { status: 201 });
  }
  if (/\/check-runs\/\d+$/.test(url.pathname) && method === "PATCH") {
    checkRunUpdates.push(init?.body ? JSON.parse(String(init.body)) : {});
    return Response.json({ id: nextCheckRunId, html_url: `https://github.test/runs/${nextCheckRunId}` });
  }
  if (/\/issues\/\d+\/comments$/.test(url.pathname)) {
    return method === "GET"
      ? Response.json([])
      : Response.json({ id: 1, html_url: "https://github.test/pull/1#issuecomment-1" }, { status: 201 });
  }
  if (/\/issues\/comments\/\d+$/.test(url.pathname)) return Response.json({ id: 1, html_url: "https://github.test/c/1" });
  throw new Error(`Unexpected self-check GitHub request: ${method} ${url.pathname}`);
};

const ciToken = "pr-gate-impact-cli-service-token-0123456789";
const now = new Date().toISOString();
database.prepare(
  `INSERT INTO service_tokens (id, name, token_hash, scopes, created_by, created_at)
   VALUES ('svc_ci', 'Preview CI', ?, '["submit"]', 'self-check', ?)`
).run(await hashToken(ciToken), now);
// The caller's own credential is `submit` only, and cannot read a run back. Inspecting what it
// did therefore needs a separate reader -- which is the scope split working, not a workaround.
const readToken = "pr-gate-impact-cli-reader-token-0123456789";
database.prepare(
  `INSERT INTO service_tokens (id, name, token_hash, scopes, created_by, created_at)
   VALUES ('svc_reader', 'Self-check reader', ?, '["read"]', 'self-check', ?)`
).run(await hashToken(readToken), now);
database.prepare(
  `UPDATE settings SET github_installation_id = 123, github_account = 'acme',
     github_repository_id = 456, github_repository = 'acme/spa',
     trusted_repro_execution = 1, app_base_url = 'https://app.example.com' WHERE id = 1`
).run();

// One finding, on one of the checkout's two routes, so replay selection has something real to
// find when -- and only when -- the analysis says that route is at risk.
const findingObjectKey = "findings/f_forecast/repro.spec.ts";
objects.set(findingObjectKey, new TextEncoder().encode("import { test } from '@playwright/test';\n"));
database.prepare(
  `INSERT INTO findings (id, title, description, url, severity, status, repro_steps, tags,
     requires_auth, created_at, updated_at, repro_validation_status)
   VALUES ('f_forecast', 'Forecast totals wrong', 'Self-check finding.',
     'https://app.example.com/revenue/forecast', 5.0, 'fixed', '["Open the page"]', '[]', 0, ?, ?, 'passed')`
).run(now, now);
database.prepare(
  `INSERT INTO artifacts (id, finding_id, repro_run_id, kind, filename, mime_type, size_bytes, object_key, created_at)
   VALUES ('artifact_f_forecast', 'f_forecast', NULL, 'repro_script', 'repro.spec.ts', 'text/plain', 64, ?, ?)`
).run(findingObjectKey, now);
database.prepare("UPDATE findings SET active_repro_script_artifact_id = 'artifact_f_forecast' WHERE id = 'f_forecast'").run();

const app = createWorkerApp(bindings, async () => {});
const server = app.listen(0, "127.0.0.1");
await once(server, "listening");
const address = server.address();
assert.ok(address && typeof address === "object");
const origin = `http://127.0.0.1:${address.port}`;

let deliveries = 0;
async function labelPullRequest(pullRequestNumber: number, headSha: string) {
  deliveries += 1;
  const body = JSON.stringify({
    action: "labeled",
    repository: { id: 456, full_name: "acme/spa" },
    installation: { id: 123 },
    sender: { login: "octocat" },
    label: { name: "bugspray" },
    pull_request: {
      number: pullRequestNumber,
      html_url: `https://github.com/acme/spa/pull/${pullRequestNumber}`,
      head: { sha: headSha }
    }
  });
  const response = await fetch(`${origin}/api/integrations/github/webhook`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-GitHub-Event": "pull_request",
      "X-GitHub-Delivery": `impact-cli-${deliveries}`,
      "X-Hub-Signature-256": `sha256=${createHmac("sha256", "impact-cli-self-check-secret").update(body).digest("hex")}`
    },
    body
  });
  const accepted = await response.text();
  assert.equal(response.status, 202, accepted);
  return String((JSON.parse(accepted) as { prRunId: string }).prRunId);
}

// ---------------------------------------------------------------------------
// A real checkout on disk for the analysis to read
// ---------------------------------------------------------------------------

const checkout = mkdtempSync(path.join(tmpdir(), "bugspray-spa-"));
function writeCheckoutFile(relative: string, contents: string) {
  const absolute = path.join(checkout, relative);
  mkdirSync(path.dirname(absolute), { recursive: true });
  writeFileSync(absolute, contents);
}

writeCheckoutFile("aliases.config.js", `const aliases = {
  '@': '.',
  '@components': 'src/components',
  '@views': 'src/router/views',
};
module.exports = { webpack: {} };
`);
writeCheckoutFile("src/router/routes.ts", `import type { RouteRecordRaw } from 'vue-router';

const routes: ReadonlyArray<RouteRecordRaw> = [
  {
    path: '/settings',
    name: 'settings',
    component: () => import('@views/SettingsView.vue'),
  },
  {
    path: '/revenue',
    name: 'revenue',
    component: () => import('@views/RevenueLayout.vue'),
    children: [
      {
        path: 'forecast',
        name: 'revenue forecast',
        component: () => import('@views/ForecastView.vue'),
      },
    ],
  },
];

export default routes;
`);
writeCheckoutFile("src/router/views/SettingsView.vue", "<script setup lang=\"ts\">\nimport SettingsPanel from '@components/SettingsPanel.vue';\n</script>\n");
writeCheckoutFile("src/router/views/RevenueLayout.vue", "<template><router-view /></template>\n");
writeCheckoutFile("src/router/views/ForecastView.vue", "<script setup lang=\"ts\">\nimport ForecastChart from '@components/ForecastChart.vue';\n</script>\n");
writeCheckoutFile("src/components/SettingsPanel.vue", "<template><section /></template>\n");
writeCheckoutFile("src/components/ForecastChart.vue", "<template><canvas /></template>\n");
writeCheckoutFile("src/components/__tests__/ForecastChart.spec.ts", "import { it } from 'vitest';\nit('renders', () => {});\n");

// ---------------------------------------------------------------------------
// The caller, run the way another repository's CI runs it
// ---------------------------------------------------------------------------

const sparseRoot = mkdtempSync(path.join(tmpdir(), "bugspray-sparse-"));
for (const entry of SPARSE_CHECKOUT) {
  cpSync(path.join(rootDir, entry), path.join(sparseRoot, entry), { recursive: true });
}

/**
 * Spawned asynchronously, never with `spawnSync`: the deployment the caller talks to is this
 * process's own event loop, and blocking it would leave the subprocess waiting on a server that
 * cannot answer until the subprocess exits.
 */
async function runCli(input: {
  changedFiles: string[];
  pullRequest: number;
  headSha: string;
  token?: string | null;
  checkoutPath?: string;
}) {
  const changedFilesPath = path.join(mkdtempSync(path.join(tmpdir(), "bugspray-diff-")), "changed-files.txt");
  writeFileSync(changedFilesPath, `${input.changedFiles.join("\n")}\n`);
  const environment = { ...process.env };
  delete environment.QA_SUITE_TOKEN;
  if (input.token !== null) environment.QA_SUITE_TOKEN = input.token ?? ciToken;
  const child = spawn(
    path.join(rootDir, "node_modules/.bin/tsx"),
    [
      path.join(sparseRoot, "scripts/pr-gate-impact.ts"),
      "--bugspray-url", origin,
      "--checkout", input.checkoutPath ?? checkout,
      "--changed-files", changedFilesPath,
      "--preview-url", `https://pr-${input.pullRequest}.preview.example.com`,
      "--repository", "acme/spa",
      "--pull-request", String(input.pullRequest),
      "--head-sha", input.headSha
    ],
    { cwd: sparseRoot, env: environment }
  );
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
  const [status] = await once(child, "close") as [number | null];
  return { status, stdout, stderr };
}

async function readRun(prRunId: string) {
  const response = await fetch(`${origin}/api/pr-runs/${prRunId}`, { headers: { Authorization: `Bearer ${readToken}` } });
  assert.equal(response.status, 200);
  return await response.json() as PrRunDetail;
}

// --- a commit with no gate run: exit 0, in silence -------------------------------------------

const orphanSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const orphan = await runCli({ changedFiles: ["src/components/ForecastChart.vue"], pullRequest: 77, headSha: orphanSha });
assert.equal(orphan.status, 0, `an unlabelled pull request must not fail CI:\n${orphan.stdout}${orphan.stderr}`);
assert.match(orphan.stdout, /No bugspray gate run is open/);
assert.equal(
  database.prepare("SELECT count(*) AS total FROM pr_runs WHERE head_sha = ?").get(orphanSha)?.total,
  0,
  "looking for a run that does not exist must not create one"
);

// --- a gate run whose diff reaches a route no finding lives on: posted, and concluded ---------

const settlingSha = "1111111111111111111111111111111111111111";
const settlingRunId = await labelPullRequest(41, settlingSha);
const settling = await runCli({ changedFiles: ["src/components/SettingsPanel.vue"], pullRequest: 41, headSha: settlingSha });
assert.equal(settling.status, 0, `${settling.stdout}${settling.stderr}`);
assert.match(settling.stdout, /Coverage covered: 1 of 3 routes impacted/);

const settled = await readRun(settlingRunId);
assert.equal(settled.status, "completed", "posting the impact concludes a run with nothing to replay");
assert.ok(settled.conclusion, "a completed run carries a conclusion");
assert.equal(settled.previewUrl, "https://pr-41.preview.example.com");
assert.deepEqual(
  settled.impact?.impactedRoutes.map((route) => route.path),
  ["/settings"],
  "the stored impact is the analysis of the checkout, not a hand-written payload"
);
assert.equal(settled.replays.length, 0, "no finding lives on /settings");
assert.ok(
  checkRunUpdates.some((update) => update.conclusion),
  "the check run GitHub is waiting on was concluded"
);

// --- a gate run whose diff reaches the route a finding lives on: that finding is replayed ------

const replayingSha = "2222222222222222222222222222222222222222";
const replayingRunId = await labelPullRequest(42, replayingSha);
const replaying = await runCli({
  changedFiles: ["src/components/ForecastChart.vue", "src/components/__tests__/ForecastChart.spec.ts"],
  pullRequest: 42,
  headSha: replayingSha
});
assert.equal(replaying.status, 0, `${replaying.stdout}${replaying.stderr}`);

const replayed = await readRun(replayingRunId);
const impact = replayed.impact as PrRunImpact;
assert.deepEqual(
  impact.impactedRoutes.map((route) => route.path),
  ["/revenue/forecast"],
  "only the route the changed component reaches is at risk"
);
assert.ok(impact.routePaths.includes("/settings"), "the whole declared route table travels with the analysis");
assert.equal(impact.coverage, "partial", "the spec file reaches no route");
assert.deepEqual(
  impact.uncoveredChanges.map((change) => change.classification),
  ["test"],
  "the analysis classified the unreachable change rather than dropping it"
);
assert.deepEqual(
  replayed.replays.map((replay) => replay.findingId),
  ["f_forecast"],
  "the finding on the impacted route was selected for replay from the real analysis"
);
assert.equal(replayed.replays[0]?.routePath, "/revenue/forecast");

// --- the caller refuses to post an analysis that resolved nothing ------------------------------

// `parsePrGateImpact` requires a non-empty route table. A checkout with no manifest produces one,
// and the caller has to fail loudly rather than post a payload describing no analysis at all --
// the strictness on the server is not a thing to route around from out here.
const emptyCheckout = mkdtempSync(path.join(tmpdir(), "bugspray-empty-"));
const routelessSha = "3333333333333333333333333333333333333333";
const routelessRunId = await labelPullRequest(43, routelessSha);
const routeless = await runCli({
  changedFiles: ["src/components/ForecastChart.vue"],
  pullRequest: 43,
  headSha: routelessSha,
  checkoutPath: emptyCheckout
});
assert.notEqual(routeless.status, 0, "an analysis that resolved no routes is a failure, not a pass");
assert.match(routeless.stderr, /resolved no routes/);
assert.equal((await readRun(routelessRunId)).impact, null, "nothing was posted for the run");

// --- a missing credential fails loudly ---------------------------------------------------------

const unauthenticated = await runCli({
  changedFiles: ["src/components/ForecastChart.vue"],
  pullRequest: 42,
  headSha: replayingSha,
  token: null
});
assert.notEqual(unauthenticated.status, 0);
assert.match(unauthenticated.stderr, /QA_SUITE_TOKEN/);

const wrongToken = await runCli({
  changedFiles: ["src/components/ForecastChart.vue"],
  pullRequest: 42,
  headSha: replayingSha,
  token: "not-a-real-service-token-0123456789012345"
});
assert.notEqual(wrongToken.status, 0, "a rejected credential must not look like a pull request nobody labelled");

// --- the credential never reaches the log ------------------------------------------------------

for (const [label, result] of [
  ["the successful run", replaying],
  ["the unlabelled run", orphan],
  ["the failed analysis", routeless]
] as const) {
  assert.ok(
    !`${result.stdout}${result.stderr}`.includes(ciToken),
    `${label} printed the service token, which CI keeps forever`
  );
}

server.close();
globalThis.fetch = originalFetch;
console.log("PR gate impact CLI self-check passed");
