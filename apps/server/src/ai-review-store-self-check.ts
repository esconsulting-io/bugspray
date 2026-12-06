import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { getPlatformProxy, unstable_splitSqlQuery } from "wrangler";
import type { AiReviewResult } from "./ai-review.js";
import { aiReviewDayStart, createAiReviewStore } from "./ai-review-store.js";
import { createD1SuiteRegistryStore } from "./suite-registry-d1.js";
import { createSqliteSuiteRegistryStore } from "./suite-registry-sqlite.js";
import type { SuiteRegistryStore } from "./suite-registry-store.js";

const migration = (await Promise.all(["0059_ai_reviews.sql", "0060_ai_review_claims.sql"]
  .map(file => readFile(new URL(`../../../migrations/${file}`, import.meta.url), "utf8")))).join("\n");
// 0061 adds columns, so it runs once (the local server uses ensureColumn instead).
const riskMigration = [await readFile(new URL("../../../migrations/0061_ai_review_risk.sql", import.meta.url), "utf8"),
  await readFile(new URL("../../../migrations/0071_ai_review_signals.sql", import.meta.url), "utf8")].join("\n");
const head = "a".repeat(40), other = "b".repeat(40), third = "c".repeat(40);
const finding = { severity: "critical", path: "src/a.ts", line: 3, title: "Null deref", body: "x may be null" } as const;
const reviewed: AiReviewResult = {
  status: "reviewed", provider: "cloudflare-workers-ai", model: "@cf/openai/gpt-oss-120b", tier: "small", summary: "One issue", risk: 90, riskReason: "Null dereference on the hot path.", verdict: "critical",
  findings: [finding], droppedFindings: 1, signals: [{ kind: "data_change", path: "src/a.ts", line: 3, reason: "Rewrites stored keys." }], reviewedFiles: ["src/a.ts"], stripped: [], usage: { promptTokens: 1200, completionTokens: 80 }
};
const skipped: AiReviewResult = { status: "not_reviewed", reason: "diff_too_large", detail: "too big", stripped: [] };
const failed: AiReviewResult = { status: "failed", reason: "output_invalid", provider: "cloudflare-workers-ai", model: "@cf/moonshotai/kimi-k2.6", tier: "large", usage: { promptTokens: 5, completionTokens: 7 } };

assert.equal(aiReviewDayStart(Date.parse("2026-11-17T23:59:59.999Z")), "2026-11-17T00:00:00.000Z");

async function checkStore(store: SuiteRegistryStore, label: string) {
  let now = Date.parse("2026-11-17T10:00:00.000Z");
  const reviews = createAiReviewStore(store, () => now);
  assert.equal(await reviews.read("acme/app", 7, head), null, `${label}: an unreviewed head reads null`);
  assert.equal(await reviews.countToday(), 0);

  await reviews.record("Acme/App", 7, head, reviewed);
  const read = await reviews.read("ACME/app", 7, head);
  assert.deepEqual(read, {
    repository: "acme/app", pr: 7, headSha: head, status: "reviewed", reason: null, verdict: "critical", summary: "One issue", risk: 90, riskReason: "Null dereference on the hot path.", findings: [finding], signals: reviewed.status === "reviewed" ? reviewed.signals : [],
    provider: "cloudflare-workers-ai", model: "@cf/openai/gpt-oss-120b", tier: "small", promptTokens: 1200, completionTokens: 80,
    createdAt: "2026-11-17T10:00:00.000Z", updatedAt: "2026-11-17T10:00:00.000Z"
  }, `${label}: a review round-trips, keyed case-insensitively by repository`);

  await reviews.record("acme/app", 7, other, skipped);
  const skippedRow = await reviews.read("acme/app", 7, other);
  assert.equal(skippedRow?.status, "not_reviewed");
  assert.equal(skippedRow?.reason, "diff_too_large");
  assert.equal(skippedRow?.model, null);
  assert.deepEqual(skippedRow?.findings, []);
  assert.deepEqual([skippedRow?.risk, skippedRow?.riskReason], [null, null], "only a reviewed outcome carries a risk score");
  await reviews.record("acme/app", 8, third, failed);
  assert.deepEqual(await reviews.read("acme/app", 8, third).then(row => [row?.status, row?.reason, row?.tier, row?.promptTokens, row?.verdict]),
    ["failed", "output_invalid", "large", 5, null]);
  assert.equal(await reviews.countToday(), 2, `${label}: reviewed and failed rows count against the cap; not_reviewed costs nothing`);

  // One row per head: a retry replaces the failed outcome.
  await reviews.record("acme/app", 8, third, reviewed);
  assert.equal((await reviews.read("acme/app", 8, third))?.status, "reviewed");
  assert.equal(await reviews.countToday(), 2);

  // A new UTC day starts the count again.
  now = Date.parse("2026-11-18T00:00:01.000Z");
  assert.equal(await reviews.countToday(), 0, `${label}: the cap is per UTC day`);
  await reviews.record("acme/app", 9, head, reviewed);
  assert.equal(await reviews.countToday(), 1);

  await assert.rejects(() => reviews.record("acme/app", 9, "short", reviewed), /head SHA/);
  await assert.rejects(() => store.batch([{ sql: "INSERT INTO ai_reviews (repository,pull_request_number,head_sha,status,created_at,updated_at) VALUES ('acme/app',1,?, 'maybe','t','t')", values: [head] }]),
    `${label}: the table rejects unknown statuses`);
  // One in-flight review per head: a second claim fails until the first is released or goes stale.
  assert.equal(await reviews.claim("Acme/App", 10, head), true, `${label}: the first claim wins`);
  assert.equal(await reviews.claim("acme/app", 10, head), false, `${label}: a duplicate delivery does not`);
  assert.equal(await reviews.claim("acme/app", 10, other), true, "another head is claimed independently");
  await reviews.release("acme/app", 10, head);
  assert.equal(await reviews.claim("acme/app", 10, head), true, `${label}: a released claim can be taken again`);
  now += 5 * 60_000 + 1;
  assert.equal(await reviews.claim("acme/app", 10, head), true, `${label}: a stale claim is taken over`);
  now += 25 * 60 * 60_000;
  await reviews.claim("acme/app", 11, head);
  assert.equal((await store.all("SELECT COUNT(*) AS count FROM ai_review_claims", []))[0]?.count, 1, `${label}: day-old claims are pruned`);
  now -= 25 * 60 * 60_000 + 5 * 60_000 + 1;

  // A row that no longer satisfies the contract reads as absent rather than as a review.
  await store.batch([{ sql: "UPDATE ai_reviews SET findings_json='[{\"severity\":\"blocker\"}]' WHERE pull_request_number=9", values: [] }]);
  assert.equal(await reviews.read("acme/app", 9, head), null);
}

const sqlite = new DatabaseSync(":memory:");
sqlite.exec(migration);
sqlite.exec(migration); // The local server applies it at every start.
sqlite.exec(riskMigration);
await checkStore(createSqliteSuiteRegistryStore(sqlite), "SQLite");

// Local D1, through the migration Wrangler applies to hosted tenants.
const directory = await mkdtemp(path.join(tmpdir(), "ai-review-d1-"));
const configPath = path.join(directory, "wrangler.json");
await writeFile(configPath, JSON.stringify({ name: "ai-review-store", compatibility_date: "2026-07-13", d1_databases: [{ binding: "DB", database_name: "ai-review-store", database_id: "00000000-0000-0000-0000-000000000059" }] }));
const proxy = await getPlatformProxy<{ DB: D1Database }>({ configPath, envFiles: [], remoteBindings: false, persist: { path: path.join(directory, "state") } });
try {
  await proxy.env.DB.batch(unstable_splitSqlQuery(`${migration}\n${riskMigration}`).map(sql => proxy.env.DB.prepare(sql)));
  await checkStore(createD1SuiteRegistryStore(proxy.env.DB), "D1");
} finally { await proxy.dispose(); await rm(directory, { recursive: true, force: true }); }

console.log("AI review store self-check passed: SQLite and D1 round-trip, one row per head, daily count, one claim per head");
