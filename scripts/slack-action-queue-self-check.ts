import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createRequire } from "node:module";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { unstable_splitSqlQuery } from "wrangler";
import { encryptJson } from "../apps/server/src/cloudflare-storage.js";

const require = createRequire(import.meta.resolve("wrangler"));
const { build } = require("esbuild");
const { Miniflare, Response: WorkerResponse } = require("miniflare");
const root = path.resolve(import.meta.dirname, "..");
const signingSecret = "local-slack-signing-secret";
const dataKey = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
let blockedPrCalls = 0;
let failPr = false;
let cursorLaunches = 0;
const releasePr: Array<() => void> = [];
const bundle = await build({
  stdin: { resolveDir: root, sourcefile: "slack-queue-check.ts", loader: "ts", contents: `
    import worker from "./cloudflare/worker.ts";
    export default { ...worker, fetch(request, env, context) {
      if (new URL(request.url).pathname === "/check-scheduled") {
        const tasks = [];
        worker.scheduled({}, env, { waitUntil: task => tasks.push(task) });
        const id = new URL(request.url).searchParams.get("id");
        context.waitUntil(Promise.allSettled(tasks).then(results => env.DB.prepare("INSERT INTO check_maintenance(id, failures) VALUES (?, ?)")
          .bind(id, results.filter(result => result.status === "rejected").map(result => String(result.reason)).join("; ")).run()));
        return new Response("Scheduled");
      }
      return worker.fetch(request, env, context);
    } };` },
  bundle: true, write: false, format: "esm", platform: "node", target: "es2022",
  banner: { js: 'import { createRequire } from "node:module"; const require = createRequire("file:///worker.mjs");' },
  conditions: ["workerd", "worker", "browser"], external: ["node:*", "cloudflare:*"],
  plugins: [{ name: "controlled-pr-work", setup(plugin: any) {
    // Hold only the PR collaborator; the actual Worker, queues, Slack routes and D1 stay real.
    plugin.onResolve({ filter: /automatic-pr-runtime\.js$/ }, (args: any) =>
      args.importer === path.join(root, "cloudflare/worker.ts") ? { path: "pr-work", namespace: "controlled-pr" } : undefined);
    plugin.onLoad({ filter: /.*/, namespace: "controlled-pr" }, () => ({ contents:
      `export async function reconcileAutomaticPrs() {
        const response = await fetch("https://pr-work.test/reconcile");
        if (!response.ok) throw new Error("PR provider unavailable");
      }
      export async function rescoreMergeRiskCoverage() { return "disabled"; }
      export async function runAiReviewForHead() { return "disabled"; }`, loader: "js" }));
  } }]
});
const runtime = new Miniflare({
  modules: true, script: bundle.outputFiles[0].text,
  compatibilityDate: "2026-07-13", compatibilityFlags: ["nodejs_compat", "enable_nodejs_http_server_modules"],
  d1Databases: ["DB"], r2Buckets: ["ARTIFACTS"],
  queueProducers: { REPRO_QUEUE: "repro", SLACK_ACTION_QUEUE: "slack" },
  queueConsumers: { repro: { maxBatchSize: 1, maxBatchTimeout: 0 }, slack: { maxBatchSize: 1, maxBatchTimeout: 0 } },
  bindings: {
    BUGSPRAY_TENANT_ID: "queue-check", BUGSPRAY_TENANT_NAME: "Queue check",
    QA_SUITE_PUBLIC_URL: "https://queue.example", QA_SUITE_TOKEN: "local-queue-check-token-at-least-32-characters",
    BUGSPRAY_ADMIN_PASSWORD: "local-queue-password", BUGSPRAY_DATA_KEY: dataKey,
    BUGSPRAY_SLACK_SIGNING_SECRET: signingSecret, SLACK_API_URL: "https://slack.test/api",
    BUGSPRAY_FIX_AGENT: "cursor", BUGSPRAY_CURSOR_API_KEY: "local-cursor-key",
    BUGSPRAY_FIX_REPOSITORY: "https://github.com/example/product", CURSOR_API_URL: "https://cursor.test"
  },
  outboundService: async (request: Request) => {
    const url = new URL(request.url);
    if (url.hostname === "pr-work.test") {
      blockedPrCalls++;
      if (failPr) return new WorkerResponse("Unavailable", { status: 503 });
      await new Promise<void>(resolve => releasePr.push(resolve));
      return new WorkerResponse("Ready");
    }
    if (url.hostname === "cursor.test") {
      if (request.method === "POST") cursorLaunches++;
      return new WorkerResponse(JSON.stringify(request.method === "POST"
        ? { agent: { id: "agent-1" }, run: { id: "run-1" } } : { status: "RUNNING" }));
    }
    assert.equal(url.hostname, "slack.test", "No live provider or paid agent is contacted");
    return new WorkerResponse(JSON.stringify(url.pathname.endsWith("users.info")
      ? { ok: true, user: { profile: { email: "alex@example.com" } } } : { ok: true }));
  }
});
async function eventually(check: () => Promise<boolean>, message: string) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.fail(message);
}
try {
  const db = await runtime.getD1Database("DB");
  const migrationDirectory = path.join(root, "migrations");
  const migrationFiles = (await readdir(migrationDirectory)).filter(name => name.endsWith(".sql")).sort();
  const schemas = await Promise.all(migrationFiles.map(file => readFile(path.join(migrationDirectory, file), "utf8")));
  for (const schema of schemas) {
    await db.batch(unstable_splitSqlQuery(schema).map(sql => db.prepare(sql)));
  }
  const now = new Date().toISOString();
  await db.prepare("CREATE TABLE check_maintenance(id TEXT PRIMARY KEY, failures TEXT)").run();
  await db.prepare("UPDATE settings SET slack_access_token=?,slack_team_id='TTEAM',slack_channel_id='CCHAN' WHERE id=1")
    .bind(await encryptJson(dataKey, "local-bot-token")).run();
  await db.prepare("INSERT INTO tenant_memberships(email,role,created_at,updated_at) VALUES ('alex@example.com','reviewer',?,?)").bind(now, now).run();
  for (const id of ["assign", "dismiss", "fix", "recover"]) {
    await db.prepare("INSERT INTO findings(id,title,description,severity,status,repro_steps,repro_validation_status,created_at,updated_at) VALUES (?,?,'Saved filters reset after returning',5,'open','[]','passed',?,?)")
      .bind(id, "Account filters reset", now, now).run();
    await db.prepare("INSERT INTO slack_finding_messages(finding_id,channel_id,message_ts,team_id) VALUES (?,'CCHAN',?,'TTEAM')").bind(id, `123.${id}`).run();
  }
  const click = (findingId: string, team = "TTEAM") => ({ type: "block_actions", team: { id: team }, user: { id: "UALEX" },
    channel: { id: "CCHAN" }, message: { ts: `123.${findingId}` }, trigger_id: "trigger",
    actions: [{ action_id: "bugspray_assign", value: findingId, action_ts: "1" }] });
  const submit = (payload: unknown, signed = true) => {
    const timestamp = String(Math.floor(Date.now() / 1000));
    const body = new URLSearchParams({ payload: JSON.stringify(payload) }).toString();
    const signature = "v0=" + createHmac("sha256", signingSecret).update(`v0:${timestamp}:${body}`).digest("hex");
    return runtime.dispatchFetch("https://queue.example/api/integrations/slack/actions", { method: "POST", body,
      headers: { "Content-Type": "application/x-www-form-urlencoded", "X-Slack-Request-Timestamp": timestamp,
        "X-Slack-Signature": signed ? signature : "v0=invalid" } });
  };
  await (await runtime.getQueueProducer("REPRO_QUEUE")).send({ kind: "automatic-pr", tenantId: "queue-check", pullRequestNumber: 1 });
  await eventually(async () => blockedPrCalls === 1, "PR workload must start before the Slack action");
  assert.equal((await submit(click("assign"), false)).status, 401);
  assert.equal((await submit(click("assign", "TOTHER"))).status, 403);
  assert.equal((await submit(click("assign"))).status, 200);
  await eventually(async () => (await db.prepare("SELECT assignee_email FROM findings WHERE id='assign'").first())?.assignee_email === "alex@example.com",
    "Slack assignment must complete while PR processing remains blocked");
  assert.equal(releasePr.length, 1, "The PR blocker must still be held");
  assert.equal((await submit(click("assign"))).status, 200);
  await eventually(async () => (await db.prepare("SELECT status FROM slack_finding_actions LIMIT 1").first())?.status === "done", "Action must finish");
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM finding_activity WHERE finding_id='assign' AND kind='assignee_changed'").first())?.n, 1);
  const reference = { teamId: "TTEAM", channelId: "CCHAN", messageTs: "123.dismiss", findingId: "dismiss" };
  assert.equal((await submit({ type: "view_submission", team: { id: "TTEAM" }, user: { id: "UALEX" }, view: {
    id: "dismiss-view", callback_id: "bugspray_false_positive", private_metadata: JSON.stringify(reference),
    state: { values: { reason: { reason: { value: "The saved filter was intentionally cleared." } } } }
  } })).status, 200);
  await eventually(async () => (await db.prepare("SELECT status FROM findings WHERE id='dismiss'").first())?.status === "dismissed",
    "False-positive submission must complete while PR work is blocked");
  const fix = click("fix");
  fix.actions[0]!.action_id = "bugspray_fix";
  assert.equal((await submit(fix)).status, 200);
  await eventually(async () => (await db.prepare("SELECT status FROM finding_fix_runs WHERE finding_id='fix'").first())?.status === "running",
    "Fix launch must run independently of PR checks");
  assert.equal((await submit(fix)).status, 200);
  assert.equal(cursorLaunches, 1, "Duplicate fix delivery must not launch another provider run");
  const recovered = { ...reference, id: "recovered", messageTs: "123.recover", findingId: "recover", userId: "UALEX", kind: "assign" };
  await db.prepare("INSERT INTO slack_finding_actions(id,payload,created_at) VALUES ('recovered',?,?)").bind(JSON.stringify(recovered), now).run();
  await (await runtime.getQueueProducer("REPRO_QUEUE")).send({ kind: "slack-action", tenantId: "queue-check", actionId: recovered.id });
  const scheduled = await runtime.dispatchFetch("https://queue.example/check-scheduled?id=recovery");
  assert.equal(scheduled.status, 200);
  await eventually(async () => blockedPrCalls === 2, "Scheduled PR reconciliation must also be held");
  await eventually(async () => (await db.prepare("SELECT assignee_email FROM findings WHERE id='recover'").first())?.assignee_email === "alex@example.com",
    "Scheduled Slack recovery must run independently of blocked PR reconciliation");
  releasePr.splice(0).forEach(release => release());
  await eventually(async () => !!await db.prepare("SELECT id FROM check_maintenance WHERE id='recovery'").first(), "Scheduled work must settle after releasing PR processing");
  assert.equal((await db.prepare("SELECT failures FROM check_maintenance WHERE id='recovery'").first())?.failures, "");
  failPr = true;
  await runtime.dispatchFetch("https://queue.example/check-scheduled?id=failure");
  await eventually(async () => !!await db.prepare("SELECT id FROM check_maintenance WHERE id='failure'").first(), "Failed background work must settle");
  assert.match(String((await db.prepare("SELECT failures FROM check_maintenance WHERE id='failure'").first())?.failures), /PR provider unavailable/, "Background failures remain observable");
  console.log("Slack queue checks passed: signed routes, real D1 assignment/dismissal/fix, duplicate delivery and independent recovery.");
} finally {
  releasePr.splice(0).forEach(release => release());
  await runtime.dispose();
}
