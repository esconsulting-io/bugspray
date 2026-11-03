// Structural SQL contract shared by the registry's SQLite and D1 adapters.
export interface SuiteRegistryStore {
  all(sql: string, values: (string | number | null)[]): Promise<Record<string, unknown>[]>;
  batch(commands: { sql: string; values: (string | number | null)[] }[]): Promise<void>;
}
