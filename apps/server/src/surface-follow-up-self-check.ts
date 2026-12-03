import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createBugsprayMcpServer } from "./mcp.js";
import { createWorkerMcpApiRequest } from "./worker-app.js";
import { createSqliteD1 } from "./sqlite-d1-self-check.js";
import type { BugsprayBindings } from "./cloudflare-storage.js";
import type { readSurfaceCoverage, recordSurfaceCoverage } from "./surface-coverage.js";

const migrations = new URL("../../../migrations/", import.meta.url);
type Coverage = Awaited<ReturnType<typeof readSurfaceCoverage>>;
type Saved = Awaited<ReturnType<typeof recordSurfaceCoverage>>;
const coverageTools = ["get_surface_coverage", "record_surface_coverage", "forget_surface_coverage"];

async function fixture(t: TestContext, beforeFollowUps = false) {
  const database = new DatabaseSync(":memory:");
  t.after(() => database.close());
  database.exec("PRAGMA foreign_keys = ON");
  for (const file of (await readdir(migrations)).filter((name) => name.endsWith(".sql")).sort()) {
    if (beforeFollowUps && file === "0069_surface_follow_ups.sql") break;
    database.exec(await readFile(new URL(file, migrations), "utf8"));
  }
  for (const profile of ["primary", "other"]) {
    database.prepare(`INSERT INTO auth_profiles
      (id,name,login_url,verify_url,status,preview_origin_patterns,created_at,updated_at)
      VALUES (?,?,'https://app.example.com/login','https://app.example.com/','ready',
        '["https://pr-12.next.example.com"]','2026-01-01','2026-01-01')`).run(profile, profile);
  }
  for (const [id, profile, origin, time] of [
    ["first", "primary", "https://app.example.com", "2026-01-02T00:00:00.000Z"],
    ["later", "primary", "https://app.example.com", "2026-02-02T00:00:00.000Z"],
    ["preview", "primary", "https://pr-12.next.example.com", "2026-02-02T00:00:00.000Z"],
    ["other", "other", "https://app.example.com", "2026-02-02T00:00:00.000Z"]
  ]) {
    database.prepare(`INSERT INTO discovery_sessions
      (id,auth_profile_id,status,token_hash,token_expires_at,created_at,started_at,last_active_at,
       idle_expires_at,hard_expires_at,finished_at,application_origin)
      VALUES (?,?,'finished','fixture','2027-01-01','2026-01-01','2026-01-01',?,
        '2027-01-01','2027-01-01',?,?)`).run(id, profile, time, time, origin);
  }
  const bindings = { DB: createSqliteD1(database), BUGSPRAY_ADMIN_PASSWORD: "fixture-only-password",
    BUGSPRAY_TENANT_ID: "follow-up-fixture", BUGSPRAY_TENANT_NAME: "Follow-up check",
    BUGSPRAY_DATA_KEY: Buffer.alloc(32).toString("base64url"),
    QA_SUITE_TOKEN: "fixture-only-token-at-least-32-characters", QA_SUITE_PUBLIC_URL: "https://coverage.example.com"
  } as unknown as BugsprayBindings;
  const api = createWorkerMcpApiRequest(bindings);
  const record = (entries: unknown[], sessionId = "first") => api("/surface-coverage", {
    method: "POST", body: JSON.stringify({ sessionId, entries })
  }) as Promise<Saved>;
  const read = (parameters: Record<string, string> = {}) => api(`/surface-coverage?${new URLSearchParams({
    profileId: "primary", ...parameters
  })}`) as Promise<Coverage>;
  return { database, api, record, read, bindings };
}

const followUp = (overrides = {}) => ({ expectedVersion: 0, kind: "restoration", status: "open",
  owner: "accounts-sweep", nextStep: "Restore the original CRM owner field and verify after reload.", ...overrides });
const entry = (workflowKey: string, overrides = {}) => ({ route: "/accounts/123", workflowKey,
  workflowLabel: workflowKey, depth: "exercised", outcome: "inconclusive", ...overrides });

await test("reject incomplete follow-ups and unverified resolutions", async (t) => {
  const f = await fixture(t);
  for (const invalid of [
    { nextStep: undefined }, { owner: " " }, { status: "blocked" },
    { status: "resolved", resolution: "Restored after reload." }, { expectedVersion: -1 }
  ]) await assert.rejects(() => f.record([entry("restore-owner", { followUp: followUp(invalid) })]), /require|verified|small|>=|at least/i);
  await assert.rejects(() => f.record([entry("restore-owner", { depth: "verified", outcome: "finding",
    followUp: followUp({ status: "resolved", resolution: "A finding was published but the setting is still changed." }) })]), /original state was restored/);
  assert.equal((await f.read()).knownSurfaceCount, 0);
});

await test("ordinary healthy checkpoints retain unresolved work and its revision", async (t) => {
  const f = await fixture(t);
  await f.record([entry("restore-owner", { followUp: followUp() })]);
  await f.record([entry("restore-owner", { depth: "verified", outcome: "healthy", notes: "A separate preview check passed." })], "later");
  const state = await f.read();
  assert.equal(state.followUpCount, 1);
  assert.equal(state.followUps[0].outcome, "healthy");
  assert.equal(state.followUps[0].followUp?.status, "open");
  assert.equal(state.followUps[0].followUp?.version, 1);
  assert.equal(state.followUps[0].followUp?.nextStep, followUp().nextStep);
});

await test("restorations precede investigations while routine coverage retains a slot", async (t) => {
  const f = await fixture(t);
  await f.record([entry("metric-discrepancy", { followUp: followUp({ kind: "investigation" }) }),
    entry("routine-check", { depth: "verified", outcome: "healthy" }), entry("routine-gap")]);
  await f.record([entry("restore-owner", { followUp: followUp() })], "later");
  const state = await f.read({ limit: "4" });
  assert.deepEqual(state.followUps.map((row) => row.workflowKey), ["restore-owner", "metric-discrepancy"]);
  assert.deepEqual(state.nextTargets.map((row) => row.reason), ["follow_up", "follow_up", "coverage_gap", "recheck"]);
});

await test("follow-ups remain visible outside route and search filters", async (t) => {
  const f = await fixture(t);
  await f.record([entry("restore-owner", { followUp: followUp() })]);
  const state = await f.read({ routePrefix: "/kpis", query: "unrelated" });
  assert.equal(state.knownSurfaceCount, 0);
  assert.deepEqual(state.nextTargets, []);
  assert.equal(state.followUpCount, 1);
  assert.equal(state.followUps[0].workflowKey, "restore-owner");
});

await test("owner selection scopes outstanding follow-ups without changing coverage identity", async (t) => {
  const f = await fixture(t);
  await f.record([entry("restore-owner", { followUp: followUp() }),
    entry("metric-discrepancy", { followUp: followUp({ owner: "kpi-sweep", kind: "investigation" }) })]);
  const state = await f.read({ followUpOwner: "kpi-sweep" });
  assert.equal(state.knownSurfaceCount, 2);
  assert.equal(state.followUpCount, 1);
  assert.equal(state.followUps[0].workflowKey, "metric-discrepancy");
  assert.deepEqual(state.nextTargets.map((row) => row.workflowKey), ["metric-discrepancy"]);
});

await test("explicit verified closure retains the resolution and leaves the follow-up queue", async (t) => {
  const f = await fixture(t);
  await f.record([entry("restore-owner", { followUp: followUp() })]);
  await f.record([entry("restore-owner", { depth: "verified", outcome: "healthy", followUp: followUp({
    expectedVersion: 1, status: "resolved", resolution: "CRM owner field restored and verified after fresh navigation."
  }) })], "later");
  const state = await f.read();
  assert.equal(state.followUpCount, 0);
  assert.equal(state.recent[0].followUp?.status, "resolved");
  assert.equal(state.recent[0].followUp?.version, 2);
  assert.match(String(state.recent[0].followUp?.resolution), /verified after fresh navigation/);
});

await test("interleaved stale updates cannot overwrite a newer blocker; independent entries save", async (t) => {
  const f = await fixture(t);
  await f.record([entry("restore-owner", { followUp: followUp() })]);
  const seenByBothRuns = (await f.read()).followUps[0].followUp!.version;
  await f.record([entry("restore-owner", { followUp: followUp({ expectedVersion: seenByBothRuns,
    status: "blocked", blocker: "Salesforce sync keeps ownership read-only." }) })], "later");
  const stale = await f.record([entry("restore-owner", { depth: "verified", outcome: "healthy",
    followUp: followUp({ expectedVersion: seenByBothRuns, status: "resolved", resolution: "Old observation." }) }),
    entry("independent-check", { depth: "verified", outcome: "healthy" })], "later");
  assert.equal(stale.recorded, 1);
  assert.deepEqual(stale.rejected, [{ route: "/accounts/:id", workflowKey: "restore-owner", reason: "follow_up_conflict", currentVersion: 2 }]);
  const state = await f.read();
  assert.equal(state.followUps[0].followUp?.status, "blocked");
  assert.equal(state.knownSurfaceCount, 2);
});

await test("old browser evidence cannot close a follow-up after a newer checkpoint", async (t) => {
  const f = await fixture(t);
  await f.record([entry("restore-owner", { followUp: followUp() })]);
  await f.record([entry("restore-owner")], "later");
  const stale = await f.record([entry("restore-owner", { depth: "verified", outcome: "healthy",
    followUp: followUp({ expectedVersion: 1, status: "resolved", resolution: "Stale restored state." }) })]);
  assert.equal(stale.recorded, 0);
  assert.equal(stale.rejected[0].reason, "follow_up_conflict");
  assert.equal((await f.read()).followUpCount, 1);
});

await test("unresolved restoration cannot be downgraded into a closed investigation", async (t) => {
  const f = await fixture(t);
  await f.record([entry("restore-owner", { followUp: followUp() })]);
  const result = await f.record([entry("restore-owner", { depth: "verified", outcome: "finding",
    followUp: followUp({ expectedVersion: 1, kind: "investigation", status: "resolved",
      resolution: "Reported a finding while the setting remains changed." }) })], "later");
  assert.equal(result.recorded, 0);
  assert.equal(result.rejected[0].reason, "follow_up_conflict");
  const pending = (await f.read()).followUps[0].followUp;
  assert.equal(pending?.kind, "restoration");
  assert.equal(pending?.status, "open");
});

await test("duplicate canonical identities cannot silently discard a follow-up within a batch", async (t) => {
  const f = await fixture(t);
  await assert.rejects(() => f.record([entry("restore-owner", { followUp: followUp() }),
    entry("restore-owner", { route: "/accounts/456" })]), /only once per batch/);
  assert.equal((await f.read()).knownSurfaceCount, 0);
});

await test("forgetting metadata cannot erase unresolved cleanup", async (t) => {
  const f = await fixture(t);
  await f.record([entry("restore-owner", { followUp: followUp() })]);
  const id = (await f.read()).followUps[0].id;
  const result = await f.api("/surface-coverage", { method: "DELETE", body: JSON.stringify({ profileId: "primary", ids: [id] }) });
  assert.deepEqual((result as { rejected: unknown[] }).rejected, [{ id, reason: "unresolved_follow_up" }]);
  assert.equal((await f.read()).followUpCount, 1);
});

await test("follow-ups remain isolated by profile and application origin", async (t) => {
  const f = await fixture(t);
  await f.record([entry("foreign-owner", { followUp: followUp() })], "other");
  await f.record([entry("preview-owner", { followUp: followUp() })], "preview");
  assert.equal((await f.read()).followUpCount, 0);
  assert.equal((await f.read({ profileId: "other" })).followUps[0].workflowKey, "foreign-owner");
  assert.equal((await f.read({ applicationUrl: "https://pr-12.next.example.com" })).followUps[0].workflowKey, "preview-owner");
});

await test("the migration preserves existing coverage and exposes follow-ups through MCP", async (t) => {
  const f = await fixture(t, true);
  f.database.prepare(`INSERT INTO surface_coverage_state
    (id,auth_profile_id,application_origin,route,workflow_key,workflow_label,first_seen_at,last_attempt_at,depth,outcome,notes)
    VALUES ('existing','primary','https://app.example.com','/accounts/:id','restore-owner','Restore owner',
      '2026-01-01','2026-01-02','exercised','inconclusive','Original unresolved restoration notes.')`).run();
  f.database.exec(await readFile(new URL("0069_surface_follow_ups.sql", migrations), "utf8"));
  assert.equal((await f.read()).recent[0].notes, "Original unresolved restoration notes.");
  const server = createBugsprayMcpServer({ authenticatedDiscovery: true, apiRequest: f.api, apiToken: "", artifactMode: "inline" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "follow-up-check", version: "1.0.0" });
  t.after(async () => { await client.close(); await server.close(); });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const saved = await client.callTool({ name: "record_surface_coverage", arguments: { sessionId: "later",
    entries: [entry("restore-owner", { followUp: followUp() })] } });
  assert.equal((saved.structuredContent as Saved).recorded, 1);
  const result = await client.callTool({ name: "get_surface_coverage", arguments: { profileId: "primary", followUpOwner: "accounts-sweep" } });
  assert.equal((result.structuredContent as Coverage).followUpCount, 1);
});

await test("server map-off omits tools, guidance and automatic fetches while discovery remains available", async (t) => {
  const f = await fixture(t);
  let failSettings = false;
  const requests: string[] = [];
  const server = createBugsprayMcpServer({ authenticatedDiscovery: true, surfaceCoverageEnabled: false,
    artifactMode: "inline", apiToken: "", apiRequest: async (pathname, init) => {
      requests.push(pathname);
      if (failSettings && pathname === "/settings") throw new Error("Fixture settings unavailable");
      return f.api(pathname, init);
    } });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "map-off-check", version: "1" });
  t.after(async () => { await client.close(); await server.close(); });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const names = (await client.listTools()).tools.map(tool => tool.name);
  for (const name of coverageTools) assert.ok(!names.includes(name), name);
  for (const name of ["start_authenticated_discovery", "browser_click", "stop_discovery_session",
    "submit_finding", "retry_repro_validation"]) assert.ok(names.includes(name), name);
  for (const arguments_ of [{}, { profileId: "primary" }]) {
    const guide = await client.callTool({ name: "get_reporting_guide", arguments: arguments_ });
    assert.equal(guide.isError, undefined);
    assert.equal((guide.structuredContent as Record<string, unknown>).surfaceCoverage, undefined);
    assert.doesNotMatch(JSON.stringify(guide.structuredContent), /get_surface_coverage|record_surface_coverage|followUpOwner/);
    assert.match(JSON.stringify(guide.structuredContent), /validation drafts/);
  }
  const profiles = await client.callTool({ name: "list_auth_profiles", arguments: {} });
  assert.equal((profiles.structuredContent as { authProfiles: unknown[] }).authProfiles.length, 2);
  failSettings = true;
  const fallback = await client.callTool({ name: "get_reporting_guide", arguments: { profileId: "primary" } });
  assert.doesNotMatch(JSON.stringify(fallback.structuredContent), /surfaceCoverage|get_surface_coverage|followUpOwner/);
  assert.match(JSON.stringify(fallback.structuredContent), /Fixture settings unavailable/);
  assert.ok(!requests.some(pathname => pathname.startsWith("/surface-coverage")));
});

await test("disabled coverage API rejects stale reads and writes; re-enabling retains the exact map", async (t) => {
  const f = await fixture(t);
  await f.record([entry("restore-owner", { followUp: followUp() })]);
  const before = await f.read();
  const disabled = createWorkerMcpApiRequest({ ...f.bindings, BUGSPRAY_ENABLE_SURFACE_COVERAGE: "0" });
  for (const [path, init] of [
    ["/surface-coverage?profileId=primary", undefined],
    ["/surface-coverage", { method: "POST", body: JSON.stringify({ sessionId: "later", entries: [entry("new-check")] }) }],
    ["/surface-coverage", { method: "DELETE", body: JSON.stringify({ profileId: "primary", ids: [before.recent[0].id] }) }]
  ] as const) {
    await assert.rejects(() => disabled(path, init), (error: unknown) =>
      (error as { status: number }).status === 404 && /Surface coverage is disabled/.test(String(error)));
  }
  const enabled = createWorkerMcpApiRequest({ ...f.bindings, BUGSPRAY_ENABLE_SURFACE_COVERAGE: "1" });
  assert.deepEqual(await enabled("/surface-coverage?profileId=primary"), before);
});
