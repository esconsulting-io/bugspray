import { readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";

const migration = (name: string) => readFileSync(new URL(`../../../migrations/${name}`, import.meta.url), "utf8");
const columnsOf = (db: DatabaseSync, table: string) =>
  new Set((db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(column => column.name));

/** Applies the blueprint schema (migrations/0067, 0068 and 0078). Re-runnable; requires initializeCatalog first (catalog_mutations admits writes). */
export function initializeBlueprints(db: DatabaseSync) {
  db.exec(migration("0067_blueprints.sql"));
  // migrations/0068_blueprint_check_actions.sql, re-runnable.
  const columns = columnsOf(db, "blueprint_checks");
  const added: [string, string][] = [
    ["evidence_json", "TEXT CHECK (evidence_json IS NULL OR json_valid(evidence_json))"],
    ["returned_note", "TEXT"], ["returned_by", "TEXT"], ["returned_at", "TEXT"], ["moved_to_check_id", "TEXT"]
  ];
  for (const [name, type] of added) if (!columns.has(name)) db.exec(`ALTER TABLE blueprint_checks ADD COLUMN ${name} ${type}`);
  applyCheckPasses(db);
}

/**
 * migrations/0078_blueprint_check_passes.sql, re-runnable: each added column once, and the results rebuild once (until
 * the results table has point_pass). It runs the migration's own statements, so local and hosted schemas stay the same.
 */
function applyCheckPasses(db: DatabaseSync) {
  const statements = migration("0078_blueprint_check_passes.sql").split("\n").filter(line => !line.startsWith("--")).join("\n")
    .split(/;\s*(?:\n|$)/).map(statement => statement.trim()).filter(Boolean);
  const isColumn = (statement: string) => statement.startsWith("ALTER TABLE blueprint_checks ADD COLUMN");
  const checkColumns = columnsOf(db, "blueprint_checks");
  for (const statement of statements.filter(isColumn)) {
    if (!checkColumns.has(/ADD COLUMN (\w+)/.exec(statement)![1])) db.exec(statement);
  }
  if (columnsOf(db, "blueprint_check_results").has("point_pass")) return;
  db.exec("BEGIN");
  try {
    for (const statement of statements.filter(statement => !isColumn(statement))) db.exec(statement);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
