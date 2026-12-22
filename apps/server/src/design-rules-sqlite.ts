import { readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";

/** Applies the design rule set and rule trace schema. Re-runnable; requires initializeCatalog first (catalog_mutations admits writes). */
export function initializeDesignRules(db: DatabaseSync) {
  for (const name of ["0062_design_rule_sets.sql", "0063_ui_review_project_repositories.sql", "0064_ui_rule_traces.sql", "0077_design_rule_references.sql"]) {
    db.exec(readFileSync(new URL(`../../../migrations/${name}`, import.meta.url), "utf8"));
  }
  // migrations/0065_ui_review_change_detection.sql, re-runnable.
  const columns = db.prepare("PRAGMA table_info(ui_review_projects)").all() as { name: string }[];
  if (!columns.some(column => column.name === "change_detection")) {
    db.exec("ALTER TABLE ui_review_projects ADD COLUMN change_detection TEXT CHECK (change_detection IS NULL OR json_valid(change_detection))");
  }
  // migrations/0066_ui_rule_trace_rule_explanation.sql, re-runnable.
  const traceColumns = db.prepare("PRAGMA table_info(ui_rule_trace_rules)").all() as { name: string }[];
  if (!traceColumns.some(column => column.name === "rule_explanation")) db.exec("ALTER TABLE ui_rule_trace_rules ADD COLUMN rule_explanation TEXT");
  // migrations/0079_ui_rule_trace_passes.sql, re-runnable.
  const traceTableColumns = db.prepare("PRAGMA table_info(ui_rule_traces)").all() as { name: string }[];
  if (!traceTableColumns.some(column => column.name === "passes_json")) {
    db.exec("ALTER TABLE ui_rule_traces ADD COLUMN passes_json TEXT CHECK (passes_json IS NULL OR json_valid(passes_json))");
  }
}
