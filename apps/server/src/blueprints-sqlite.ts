import type { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { inTransaction } from "./utils.js";

const migration = (file: string) => readFileSync(new URL(`../../../migrations/${file}`, import.meta.url), "utf8");

/** Applies the blueprint schema (migrations/0067, 0068 and 0078). Re-runnable; requires initializeCatalog first (catalog_mutations admits writes). */
export function initializeBlueprints(db: DatabaseSync) {
  db.exec(migration("0067_blueprints.sql"));
  // migrations/0068_blueprint_check_actions.sql, re-runnable.
  const columns = new Set((db.prepare("PRAGMA table_info(blueprint_checks)").all() as { name: string }[]).map(column => column.name));
  const added: [string, string][] = [
    ["evidence_json", "TEXT CHECK (evidence_json IS NULL OR json_valid(evidence_json))"],
    ["returned_note", "TEXT"], ["returned_by", "TEXT"], ["returned_at", "TEXT"], ["moved_to_check_id", "TEXT"]
  ];
  for (const [name, type] of added) if (!columns.has(name)) db.exec(`ALTER TABLE blueprint_checks ADD COLUMN ${name} ${type}`);
  // migrations/0078_blueprint_check_widths.sql adds out_of_scope_count and rebuilds the results table in one step, so the column says whether it ran.
  if (!columns.has("out_of_scope_count")) inTransaction(db, () => db.exec(migration("0078_blueprint_check_widths.sql")));
}
