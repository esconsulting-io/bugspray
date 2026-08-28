import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { FINDING_SEVERITY_BUCKETS } from "../../shared/severity.js";

const severityFilterFixtures = FINDING_SEVERITY_BUCKETS.map((bucket) => ({
  id: `finding_severity_${bucket.level.toLowerCase()}`,
  level: bucket.level,
  severity: bucket.maxExclusive === null ? bucket.min : bucket.maxExclusive - 0.1
}));

export function seedSeverityFilterFindings(database: DatabaseSync) {
  const insert = database.prepare(`INSERT INTO findings
    (id, title, description, severity, status, repro_steps, created_at, updated_at)
    VALUES (?, 'Severity bucket sample', '', ?, 'open', '[]', '2026-01-01', '2026-01-01')`);
  for (const { id, severity } of severityFilterFixtures) insert.run(id, severity);
}

export async function assertSeverityFilters(
  query: (params: URLSearchParams) => Promise<{ findings: Array<{ id: string }> }>
) {
  for (const { id, level } of severityFilterFixtures) {
    const params = new URLSearchParams({ q: "Severity bucket sample", severityLevel: level });
    const bucket = await query(params);
    assert.deepEqual(bucket.findings.map(({ id: findingId }) => findingId), [id]);
  }
}
