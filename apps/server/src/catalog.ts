import { z } from "zod";
import { catalogNameKey, createProductSchema, productListSchema, updateProductSchema, type Product, type ProductArea } from "../../shared/catalog.js";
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
const cursorSchema = z.tuple([z.string(), z.string(), z.string()]);
function entities(store: CatalogStore, context: CatalogContext, parentId?: string) {
  const area = parentId !== undefined, table = area ? "product_areas" : "products", label = area ? "area" : "product";
  const scope = area ? `areas:v1:${parentId}` : "products:v1";
  const select = area
    ? `SELECT e.*, p.archived_at AS parent_archived_at, 0 AS area_count,
        (SELECT COUNT(*) FROM product_workflows w WHERE w.product_id = e.product_id AND w.area_id = e.id AND w.archived_at IS NULL
          AND p.archived_at IS NULL AND e.archived_at IS NULL) AS workflow_count
        FROM product_areas e JOIN products p ON p.id = e.product_id`
    : `SELECT e.*,
        (SELECT COUNT(*) FROM product_areas a WHERE a.product_id = e.id AND a.archived_at IS NULL AND e.archived_at IS NULL) AS area_count,
        (SELECT COUNT(*) FROM product_workflows w JOIN product_areas a ON a.id = w.area_id
          WHERE w.product_id = e.id AND w.archived_at IS NULL AND a.archived_at IS NULL AND e.archived_at IS NULL) AS workflow_count
        FROM products e`;
  const capabilities = { canCreateProduct: context.canWrite, canUpdateProduct: context.canWrite, canCreateArea: context.canWrite, canUpdateArea: context.canWrite };
  const url = (id: string) => new URL(area ? `/products/${encodeURIComponent(parentId!)}/areas/${encodeURIComponent(id)}` : `/products/${encodeURIComponent(id)}`, context.baseUrl).href;
  const one = async (sql: string, values: CatalogValue[]) => (await store.all(sql, values))[0];
  const product = (row: CatalogRow): Product & { productId?: string } => ({
    ...(area ? { productId: String(row.product_id) } : {}),
    areaCount: Number(row.area_count || 0), workflowCount: Number(row.workflow_count || 0),
    id: String(row.id),
    name: String(row.name),
    description: row.description === null ? null : String(row.description),
    ownArchivedAt: row.archived_at === null ? null : String(row.archived_at),
    effectiveArchived: row.archived_at !== null || (area && row.parent_archived_at !== null),
    version: Number(row.version),
    author: String(row.author),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    url: url(String(row.id)),
    capabilities: { ...capabilities, canUpdateProduct: !area && context.canWrite && row.archived_at === null, canCreateArea: !area && context.canWrite && row.archived_at === null, canUpdateArea: area && context.canWrite && row.archived_at === null && row.parent_archived_at === null }
  });
  async function get(id: string) {
    const row = await one(`${select} WHERE e.id = ? ${area ? "AND e.product_id = ?" : ""}`, area ? [id, parentId!] : [id]);
    if (!row) throw new CatalogError(404, "not_found", area ? "Area not found in this product." : "Product not found.");
    return product(row);
  }
  async function mutate(operation: "create" | "update", id: string, raw: unknown) {
    if (!context.canWrite) throw new CatalogError(403, "forbidden", "Your Bugspray role cannot edit the catalog.");
    const input = operation === "create" ? parse(createProductSchema, raw) : parse(updateProductSchema, raw);
    const normalized = { ...(area ? { entity: "area", productId: parentId } : {}), operation, id: operation === "update" ? id : null, ...input, ...(operation === "create" ? { description: input.description ?? null } : {}) };
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(normalized)));
    const hash = Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, "0")).join("");
    const nonce = crypto.randomUUID(), now = new Date().toISOString();
    const version = "expectedVersion" in input ? input.expectedVersion + 1 : 1;
    const parentGuard = area ? "EXISTS (SELECT 1 FROM products WHERE id = ? AND archived_at IS NULL)" : "1 = 1";
    const guard = `${parentGuard} AND ${operation === "create" ? "1 = 1" : `EXISTS (SELECT 1 FROM ${table} WHERE id = ? AND version = ? AND archived_at IS NULL ${area ? "AND product_id = ?" : ""})`}`;
    // Admission and every dependent write run in one SQLite transaction or D1 batch.
    // A duplicate request or failed version guard cannot authorize a content write.
    const commands: CatalogCommand[] = [{
      sql: `INSERT INTO catalog_mutations (principal, request_id, operation, request_hash, nonce, result_id, result_version, created_at)
        SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE ${guard}
        AND NOT EXISTS (SELECT 1 FROM catalog_mutations WHERE principal = ? AND request_id = ?)`,
      values: [context.principal, input.requestId, operation, hash, nonce, id, version, now,
        ...(area ? [parentId!] : []), ...(operation === "update" ? [id, version - 1, ...(area ? [parentId!] : [])] : []), context.principal, input.requestId]
    }];
    const admitted = "EXISTS (SELECT 1 FROM catalog_mutations WHERE principal = ? AND request_id = ? AND nonce = ?)";
    const admission = [context.principal, input.requestId, nonce];
    if (operation === "create") {
      commands.push({
        sql: `INSERT INTO ${table} (id, ${area ? "product_id," : ""} name, name_key, description, version, author, created_at, updated_at)
          SELECT ?, ${area ? "?," : ""} ?, ?, ?, 1, ?, ?, ? WHERE ${admitted}`,
        values: [id, ...(area ? [parentId!] : []), input.name!, catalogNameKey(input.name!), input.description ?? null, context.principal, now, now, ...admission]
      });
    } else {
      const assignments = ["version = version + 1", "updated_at = ?"], values: CatalogValue[] = [now];
      if (input.name !== undefined) { assignments.push("name = ?", "name_key = ?"); values.push(input.name, catalogNameKey(input.name)); }
      if (input.description !== undefined) { assignments.push("description = ?"); values.push(input.description); }
      commands.push({
        sql: `UPDATE ${table} SET ${assignments.join(", ")}
          WHERE id = ? AND version = ? AND archived_at IS NULL AND ${admitted}`,
        values: [...values, id, version - 1, ...admission]
      });
    }
    try { await store.batch(commands); }
    catch (error) {
      if (String(error).includes(area ? "UNIQUE constraint failed: product_areas.product_id, product_areas.name_key" : "UNIQUE constraint failed: products.name_key")) throw new CatalogError(409, "name_conflict", `An active ${label} already uses this name${area ? " in this product" : ""}.`, { name: [`Choose a different ${label} name.`] });
      throw error;
    }
    const receipt = await one("SELECT * FROM catalog_mutations WHERE principal = ? AND request_id = ?", [context.principal, input.requestId]);
    if (receipt) {
      if (receipt.request_hash !== hash) throw new CatalogError(409, "request_conflict", "This request ID was already used for different content.");
      return { result: { id: String(receipt.result_id), version: Number(receipt.result_version), url: url(String(receipt.result_id)) }, replayed: receipt.nonce !== nonce };
    }
    if (area) await parent();
    const current = await get(id);
    throw new CatalogError(409, "version_conflict", current.effectiveArchived ? `This ${label} is archived.` : `This ${label} changed. Refresh it before saving again.`, undefined, { currentVersion: current.version });
  }
  async function parent(requireActive = true) {
    const row = await one("SELECT archived_at FROM products WHERE id = ?", [parentId!]);
    if (!row) throw new CatalogError(404, "not_found", "Product not found.");
    if (requireActive && row.archived_at !== null) throw new CatalogError(409, "parent_archived", "The parent product is archived.");
    return row;
  }
  return {
    get,
    create: (input: unknown) => mutate("create", crypto.randomUUID(), input),
    update: (id: string, input: unknown) => mutate("update", id, input),
    async list(raw: unknown = {}) {
      const { limit, cursor } = parse(productListSchema, raw);
      const parentRow = area ? await parent(false) : undefined;
      let after: [string, string, string] | undefined;
      if (cursor) {
        try {
          const bytes = Uint8Array.from(atob(cursor.replaceAll("-", "+").replaceAll("_", "/")), c => c.charCodeAt(0));
          after = cursorSchema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes)));
          if (after[0] !== scope) throw new Error("Wrong parent cursor");
        }
        catch { throw new CatalogError(400, "invalid_cursor", "This product page link is invalid. Return to the first page."); }
      }
      const rows = await store.all(`${select} WHERE e.archived_at IS NULL ${area ? "AND p.archived_at IS NULL AND e.product_id = ?" : ""} ${after ? "AND (e.name_key > ? OR (e.name_key = ? AND e.id > ?))" : ""} ORDER BY e.name_key, e.id LIMIT ?`, [...(area ? [parentId!] : []), ...(after ? [after[1], after[1], after[2]] : []), limit + 1]);
      const page = rows.slice(0, limit), last = page.at(-1);
      const nextCursor = rows.length > limit && last
        ? base64Url(new TextEncoder().encode(JSON.stringify([scope, last.name_key, last.id])))
        : null;
      return { items: page.map(product), nextCursor, capabilities: { ...capabilities, canCreateArea: area ? context.canWrite && parentRow?.archived_at === null : capabilities.canCreateArea } };
    }
  };
}

export function createCatalog(store: CatalogStore, context: CatalogContext) {
  const products = entities(store, context);
  async function areaParent(id: string, productId?: string) {
    const row = (await store.all("SELECT product_id FROM product_areas WHERE id = ?", [id]))[0];
    if (!row || (productId !== undefined && row.product_id !== productId)) throw new CatalogError(404, "not_found", "Area not found in this product.");
    return String(row.product_id);
  }
  return { ...products,
    createArea: (productId: string, input: unknown) => entities(store, context, productId).create(input),
    listAreas: (productId: string, input: unknown = {}) => entities(store, context, productId).list(input),
    async getArea(id: string, productId?: string): Promise<ProductArea> { return await entities(store, context, await areaParent(id, productId)).get(id) as ProductArea; },
    async updateArea(id: string, input: unknown) {
      if (!context.canWrite) throw new CatalogError(403, "forbidden", "Your Bugspray role cannot edit the catalog.");
      return entities(store, context, await areaParent(id)).update(id, input);
    }
  };
}
