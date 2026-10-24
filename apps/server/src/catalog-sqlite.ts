import { readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { inTransaction } from "./utils.js";
import type { CatalogStore } from "./catalog-store.js";

export function initializeCatalog(db: DatabaseSync) {
  db.exec(readFileSync(new URL("../../../migrations/0043_product_workflow_catalog.sql", import.meta.url), "utf8"));
}
export function createSqliteCatalogStore(db: DatabaseSync): CatalogStore {
  return {
    async all(sql, values) { return db.prepare(sql).all(...values); },
    async batch(commands) {
      inTransaction(db, () => { for (const command of commands) db.prepare(command.sql).run(...command.values); }, "BEGIN IMMEDIATE");
    }
  };
}
