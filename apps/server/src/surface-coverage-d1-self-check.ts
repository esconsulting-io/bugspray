import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { getPlatformProxy, unstable_splitSqlQuery } from "wrangler";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createBugsprayMcpServer } from "./mcp.js";
import { createWorkerMcpApiRequest } from "./worker-app.js";
import type { BugsprayBindings } from "./cloudflare-storage.js";
import { SURFACE_SCOPE_CAPACITY } from "./surface-coverage.js";

const rootDir = path.resolve(import.meta.dirname, "../../..");
const directory = await mkdtemp(path.join(tmpdir(), "bugspray-coverage-d1-"));
const configPath = path.join(directory, "wrangler.json");
await writeFile(configPath, JSON.stringify({ name: "coverage-check", compatibility_date: "2026-07-13",
  d1_databases: [{ binding: "DB", database_name: "coverage-check", database_id: "00000000-0000-0000-0000-000000000042" }] }));
const platformOptions = { configPath, envFiles: [], remoteBindings: false, persist: { path: path.join(directory, "state") } };
let proxy = await getPlatformProxy<{ DB: D1Database }>(platformOptions);
try {
  const db = proxy.env.DB;
  for (const file of (await readdir(path.join(rootDir, "migrations"))).filter((name) => name.endsWith(".sql")).sort()) {
    const queries = unstable_splitSqlQuery(await readFile(path.join(rootDir, "migrations", file), "utf8"));
    await db.batch(queries.map((query) => db.prepare(query)));
  }
  await db.prepare(`INSERT INTO auth_profiles (id, name, login_url, verify_url, status, created_at, updated_at)
    VALUES ('d1_profile', 'D1 check', 'https://app.example.com/login', 'https://app.example.com/',
      'ready', '2026-01-01', '2026-01-01')`).run();
  for (const [id, time] of [["d1_first", "2026-01-02T00:00:00.000Z"], ["d1_second", "2026-02-02T00:00:00.000Z"]]) {
    await db.prepare(`INSERT INTO discovery_sessions (id, auth_profile_id, status, token_hash, token_expires_at,
      created_at, started_at, last_active_at, idle_expires_at, hard_expires_at, finished_at, application_origin)
      VALUES (?, 'd1_profile', 'finished', 'fixture', '2027-01-01', '2026-01-01', '2026-01-01', ?,
        '2027-01-01', '2027-01-01', ?, 'https://app.example.com')`).bind(id, time, time).run();
  }
  const api = createWorkerMcpApiRequest({ DB: db, BUGSPRAY_ADMIN_PASSWORD: "fixture-only-password",
    BUGSPRAY_DATA_KEY: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", BUGSPRAY_TENANT_ID: "d1-check",
    BUGSPRAY_TENANT_NAME: "D1 check", QA_SUITE_PUBLIC_URL: "https://coverage.bugspray.example",
    QA_SUITE_TOKEN: "fixture-only-token-at-least-32-characters" } as BugsprayBindings);
  const server = createBugsprayMcpServer({ authenticatedDiscovery: true, apiRequest: api, apiToken: "", artifactMode: "inline" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "coverage-d1-check", version: "1.0.0" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const entry = (workflowKey: string, depth = "observed") => ({ route: "/accounts/123", workflowKey,
    workflowLabel: workflowKey, depth, outcome: "healthy" });
  const record = (sessionId: string, entries: unknown[]) => client.callTool({ name: "record_surface_coverage", arguments: { sessionId, entries } });
  const read = () => client.callTool({ name: "get_surface_coverage", arguments: { profileId: "d1_profile" } });
  try {
    const guide = await client.callTool({ name: "get_reporting_guide", arguments: { profileId: "d1_profile" } });
    assert.equal((guide.structuredContent as { connectionError?: string }).connectionError, undefined,
      "the complete live reporting guide must work through the real worker adapter");
    await db.prepare("INSERT OR IGNORE INTO settings(id) VALUES (1)").run();
    await db.prepare("UPDATE settings SET report_missing_features = 1 WHERE id = 1").run();
    const changedPolicy = await client.callTool({ name: "get_reporting_guide", arguments: {} });
    assert.equal((changedPolicy.structuredContent as { reportMissingFeatures: boolean }).reportMissingFeatures, true);
    await db.prepare("UPDATE settings SET report_missing_features = 0 WHERE id = 1").run();
    await record("d1_first", [entry("old-verified", "verified"), entry("old-verified"), entry("unfinished")]);
    await record("d1_second", [entry("unfinished", "exercised")]);
    const second = (await read()).structuredContent as { knownSurfaceCount: number; nextTargets: Array<{ reason: string }> };
    assert.equal(second.knownSurfaceCount, 2);
    assert.deepEqual(new Set(second.nextTargets.map((target) => target.reason)), new Set(["coverage_gap", "recheck"]));
    const followUp = { expectedVersion: 0, kind: "restoration", status: "open", owner: "accounts-sweep",
      nextStep: "Restore the CRM ownership setting and verify it after reload." };
    await record("d1_first", [{ ...entry("restore-owner"), followUp }]);
    const concurrentUpdates = await Promise.all(["Salesforce sync", "Another active configuration edit"].map((blocker) =>
      record("d1_second", [{ ...entry("restore-owner"), followUp: { ...followUp, expectedVersion: 1,
        status: "blocked", blocker } }])));
    const concurrentResults = concurrentUpdates.map((result) => result.structuredContent as {
      recorded: number; rejected: Array<{ reason: string; currentVersion: number }>;
    });
    assert.equal(concurrentResults.reduce((sum, result) => sum + result.recorded, 0), 1);
    const conflict = concurrentResults.flatMap((result) => result.rejected);
    assert.equal(conflict.length, 1);
    assert.equal(conflict[0].reason, "follow_up_conflict");
    assert.equal(conflict[0].currentVersion, 2);
    await record("d1_second", [entry("restore-owner", "verified")]);
    const outstanding = (await read()).structuredContent as { knownSurfaceCount: number;
      followUps: Array<{ followUp: { status: string; version: number } }> };
    assert.equal(outstanding.followUps[0].followUp.status, "blocked");
    assert.equal(outstanding.followUps[0].followUp.version, 2);
    await db.prepare(`WITH RECURSIVE fillers(n) AS (
      SELECT 0 UNION ALL SELECT n + 1 FROM fillers WHERE n + 1 < ?
    ) INSERT INTO surface_coverage_state
      (id, auth_profile_id, application_origin, route, workflow_key, workflow_label,
       first_seen_at, last_attempt_at, depth, outcome)
      SELECT 'filler-' || n, 'd1_profile', 'https://app.example.com', '/accounts/:id',
        'filler-' || n, 'Filler ' || n, '2026-01-02T00:00:00.000Z', '2026-01-02T00:00:00.000Z',
        'observed', 'healthy' FROM fillers`).bind(SURFACE_SCOPE_CAPACITY - outstanding.knownSurfaceCount - 1).run();
    const outcomes = await Promise.all([record("d1_second", [entry("last-slot-a")]), record("d1_second", [entry("last-slot-b")])]);
    const results = outcomes.map((result) => result.structuredContent as { recorded: number; rejected: unknown[] });
    assert.equal(results.reduce((sum, result) => sum + result.recorded, 0), 1);
    assert.equal(results.reduce((sum, result) => sum + result.rejected.length, 0), 1);
    const fullScope = (await read()).structuredContent as { knownSurfaceCount: number; capacity: number };
    assert.equal(fullScope.knownSurfaceCount, SURFACE_SCOPE_CAPACITY);
    assert.equal(fullScope.capacity, SURFACE_SCOPE_CAPACITY);
    const mixed = (await record("d1_second", [entry("overflow"), entry("unfinished", "verified")])).structuredContent as { recorded: number; rejected: unknown[] };
    assert.equal(mixed.recorded, 1);
    assert.equal(mixed.rejected.length, 1);
    console.log("Persistent local D1: two-session MCP rotation, concurrent capacity, and independent acceptance passed");
  } finally {
    await client.close();
    await server.close();
  }
  await proxy.dispose();
  proxy = await getPlatformProxy<{ DB: D1Database }>(platformOptions);
  const retained = await proxy.env.DB.prepare("SELECT COUNT(*) AS count FROM surface_coverage_state").first<{ count: number }>();
  assert.equal(retained?.count, SURFACE_SCOPE_CAPACITY, "coverage survives a local D1 runtime restart");
  const retainedFollowUp = await proxy.env.DB.prepare(`SELECT follow_up, follow_up_version FROM surface_coverage_state
    WHERE workflow_key = 'restore-owner'`).first<{ follow_up: string; follow_up_version: number }>();
  assert.equal(JSON.parse(retainedFollowUp!.follow_up).status, "blocked");
  assert.equal(retainedFollowUp?.follow_up_version, 2, "concurrent follow-up state survives a local D1 runtime restart");
} finally {
  await proxy.dispose();
  await rm(directory, { recursive: true, force: true });
}
