/// <reference types="@cloudflare/workers-types" />
import type { CatalogStore } from "./catalog-store.js";
export function createD1CatalogStore(db: D1Database): CatalogStore {
  return {
    async all(sql, values) { return (await db.prepare(sql).bind(...values).all()).results; },
    async batch(commands) { await db.batch(commands.map(({ sql, values }) => db.prepare(sql).bind(...values))); }
  };
}
