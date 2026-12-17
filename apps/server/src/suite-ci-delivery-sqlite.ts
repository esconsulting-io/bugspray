import { readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
export function initializeSuiteCiDelivery(db: DatabaseSync) {
  db.exec(readFileSync(new URL("../../../migrations/0047_suite_ci_deliveries.sql", import.meta.url), "utf8"));
  if (!db.prepare("PRAGMA table_info(suite_ci_deliveries)").all().some(column=>column.name === "admission_version")) {
    for (const migration of ["0049_automatic_pr_work.sql", "0050_automatic_pr_reconciliation.sql"]) db.exec(readFileSync(new URL(`../../../migrations/${migration}`, import.meta.url), "utf8"));
  }
  if (!db.prepare("PRAGMA table_info(automatic_pr_work)").all().some(column=>column.name === "waiting_since")) db.exec(readFileSync(new URL("../../../migrations/0052_automatic_pr_wait_deadline.sql", import.meta.url), "utf8"));
  if (!db.prepare("PRAGMA table_info(suite_ci_deliveries)").all().some(column => column.name === "preflight_json")) {
    db.exec("BEGIN; " + readFileSync(new URL("../../../migrations/0075_suite_ci_preflight.sql", import.meta.url), "utf8") + " COMMIT;");
  }
}
