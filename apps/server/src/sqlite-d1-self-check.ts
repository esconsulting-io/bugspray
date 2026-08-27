import { type DatabaseSync } from "node:sqlite";
import type { SqlValue } from "./cloudflare-storage.js";

export function createSqliteD1(database: DatabaseSync, options: { maxBindParameters?: number } = {}) {
  function bound(sql: string, values: SqlValue[]) {
    const statement = database.prepare(sql);
    return {
      first: async () => (statement.get(...values) as Record<string, unknown> | undefined) || null,
      all: async () => ({ results: statement.all(...values) as Record<string, unknown>[], success: true }),
      run: async () => {
        const result = statement.run(...values);
        return { success: true, meta: { changes: Number(result.changes) }, results: [] };
      }
    };
  }

  return {
    prepare(sql: string) {
      return { bind: (...values: SqlValue[]) => {
        if (options.maxBindParameters && values.length > options.maxBindParameters) {
          throw new Error(`D1 statement exceeded ${options.maxBindParameters} bind parameters (${values.length})`);
        }
        return bound(sql, values);
      } };
    },
    async batch(statements: Array<ReturnType<typeof bound>>) {
      database.exec("BEGIN");
      try {
        const results = [];
        for (const statement of statements) results.push(await statement.run());
        database.exec("COMMIT");
        return results;
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
    }
  };
}
