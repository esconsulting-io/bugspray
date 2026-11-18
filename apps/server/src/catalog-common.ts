import { z } from "zod";
import type { CatalogStore } from "./catalog-store.js";

export class CatalogError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public fieldErrors?: Record<string, string[]>,
    public conflict?: { currentVersion?: number; currentRevisionId?: string }
  ) { super(message); }
}
export function catalogWriteError(error: unknown, uniqueColumns: string, message: string, nameMessage: string): never {
  if (String(error).includes(`UNIQUE constraint failed: ${uniqueColumns}`)) throw new CatalogError(409, "name_conflict", message, { name: [nameMessage] });
  throw error;
}
export async function catalogReceipt(store: CatalogStore, principal: string, requestId: string, hash: string) {
  const receipt = (await store.all("SELECT * FROM catalog_mutations WHERE principal = ? AND request_id = ?", [principal, requestId]))[0];
  if (receipt && receipt.request_hash !== hash) throw new CatalogError(409, "request_conflict", "This request ID was already used for different content.");
  return receipt;
}
export type CatalogContext = { principal: string; canWrite: boolean; baseUrl: string };
export function parseCatalog<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new CatalogError(400, "validation", result.error.issues.map(i => i.message).join(" "), z.flattenError(result.error).fieldErrors as Record<string, string[]>);
  return result.data;
}
