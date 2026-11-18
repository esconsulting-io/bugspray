import { readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";

/** Applies the design rule set schema. Re-runnable; requires initializeCatalog first (catalog_mutations admits writes). */
export function initializeDesignRules(db: DatabaseSync) {
  db.exec(readFileSync(new URL("../../../migrations/0062_design_rule_sets.sql", import.meta.url), "utf8"));
}
