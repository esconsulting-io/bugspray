import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { createSqliteD1 } from "./sqlite-d1-self-check.js";
import { createWorkerMcpApiRequest } from "./worker-app.js";
import type { BugsprayBindings } from "./cloudflare-storage.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createBugsprayMcpServer } from "./mcp.js";
import { importLegacySurfaceCoverage } from "./surface-coverage-import.js";
import { SURFACE_SCOPE_CAPACITY } from "./surface-coverage.js";

const rootDir = path.resolve(import.meta.dirname, "../../..");
const database = new DatabaseSync(":memory:");
database.exec("PRAGMA foreign_keys = ON");
for (const file of (await readdir(path.join(rootDir, "migrations"))).filter((name) => name.endsWith(".sql")).sort()) {
  database.exec(await readFile(path.join(rootDir, "migrations", file), "utf8"));
}
database.prepare(`INSERT INTO auth_profiles
  (id, name, login_url, verify_url, status, preview_origin_patterns, created_at, updated_at)
  VALUES ('coverage_profile', 'Coverage checks', 'https://app.example.com/login',
    'https://app.example.com/', 'ready', '["https://pr-12.next.example.com"]', '2026-01-01', '2026-01-01')`).run();

function seedSession(id: string, finishedAt: string, origin = "https://app.example.com", started = true) {
  database.prepare(`INSERT INTO discovery_sessions
    (id, auth_profile_id, status, token_hash, token_expires_at, created_at, started_at, last_active_at,
     idle_expires_at, hard_expires_at, finished_at, application_origin)
    VALUES (?, 'coverage_profile', 'finished', 'fixture', '2027-01-01', '2026-01-01', ?, ?,
      '2027-01-01', '2027-01-01', ?, ?)`)
    .run(id, started ? "2026-01-01T00:00:00.000Z" : null, finishedAt, finishedAt, origin);
}
const firstRunAt = "2026-01-02T00:00:00.000Z";
const secondRunAt = "2026-02-02T00:00:00.000Z";
seedSession("coverage_first", firstRunAt);
seedSession("coverage_second", secondRunAt);
seedSession("coverage_preview", firstRunAt, "https://pr-12.next.example.com");
seedSession("coverage_never_started", firstRunAt, "https://app.example.com", false);
const bindings = {
  DB: createSqliteD1(database), BUGSPRAY_ADMIN_PASSWORD: "fixture-only-password",
  BUGSPRAY_DATA_KEY: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
  BUGSPRAY_TENANT_ID: "coverage-fixture", BUGSPRAY_TENANT_NAME: "Coverage fixture",
  QA_SUITE_PUBLIC_URL: "https://coverage.bugspray.example",
  QA_SUITE_TOKEN: "fixture-only-token-at-least-32-characters"
} as unknown as BugsprayBindings;
const api = createWorkerMcpApiRequest(bindings);
const read = (suffix = "") => api(`/surface-coverage?profileId=coverage_profile${suffix}`) as Promise<{
  scope: { applicationOrigin: string }; knownSurfaceCount: number;
  recent: Array<{ id: string; route: string; workflowKey: string; workflowLabel: string;
    depth: string; lastAttemptAt: string; lastVerifiedAt: string | null }>;
  nextTargets: Array<{ workflowKey: string; reason: string }>;
}>;
const record = (sessionId: string, entries: unknown[]) => api("/surface-coverage", {
  method: "POST", body: JSON.stringify({ sessionId, entries })
}) as Promise<{ recorded: number; rejected: Array<{ workflowKey: string; reason: string }> }>;
const entry = (workflowKey: string, depth = "observed", outcome = "healthy", route = "/accounts/123") => ({
  route, workflowKey, workflowLabel: workflowKey, depth, outcome
});

const empty = await read();
assert.equal(empty.knownSurfaceCount, 0);
await assert.rejects(() => api("/surface-coverage"), /profileId/i);
await assert.rejects(() => read("&applicationUrl=https://unapproved.example.com"), /preview origin/i);
await assert.rejects(() => record("coverage_never_started", [entry("not-started")]), /started/i);

assert.equal((await record("coverage_first", [entry("filter-accounts", "verified"),
  entry("filter-accounts", "observed", "healthy", "/accounts/456")])).recorded, 1);
await record("coverage_first", [entry("review-account", "observed", "blocked", "/accounts/456")]);
const firstState = await read();
assert.equal(firstState.knownSurfaceCount, 2);
assert.equal(firstState.recent.find((surface) => surface.workflowKey === "filter-accounts")?.route, "/accounts/:id");
assert.deepEqual(new Set(firstState.nextTargets.map((target) => target.reason)), new Set(["coverage_gap", "recheck"]));

// A later shallow visit changes attempt recency, without inventing a new verification.
await record("coverage_second", [{ ...entry("filter-accounts"), workflowLabel: "Choose account filters" }]);
let filterState = (await read()).recent.find((surface) => surface.workflowKey === "filter-accounts")!;
assert.equal(filterState.lastAttemptAt, secondRunAt);
assert.equal(filterState.lastVerifiedAt, firstRunAt);
assert.equal(filterState.workflowLabel, "Choose account filters");
assert.equal((await read()).nextTargets.find((target) => target.workflowKey === "filter-accounts")?.reason, "recheck",
  "a shallow visit cannot move a previously verified workflow out of verification-based rotation");
await record("coverage_first", [entry("filter-accounts", "verified")]);
filterState = (await read()).recent.find((surface) => surface.workflowKey === "filter-accounts")!;
assert.equal(filterState.lastAttemptAt, secondRunAt);
assert.equal(filterState.depth, "observed");
assert.equal(filterState.workflowLabel, "Choose account filters");
assert.equal((await read()).knownSurfaceCount, 2);
assert.equal((await read("&query=FILTERS")).knownSurfaceCount, 1);
assert.equal((await read("&query=%25")).knownSurfaceCount, 0, "query treats SQL wildcards literally");
assert.equal((await read("&routePrefix=/account")).knownSurfaceCount, 0, "route prefixes respect segment boundaries");
assert.equal((await read("&routePrefix=/")).knownSurfaceCount, 2, "root prefix includes the whole selected environment");
assert.equal((await read("&routePrefix=/accounts&query=filter")).recent[0].workflowKey, "filter-accounts");

await record("coverage_preview", [entry("preview-only", "verified")]);
assert.equal((await read()).knownSurfaceCount, 2);
const preview = await read("&applicationUrl=https://pr-12.next.example.com/");
assert.equal(preview.knownSurfaceCount, 1);
assert.equal(preview.scope.applicationOrigin, "https://pr-12.next.example.com");

await record("coverage_first", [entry("old-verification", "verified", "healthy", "/reports")]);
await record("coverage_second", Array.from({ length: 20 }, (_, index) => entry(`blocked-${index}`, "observed", "blocked")));
assert.ok((await read()).nextTargets.some((target) => target.workflowKey === "old-verification"));
await record("coverage_second", [entry("filter-accounts", "exercised", "blocked")]);
assert.equal((await read()).nextTargets.find((target) => target.reason === "recheck")?.workflowKey, "old-verification",
  "a recently blocked recheck gives older verified workflows their turn");
const forgottenId = (await read("&limit=100")).recent.find((surface) => surface.workflowKey === "filter-accounts")!.id;
const forgotten = await api("/surface-coverage", { method: "DELETE", body: JSON.stringify({
  profileId: "coverage_profile", ids: [forgottenId]
}) }) as { forgotten: number };
assert.equal(forgotten.forgotten, 1);
assert.equal((await read()).recent.some((surface) => surface.id === forgottenId), false);
assert.equal((await read("&applicationUrl=https://pr-12.next.example.com")).knownSurfaceCount, 1);

// Capacity is per environment; a rejected new entry cannot roll back a valid update.
database.prepare("DELETE FROM surface_coverage_state WHERE application_origin = ?").run("https://app.example.com");
for (let batch = 0; batch < 10; batch++) {
  await record("coverage_first", Array.from({ length: 50 }, (_, index) => entry(`capacity-${batch * 50 + index}`)));
}
const beyondOldCapacity = await record("coverage_second", [entry("capacity-500", "verified")]);
assert.equal(beyondOldCapacity.recorded, 1, "a scope containing 500 workflows must accept new coverage");
assert.deepEqual(beyondOldCapacity.rejected, []);
assert.equal((await read()).knownSurfaceCount, 501);
for (let offset = 501; offset < SURFACE_SCOPE_CAPACITY; offset += 50) {
  await record("coverage_first", Array.from({ length: Math.min(50, SURFACE_SCOPE_CAPACITY - offset) },
    (_, index) => entry(`capacity-${offset + index}`)));
}
const capacity = await record("coverage_second", [entry("new-overflow"), entry("capacity-0", "verified")]);
assert.equal(capacity.recorded, 1);
assert.deepEqual(capacity.rejected, [{ route: "/accounts/:id", workflowKey: "new-overflow", reason: "scope_capacity" }]);
assert.equal((await read()).knownSurfaceCount, SURFACE_SCOPE_CAPACITY);
assert.equal((await read()).recent.find((surface) => surface.workflowKey === "capacity-0")?.lastVerifiedAt, secondRunAt);
assert.equal((await read("&applicationUrl=https://pr-12.next.example.com")).knownSurfaceCount, 1);
const db = bindings.DB;
assert.deepEqual(await importLegacySurfaceCoverage(db, { apply: false }), { sourceRows: 0, surfaces: 0, applied: false });
database.exec(`CREATE TABLE surface_coverage (
  id TEXT PRIMARY KEY, auth_profile_id TEXT, application_origin TEXT, route TEXT, workflow TEXT,
  depth TEXT, outcome TEXT, finding_ids TEXT, notes TEXT, covered_at TEXT, discovery_session_id TEXT
)`);
const legacyInsert = database.prepare(`INSERT INTO surface_coverage VALUES
  (?, 'coverage_profile', ?, ?, ?, ?, 'healthy', '[]', NULL, ?, 'coverage_preview')`);
for (let index = 0; index < 50; index++) legacyInsert.run(`legacy-${index}`, "https://pr-12.next.example.com",
  `/accounts/${1000 + index}`, "Review legacy account", index === 0 ? "verified" : "observed",
  index === 0 ? "2026-01-01T00:00:00.000Z" : firstRunAt);
assert.deepEqual(await importLegacySurfaceCoverage(db, { apply: false }), { sourceRows: 50, surfaces: 1, applied: false });
assert.equal((await read("&applicationUrl=https://pr-12.next.example.com")).knownSurfaceCount, 1);
await importLegacySurfaceCoverage(db, { apply: true });
await importLegacySurfaceCoverage(db, { apply: true });
const imported = (await read("&applicationUrl=https://pr-12.next.example.com")).recent
  .find((surface) => surface.workflowLabel === "Review legacy account")!;
assert.equal(imported.route, "/accounts/:id");
assert.equal(imported.lastAttemptAt, firstRunAt);
assert.equal(imported.lastVerifiedAt, "2026-01-01T00:00:00.000Z");
assert.equal((await read("&applicationUrl=https://pr-12.next.example.com")).knownSurfaceCount, 2);
assert.equal(database.prepare("SELECT COUNT(*) AS count FROM surface_coverage").get()?.count, 50);
for (let index = 0; index <= SURFACE_SCOPE_CAPACITY; index++) legacyInsert.run(`overflow-${index}`, "https://app.example.com",
  "/accounts", `Overflow workflow ${index}`, "observed", firstRunAt);
await assert.rejects(() => importLegacySurfaceCoverage(db, { apply: true }), /capacity.*refused/i);
assert.equal((await read()).knownSurfaceCount, SURFACE_SCOPE_CAPACITY);
assert.equal((await read("&applicationUrl=https://pr-12.next.example.com")).knownSurfaceCount, 2);
const readOnlyApi = createWorkerMcpApiRequest(bindings, undefined, "read_only");
await assert.rejects(() => readOnlyApi("/surface-coverage", {
  method: "POST", body: JSON.stringify({ sessionId: "coverage_first", entries: [entry("denied")] })
}), /cannot perform POST/);
await assert.rejects(() => readOnlyApi("/surface-coverage", {
  method: "DELETE", body: JSON.stringify({ profileId: "coverage_profile", ids: ["surface_missing"] })
}), /cannot perform DELETE/);
const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
let coverageUnavailable = false;
const server = createBugsprayMcpServer({ authenticatedDiscovery: true, artifactMode: "inline", apiToken: "",
  apiRequest: async (pathname, init) => {
    if (pathname === "/settings") return { reportMissingFeatures: false };
    if (pathname === "/findings/schema") return {};
    if (pathname.startsWith("/findings?")) return { findings: [] };
    if (coverageUnavailable && pathname.startsWith("/surface-coverage")) throw new Error("Coverage fixture unavailable");
    return api(pathname, init);
  }
});
const client = new Client({ name: "coverage-contract-check", version: "1.0.0" });
await server.connect(serverTransport);
await client.connect(clientTransport);
try {
  const toolNames = (await client.listTools()).tools.map((tool) => tool.name);
  for (const name of ["get_surface_coverage", "record_surface_coverage", "forget_surface_coverage"]) {
    assert.ok(toolNames.includes(name), `${name} must be available through hosted MCP`);
  }
  const result = await client.callTool({ name: "get_surface_coverage", arguments: { profileId: "coverage_profile" } });
  const fullScope = result.structuredContent as { knownSurfaceCount: number; capacity: number };
  assert.equal(fullScope.knownSurfaceCount, SURFACE_SCOPE_CAPACITY);
  assert.equal(fullScope.capacity, SURFACE_SCOPE_CAPACITY);
  const guide = await client.callTool({ name: "get_reporting_guide", arguments: { profileId: "coverage_profile" } });
  assert.match(JSON.stringify(guide.structuredContent), /surfaceCoverage/);
  coverageUnavailable = true;
  const degradedGuide = await client.callTool({ name: "get_reporting_guide", arguments: { profileId: "coverage_profile" } });
  assert.match(JSON.stringify(degradedGuide.structuredContent), /Coverage fixture unavailable/);
  assert.doesNotMatch(JSON.stringify(degradedGuide.structuredContent), /connectionError/);
} finally {
  await client.close();
  await server.close();
}
database.close();
console.log("surface coverage self-check passed");
