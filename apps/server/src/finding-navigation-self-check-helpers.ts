import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import type { FindingDetail } from "../../shared/types.js";

export async function assertNextOpenFindingNavigation(
  database: DatabaseSync,
  getDetail: (identifier: string) => Promise<Pick<FindingDetail, "nextOpenFinding">>
) {
  const fixtures = [
    ["oldest", "01", "open", "not_required", null],
    ["nearest", "03", "open", "passed", null],
    ["nearest-tie", "03", "open", "not_required", null],
    ["pending", "04", "open", "pending", null],
    ["action-required", "04", "open", "action_required", null],
    ["platform-error", "04", "open", "platform_error", null],
    ["archived", "05", "open", "passed", "1900-01-09T00:00:00.000Z"],
    ["review", "06", "needs_review", "passed", null],
    ["progress", "06", "in_progress", "passed", null],
    ["dismissed", "06", "dismissed", "passed", null],
    ["duplicate", "06", "duplicate", "passed", null],
    ["fixed", "07", "fixed", "passed", null],
    ["current", "08", "open", "passed", null],
    ["same-date", "08", "open", "passed", null],
    ["newer", "10", "open", "passed", null]
  ] as const;
  const insert = database.prepare(`INSERT INTO findings
    (id, title, description, severity, status, repro_steps, created_at, updated_at, repro_validation_status, archived_at)
    VALUES (?, ?, '', 5, ?, '[]', ?, '2099-01-01T00:00:00.000Z', ?, ?)`);
  const targets = new Map<string, NonNullable<FindingDetail["nextOpenFinding"]>>();
  try {
    for (const [name, day, status, validation, archivedAt] of fixtures) {
      const id = `finding_navigation_${name}`;
      insert.run(id, name, status, `1900-01-${day}T00:00:00.000Z`, validation, archivedAt);
      const row = database.prepare("SELECT public_number FROM findings WHERE id = ?").get(id)!;
      targets.set(name, { publicNumber: Number(row.public_number), title: name });
    }
    const next = async (name: string) => (await getDetail(`finding_navigation_${name}`)).nextOpenFinding;
    assert.deepEqual(await next("current"), targets.get("nearest-tie"));
    assert.deepEqual((await getDetail(String(targets.get("current")!.publicNumber))).nextOpenFinding, targets.get("nearest-tie"));
    assert.deepEqual(await next("fixed"), targets.get("nearest-tie"), "current finding need not be open");
    assert.deepEqual(await next("nearest-tie"), targets.get("oldest"), "same timestamps are not strictly older");
    assert.equal(await next("oldest"), null, "do not wrap to newer findings");
    database.prepare("UPDATE findings SET status = 'fixed' WHERE id = ?").run("finding_navigation_nearest-tie");
    assert.deepEqual(await next("current"), targets.get("nearest"), "refresh follows current persisted status");
  } finally {
    for (const [name] of fixtures) database.prepare("DELETE FROM findings WHERE id = ?").run(`finding_navigation_${name}`);
  }
}
