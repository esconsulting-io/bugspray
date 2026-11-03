import { readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
export function initializeSuiteCiDelivery(db: DatabaseSync) {
  db.exec(readFileSync(new URL("../../../migrations/0047_suite_ci_deliveries.sql", import.meta.url), "utf8"));
}
