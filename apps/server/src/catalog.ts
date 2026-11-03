import { z } from "zod";
import { catalogNameKey, createProductSchema, productListSchema, updateProductSchema, type Product } from "../../shared/catalog.js";
import type { CatalogCommand, CatalogRow, CatalogStore, CatalogValue } from "./catalog-store.js";
import { base64Url } from "../../shared/crypto.js";

export class CatalogError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public fieldErrors?: Record<string, string[]>,
    public conflict?: { currentVersion: number }
  ) { super(message); }
}
export type CatalogContext = { principal: string; canWrite: boolean; baseUrl: string };
function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new CatalogError(400, "validation", result.error.issues.map(i => i.message).join(" "), z.flattenError(result.error).fieldErrors as Record<string, string[]>);
  return result.data;
}
const cursorSchema = z.tuple([z.literal("products:v1"), z.string(), z.string()]);
export function createCatalog(store: CatalogStore, context: CatalogContext) {
  const capabilities = { canCreateProduct: context.canWrite, canUpdateProduct: context.canWrite };
  const url = (id: string) => new URL(`/products/${encodeURIComponent(id)}`, context.baseUrl).href;
  const one = async (sql: string, values: CatalogValue[]) => (await store.all(sql, values))[0];
  const product = (row: CatalogRow): Product => ({
    id: String(row.id),
    name: String(row.name),
    description: row.description === null ? null : String(row.description),
    ownArchivedAt: row.archived_at === null ? null : String(row.archived_at),
    effectiveArchived: row.archived_at !== null,
    version: Number(row.version),
    author: String(row.author),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    url: url(String(row.id)),
    capabilities: { ...capabilities, canUpdateProduct: context.canWrite && row.archived_at === null }
  });
  async function get(id: string) {
    const row = await one("SELECT * FROM products WHERE id = ?", [id]);
    if (!row) throw new CatalogError(404, "not_found", "Product not found.");
    return product(row);
  }
  async function mutate(operation: "create" | "update", id: string, raw: unknown) {
    if (!context.canWrite) throw new CatalogError(403, "forbidden", "Your Bugspray role cannot edit products.");
    const input = operation === "create" ? parse(createProductSchema, raw) : parse(updateProductSchema, raw);
    const normalized = { operation, id: operation === "update" ? id : null, ...input, ...(operation === "create" ? { description: input.description ?? null } : {}) };
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(normalized)));
    const hash = Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, "0")).join("");
    const nonce = crypto.randomUUID(), now = new Date().toISOString();
    const version = "expectedVersion" in input ? input.expectedVersion + 1 : 1;
    const guard = operation === "create" ? "1 = 1" : "EXISTS (SELECT 1 FROM products WHERE id = ? AND version = ? AND archived_at IS NULL)";
    // Admission and every dependent write run in one SQLite transaction or D1 batch.
    // A duplicate request or failed version guard cannot authorize a content write.
    const commands: CatalogCommand[] = [{
      sql: `INSERT INTO catalog_mutations (principal, request_id, operation, request_hash, nonce, result_id, result_version, created_at)
        SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE ${guard}
        AND NOT EXISTS (SELECT 1 FROM catalog_mutations WHERE principal = ? AND request_id = ?)`,
      values: [context.principal, input.requestId, operation, hash, nonce, id, version, now,
        ...(operation === "update" ? [id, version - 1] : []), context.principal, input.requestId]
    }];
    const admitted = "EXISTS (SELECT 1 FROM catalog_mutations WHERE principal = ? AND request_id = ? AND nonce = ?)";
    const admission = [context.principal, input.requestId, nonce];
    if (operation === "create") {
      commands.push({
        sql: `INSERT INTO products (id, name, name_key, description, version, author, created_at, updated_at)
          SELECT ?, ?, ?, ?, 1, ?, ?, ? WHERE ${admitted}`,
        values: [id, input.name!, catalogNameKey(input.name!), input.description ?? null, context.principal, now, now, ...admission]
      });
    } else {
      const assignments = ["version = version + 1", "updated_at = ?"], values: CatalogValue[] = [now];
      if (input.name !== undefined) { assignments.push("name = ?", "name_key = ?"); values.push(input.name, catalogNameKey(input.name)); }
      if (input.description !== undefined) { assignments.push("description = ?"); values.push(input.description); }
      commands.push({
        sql: `UPDATE products SET ${assignments.join(", ")}
          WHERE id = ? AND version = ? AND archived_at IS NULL AND ${admitted}`,
        values: [...values, id, version - 1, ...admission]
      });
    }
    try { await store.batch(commands); }
    catch (error) {
      if (String(error).includes("UNIQUE constraint failed: products.name_key")) throw new CatalogError(409, "name_conflict", "An active product already uses this name.", { name: ["Choose a different product name."] });
      throw error;
    }
    const receipt = await one("SELECT * FROM catalog_mutations WHERE principal = ? AND request_id = ?", [context.principal, input.requestId]);
    if (receipt) {
      if (receipt.request_hash !== hash) throw new CatalogError(409, "request_conflict", "This request ID was already used for different content.");
      return { result: { id: String(receipt.result_id), version: Number(receipt.result_version), url: url(String(receipt.result_id)) }, replayed: receipt.nonce !== nonce };
    }
    const current = await get(id);
    throw new CatalogError(409, "version_conflict", current.effectiveArchived ? "This product is archived." : "This product changed. Refresh it before saving again.", undefined, { currentVersion: current.version });
  }
  return {
    get,
    create: (input: unknown) => mutate("create", crypto.randomUUID(), input),
    update: (id: string, input: unknown) => mutate("update", id, input),
    async list(raw: unknown = {}) {
      const { limit, cursor } = parse(productListSchema, raw);
      let after: ["products:v1", string, string] | undefined;
      if (cursor) {
        try {
          const bytes = Uint8Array.from(atob(cursor.replaceAll("-", "+").replaceAll("_", "/")), c => c.charCodeAt(0));
          after = cursorSchema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes)));
        }
        catch { throw new CatalogError(400, "invalid_cursor", "This product page link is invalid. Return to the first page."); }
      }
      const rows = await store.all(`SELECT * FROM products WHERE archived_at IS NULL ${after ? "AND (name_key > ? OR (name_key = ? AND id > ?))" : ""} ORDER BY name_key, id LIMIT ?`, after ? [after[1], after[1], after[2], limit + 1] : [limit + 1]);
      const page = rows.slice(0, limit), last = page.at(-1);
      const nextCursor = rows.length > limit && last
        ? base64Url(new TextEncoder().encode(JSON.stringify(["products:v1", last.name_key, last.id])))
        : null;
      return { items: page.map(product), nextCursor, capabilities };
    }
  };
}
