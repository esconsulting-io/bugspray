import { readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { createSqliteCatalogStore } from "./catalog-sqlite.js";
import type { SuiteRegistryStore } from "./suite-registry-store.js";

export function initializeSuiteRegistry(db: DatabaseSync) {
  db.exec(readFileSync(new URL("../../../migrations/0044_suite_registry.sql", import.meta.url), "utf8"));
}
// The existing transport provides atomic SQL batches without initializing catalog schema.
export function createSqliteSuiteRegistryStore(db: DatabaseSync): SuiteRegistryStore {
  return createSqliteCatalogStore(db);
}
