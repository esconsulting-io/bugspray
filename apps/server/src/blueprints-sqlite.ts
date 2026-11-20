import { readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";

/** Applies the blueprint schema (migrations/0067). Re-runnable; requires initializeCatalog first (catalog_mutations admits writes). */
export function initializeBlueprints(db: DatabaseSync) {
  db.exec(readFileSync(new URL("../../../migrations/0067_blueprints.sql", import.meta.url), "utf8"));
}
