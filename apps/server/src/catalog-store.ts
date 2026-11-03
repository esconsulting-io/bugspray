export type CatalogValue = string | number | null;
export type CatalogCommand = { sql: string; values: CatalogValue[] };
export type CatalogRow = Record<string, unknown>;
export interface CatalogStore {
  all(sql: string, values: CatalogValue[]): Promise<CatalogRow[]>;
  batch(commands: CatalogCommand[]): Promise<void>;
}
