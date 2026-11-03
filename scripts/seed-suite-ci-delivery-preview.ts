import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { writeFileSync } from "node:fs";
import { createSqliteSuiteRegistryStore } from "../apps/server/src/suite-registry-sqlite.js";
import { checkSuiteCiDelivery } from "../apps/server/src/suite-ci-delivery-contract.js";

assert.notEqual(process.env.NODE_ENV, "production");
assert.equal(process.env.QA_SUITE_DATA_DIR, undefined, "Use this checkout's disposable preview data only.");
const db = new DatabaseSync(new URL("../data/qa.sqlite", import.meta.url).pathname);
try {
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM suite_ci_deliveries").get()?.n, 0, "Do not overwrite existing CI coordination data.");
  const fixture = await checkSuiteCiDelivery(createSqliteSuiteRegistryStore(db));
  writeFileSync(new URL("../data/synthetic-suite-ci-report.json", import.meta.url), JSON.stringify({
    note: "Synthetic transport fixtures only. Real merged planner handoff stays blocked. No provider or tenant execution activated.", ...fixture
  }, null, 2));
  console.log("Wrote ignored data/synthetic-suite-ci-report.json: blocked real-plan handoff plus synthetic delivery/evidence history. No network dispatch.");
} finally { db.close(); }
