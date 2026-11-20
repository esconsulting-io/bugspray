import { readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";

/** Applies the blueprint schema (migrations/0067 and 0068). Re-runnable; requires initializeCatalog first (catalog_mutations admits writes). */
export function initializeBlueprints(db: DatabaseSync) {
  db.exec(readFileSync(new URL("../../../migrations/0067_blueprints.sql", import.meta.url), "utf8"));
  // migrations/0068_blueprint_check_actions.sql, re-runnable.
  const columns = new Set((db.prepare("PRAGMA table_info(blueprint_checks)").all() as { name: string }[]).map(column => column.name));
  const added: [string, string][] = [
    ["evidence_json", "TEXT CHECK (evidence_json IS NULL OR json_valid(evidence_json))"],
    ["returned_note", "TEXT"], ["returned_by", "TEXT"], ["returned_at", "TEXT"], ["moved_to_check_id", "TEXT"]
  ];
  for (const [name, type] of added) if (!columns.has(name)) db.exec(`ALTER TABLE blueprint_checks ADD COLUMN ${name} ${type}`);
}
