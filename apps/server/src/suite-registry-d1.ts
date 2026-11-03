/// <reference types="@cloudflare/workers-types" />
import { createD1CatalogStore } from "./catalog-d1.js";
import type { SuiteRegistryStore } from "./suite-registry-store.js";

// Reuse the existing SQL transport only; registry queries never touch catalog tables.
export function createD1SuiteRegistryStore(db: D1Database): SuiteRegistryStore {
  return createD1CatalogStore(db);
}
