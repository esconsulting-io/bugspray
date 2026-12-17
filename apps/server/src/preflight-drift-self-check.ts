import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { encryptJson, type BugsprayBindings } from "./cloudflare-storage.js";
import { receiveGitHubWebhook } from "./pr-gate.js";
import { driftCount, resumeStatement } from "./preflight-drift.js";
import { createPreflightReceipts } from "./preflight-receipts.js";
import { createSqliteD1 } from "./sqlite-d1-self-check.js";
import { createSqliteSuiteRegistryStore } from "./suite-registry-sqlite.js";

const db = new DatabaseSync(":memory:");
const migrations = new URL("../../../migrations/", import.meta.url);
for (const name of readdirSync(migrations).filter(n => n.endsWith(".sql")).sort()) db.exec(readFileSync(new URL(name, migrations), "utf8"));
const repository = "demo/widget", workspaceId = "demo", secret = "fixture-secret-drift";
const env = {
  DB: createSqliteD1(db), BUGSPRAY_TENANT_ID: workspaceId, BUGSPRAY_GITHUB_APP_ID: "42",
  BUGSPRAY_GITHUB_APP_SLUG: "demo", BUGSPRAY_GITHUB_WEBHOOK_SECRET: secret,
  BUGSPRAY_GITHUB_APP_PRIVATE_KEY: generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }),
  BUGSPRAY_DATA_KEY: "A".repeat(43), GITHUB_API_URL: "https://github.invalid", SLACK_API_URL: "https://slack.invalid"
} as unknown as BugsprayBindings;
db.prepare("UPDATE settings SET github_installation_id=5, slack_channel_id='C1', slack_access_token=? WHERE id=1")
  .run(await encryptJson(env.BUGSPRAY_DATA_KEY, "token"));
const actor = { email: "dev@example.org", id: "1", name: "Dev", role: "reviewer" } as const;
db.prepare("INSERT INTO tenant_memberships VALUES (?, 'reviewer','now','now')").run(actor.email);
db.prepare("INSERT INTO preflight_members VALUES (?,?,7)").run(workspaceId, actor.email);
const config = { enabled: true, command: "make", manifestPath: "ci/checks.json", eligibleChecks: ["lint", "test"] };
const receipts = createPreflightReceipts({ workspaceId, store: createSqliteSuiteRegistryStore(db),
  access: async () => ({ config, writer: async () => ({ status: "writer", login: "dev7" }) }) });
const digest = "1".repeat(64), head = "a".repeat(40);
const key = { mergedTreeSha: "e".repeat(40), manifestDigest: digest };
const receipt = await receipts.record(actor, { ...key, repository, headRepository: repository, headSha: head,
  headTreeSha: head, baseBranch: "trunk", baseSha: "b".repeat(40), manifestPath: config.manifestPath,
  lockfileDigest: digest, toolVersions: { node: "22" }, serviceVersions: { redis: "7" },
  checks: config.eligibleChecks.map(name => ({ name, commandDigest: digest, logDigest: digest, durationMs: 5, exitCode: 0 })) });
db.prepare("INSERT INTO preflight_usage VALUES (?,?,1,?,'lint',?)").run(workspaceId, repository, head, receipt.id);
const comments: string[] = [], messages: string[] = [];
let slackUnavailable = false;
let pr = 1, name = "test", reads = 0;
const run = { id: 100, run_attempt: 1, event: "push", head_branch: "trunk", head_sha: "c".repeat(40), conclusion: "failure" };
const original = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const path = new URL(String(url)).pathname;
  if (path.endsWith("/access_tokens")) return Response.json({ token: "installation" });
  if (path.endsWith("/pulls")) {
    reads++;
    assert.equal(path, `/repos/${repository}/commits/${run.head_sha}/pulls`);
    return Response.json([{ number: pr, merged_at: "now", merge_commit_sha: run.head_sha, head: { sha: head }, base: { repo: { id: 8 } } }]);
  }
  if (path.endsWith("/jobs")) return Response.json({ total_count: 1, jobs: [{ name, conclusion: "failure", labels: ["linux"],
    steps: [{ name: 'Bugspray versions {"toolVersions":{"node":"24"},"serviceVersions":{"redis":"8"}}', conclusion: "success" },
      { name: "Verify", conclusion: "failure" }] }] });
  const data = JSON.parse(String(init?.body));
  if (path.endsWith(`/issues/${pr}/comments`)) {
    comments.push(data.body);
    return Response.json({ id: 1, html_url: "https://github.invalid/comment" });
  }
  assert.equal(path, "/chat.postMessage");
  assert.equal(data.channel, "C1");
  if (slackUnavailable) return Response.json({ ok: false, error: "channel_not_found" });
  messages.push(data.text);
  return Response.json({ ok: true });
};
async function deliver(change = {}, expected = 202) {
  const body = Buffer.from(JSON.stringify({ action: "completed", installation: { id: 5 },
    repository: { full_name: repository, id: 8, default_branch: "trunk" }, workflow_run: { ...run, ...change } }));
  const response = await receiveGitHubWebhook(env, { body, bodyError: null, event: "workflow_run", deliveryId: crypto.randomUUID(),
    signature: "sha256=" + createHmac("sha256", secret).update(body).digest("hex") });
  assert.equal(response.status, expected, JSON.stringify(response.body));
}
try {
  await deliver({ conclusion: "success" });
  await deliver({ head_branch: "feature" });
  await deliver({ event: "pull_request" });
  assert.equal(reads, 0);
  await deliver();
  assert.equal(await driftCount(env, repository), 0);
  assert.equal(comments.length + messages.length, 0);
  name = "lint";
  slackUnavailable = true;
  await deliver({}, 503);
  slackUnavailable = false;
  await Promise.all([deliver(), deliver()]);
  assert.equal(await driftCount(env, repository), 1);
  assert.equal(comments.length, 1);
  assert.equal(messages.length, 1);
  for (const value of [receipt.id, "dev7", "Verify", "actions/runs/100", "22", "24", "redis"]) assert.ok(comments[0].includes(value), value);
  assert.ok(await receipts.lookup(repository, key, ["lint"]));
  pr = 2;
  run.head_sha = "d".repeat(40);
  db.prepare(`INSERT INTO suite_ci_deliveries (workspace_id,repository,product_id,request_id,pull_request_number,plan_id,
    attempt,request_json,claim_token,delivery_status,created_at,preflight_json)
    VALUES (?,?,'demo','req',2,'plan',1,?,'claimed','satisfied_by_receipt','now',?)`)
    .run(workspaceId, repository, JSON.stringify({ identity: { candidate: { headCommit: head } }, selectedSuiteIds: ["lint"] }), JSON.stringify({ id: receipt.id }));
  await deliver();
  assert.equal(await driftCount(env, repository), 2);
  assert.equal(await driftCount(env, "other/widget"), 0);
  assert.match(comments[1], /disabled/);
  assert.match(messages[1], /disabled/);
  assert.equal(await receipts.lookup(repository, key, ["lint"]), null);
  assert.ok(await receipts.lookup(repository, key, ["test"]));
  assert.deepEqual((await receipts.inspect(repository, key.mergedTreeSha)).coveredChecks, ["test"]);
  await env.DB.batch([resumeStatement(env, "owner", { repository, check: "lint" })]);
  assert.ok(await receipts.lookup(repository, key, ["lint"]));
  assert.equal(await driftCount(env, repository), 2);
  console.log("Signed preflight drift webhook, PR and Slack alerts, deduplication and check isolation passed");
} finally {
  globalThis.fetch = original;
  db.close();
}
