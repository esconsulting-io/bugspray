import { readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
export function initializeSuitePlans(db: DatabaseSync) {
  db.exec(readFileSync(new URL("../../../migrations/0048_suite_plans.sql", import.meta.url), "utf8"));
}
