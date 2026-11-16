import assert from "node:assert/strict";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { MERGE_RISK_ROUTE_IMPACT_BYTES, NOT_ANALYZED_CLASSIFICATION, readMergeRiskRouteImpact } from "./merge-risk-route-impact.js";
import { PLANNING_ROUTE_IMPACT_BYTES, readStoredSuiteImpact } from "./suite-planning-impact.js";
import type { SuiteRegistryStore } from "./suite-registry-store.js";

// The stored route impact is read with the gate's own bounded SQL, against a real SQLite pr_runs table.
const database = new DatabaseSync(":memory:");
database.exec(`CREATE TABLE pr_runs (id TEXT PRIMARY KEY, repository_id INTEGER NOT NULL, repository TEXT NOT NULL, pull_request_number INTEGER NOT NULL,
  head_sha TEXT NOT NULL, impacted_routes TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`);
const store: SuiteRegistryStore = {
  all: async (sql, values) => database.prepare(sql).all(...(values as SQLInputValue[])) as Record<string, unknown>[],
  batch: async () => { throw new Error("read only"); }
};
const head = "a".repeat(40), target = { repositoryId: 7, repository: "SynclyUS/snc-spa", pr: 42, head };
let row = 0;
const insert = (payload: string | null, overrides: Partial<{ repository_id: number; repository: string; pull_request_number: number; head_sha: string }> = {}) => {
  const created = `2026-11-10T10:${String(row).padStart(2, "0")}:00Z`;
  database.prepare("INSERT INTO pr_runs VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(`run-${++row}`, overrides.repository_id ?? 7, overrides.repository ?? "SynclyUS/snc-spa",
    overrides.pull_request_number ?? 42, overrides.head_sha ?? head, payload, created, created);
};
const files = ["src/pages/export.tsx", "src/pages/import.tsx", "src/new.tsx"];
const analysis = { coverage: "partial", routePaths: ["/export"], impactedRoutes: [], warnings: [], changedFiles: files.slice(0, 2),
  uncoveredChanges: [{ file: "src/pages/import.tsx", classification: "source", reason: "no route reaches it" }] };

const warnings: unknown[][] = [], warn = console.warn;
console.warn = (...args: unknown[]) => { warnings.push(args); };
try {
  // Nothing stored for this exact repository, PR and head is missing.
  insert(JSON.stringify(analysis), { head_sha: "b".repeat(40) });
  insert(JSON.stringify(analysis), { repository_id: 8 });
  insert(JSON.stringify(analysis), { pull_request_number: 43 });
  insert(null);
  assert.deepEqual(await readMergeRiskRouteImpact(store, target, files), { status: "missing" }, "another head, repository id or PR, or a run without impact, is not this head's analysis");

  // The newest row for the head is parsed; a changed file it never analyzed counts as uncovered.
  insert(JSON.stringify({ ...analysis, uncoveredChanges: [] }));
  insert(JSON.stringify(analysis));
  assert.deepEqual(await readMergeRiskRouteImpact(store, { ...target, repository: "synclyus/SNC-SPA" }, files), { status: "used", routeImpact: { uncoveredChanges: [
    { file: "src/pages/import.tsx", classification: "source" },
    { file: "src/new.tsx", classification: NOT_ANALYZED_CLASSIFICATION }
  ] } }, "newest row wins, repository case is ignored, only file and classification are kept");

  // Invalid payloads fail closed and are logged with issue paths, not content.
  for (const [label, payload] of [
    ["unparseable JSON", "{\"uncoveredChanges\":"],
    ["an array", "[]"],
    ["no changedFiles", JSON.stringify({ uncoveredChanges: [] })],
    ["a non-string file", JSON.stringify({ ...analysis, uncoveredChanges: [{ file: 1, classification: "source" }] })],
    ["an empty classification", JSON.stringify({ ...analysis, uncoveredChanges: [{ file: "a.ts", classification: "" }] })]
  ] as const) {
    insert(payload);
    assert.deepEqual(await readMergeRiskRouteImpact(store, target, files), { status: "invalid" }, label);
  }
  assert.ok(warnings.every(([, detail]) => (detail as { kind: string }).kind === "merge_risk_route_impact_invalid"));
  assert.ok(!JSON.stringify(warnings).includes("src/pages"), "logs carry issue paths, never stored content");

  // A payload over the budget never leaves SQL; the planning reader keeps its smaller budget on the same query.
  const large = JSON.stringify({ ...analysis, warnings: ["w".repeat(MERGE_RISK_ROUTE_IMPACT_BYTES)] });
  insert(large);
  assert.deepEqual(await readMergeRiskRouteImpact(store, target, files), { status: "over_budget" });
  const planning = await readStoredSuiteImpact(store, 7, "synclyus/snc-spa", 42, head);
  assert.ok(planning.gaps.includes("existing_route_impact_budget_exhausted"));
  assert.match(planning.evidence[0].summary, new RegExp(`exceeds ${PLANNING_ROUTE_IMPACT_BYTES} bytes \\(${Buffer.byteLength(large)}\\)`));
  insert(JSON.stringify({ ...analysis, uncoveredChanges: [{ file: "src/x.tsx", classification: "hub-mediated" }] }));
  const small = await readStoredSuiteImpact(store, 7, "synclyus/snc-spa", 42, head);
  assert.deepEqual(small.gaps, ["existing_route_impact_base_unverified"]);
  assert.match(small.evidence[0].summary, /^Existing head-bound route impact run-\d+, updated .*; base commit unverified\.\n\{/);
  assert.deepEqual((await readStoredSuiteImpact(store, 7, "synclyus/snc-spa", 99, head)).gaps, ["existing_route_impact_unavailable"]);
} finally { console.warn = warn; database.close(); }
console.log("Merge risk route impact self-check passed: exact head binding, newest row, strict parse failing closed, unanalyzed files uncovered, SQL-side byte budget shared with planning");
