import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import type { FindingListResponse } from "../../shared/types.js";

/** Exercise both HTTP implementations with the same isolated date/filter fixtures. */
export async function assertLookbackFilters(
  database: DatabaseSync,
  query: (params: URLSearchParams) => Promise<FindingListResponse>
) {
  const insert = database.prepare(`INSERT INTO findings
    (id, title, description, severity, status, tags, repro_steps, created_at, updated_at)
    VALUES (?, 'Lookback filter sample', '', 5, ?, '["lookback"]', '[]', ?, ?)`);
  const ages = [3, 20, 60, 250, 800];
  for (const [index, days] of ages.entries()) {
    insert.run(`finding_lookback_${index}`, index === 2 ? "fixed" : "open",
      new Date(Date.now() - days * 86_400_000).toISOString(), new Date().toISOString());
  }
  try {
    for (const [quantity, unit, count] of [[1, "week", 1], [5, "week", 2], [1, "month", 2], [6, "month", 3], [1, "year", 4]] as const) {
      const result = await query(new URLSearchParams({
        q: "Lookback filter sample", lookbackQuantity: String(quantity), lookbackUnit: unit, page: "99"
      }));
      assert.deepEqual(result.findings.map(({ id }) => id), ages.slice(0, count).map((_, index) => `finding_lookback_${index}`));
      assert.equal(result.pagination?.total, count);
      assert.equal(result.pagination?.page, 1);
    }
    const combined = await query(new URLSearchParams({
      lookbackQuantity: "6", lookbackUnit: "month", status: "fixed", includeTag: "lookback", severityLevel: "Medium", page: "1"
    }));
    assert.deepEqual(combined.findings.map(({ id }) => id), ["finding_lookback_2"]);
    assert.equal(combined.pagination?.total, 1);
    const allDates = await query(new URLSearchParams({ q: "Lookback filter sample", page: "1" }));
    assert.equal(allDates.pagination?.total, ages.length);
    for (const params of [
      "lookbackQuantity=0&lookbackUnit=week", "lookbackQuantity=-1&lookbackUnit=week",
      "lookbackQuantity=1.5&lookbackUnit=week", "lookbackQuantity=1&lookbackUnit=decade",
      "lookbackQuantity=1", "lookbackUnit=week", "lookbackQuantity=9007199254740991&lookbackUnit=year"
    ]) await assert.rejects(() => query(new URLSearchParams(params)), /lookback|400/i);
  } finally {
    database.prepare("DELETE FROM findings WHERE title = 'Lookback filter sample'").run();
  }
}
