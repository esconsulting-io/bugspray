import { catalogVideoTransfers } from "./catalog-video-transfers.js";
import { CatalogError, catalogReceipt, catalogWriteError, parseCatalog, type CatalogContext } from "./catalog-common.js";
export { CatalogError, type CatalogContext } from "./catalog-common.js";
import { catalogVideos, type CatalogVideoContext } from "./catalog-videos.js";
import { workflowCatalog } from "./catalog-workflows.js";
import { archiveCatalogEntitySchema, restoreCatalogEntitySchema, catalogNameKey, createProductSchema, productListSchema, updateProductSchema, type Product, type ProductArea } from "../../shared/catalog.js";
import type { CatalogCommand, CatalogRow, CatalogStore, CatalogValue } from "./catalog-store.js";
import { catalogCursor, catalogPage } from "./catalog-pagination.js";

function entities(store: CatalogStore, context: CatalogContext, parentId?: string) {
  const area = parentId !== undefined, table = area ? "product_areas" : "products", label = area ? "area" : "product";
  const scope = area ? `areas:v1:${parentId}` : "products:v1";
  const select = area
    ? `SELECT e.*, p.archived_at AS parent_archived_at, p.name AS parent_name, 0 AS area_count,
        (SELECT COUNT(*) FROM product_workflows w WHERE w.product_id = e.product_id AND w.area_id = e.id AND w.archived_at IS NULL
          AND p.archived_at IS NULL AND e.archived_at IS NULL) AS workflow_count
        FROM product_areas e JOIN products p ON p.id = e.product_id`
    : `SELECT e.*,
        (SELECT COUNT(*) FROM product_areas a WHERE a.product_id = e.id AND a.archived_at IS NULL AND e.archived_at IS NULL) AS area_count,
        (SELECT COUNT(*) FROM product_workflows w JOIN product_areas a ON a.id = w.area_id
          WHERE w.product_id = e.id AND w.archived_at IS NULL AND a.archived_at IS NULL AND e.archived_at IS NULL) AS workflow_count
        FROM products e`;
  const capabilities = { canCreateProduct: context.canWrite, canUpdateProduct: context.canWrite, canCreateArea: context.canWrite, canUpdateArea: context.canWrite, canCreateWorkflow: false };
  const url = (id: string) => new URL(area ? `/products/${encodeURIComponent(parentId!)}/areas/${encodeURIComponent(id)}` : `/products/${encodeURIComponent(id)}`, context.baseUrl).href;
  const one = async (sql: string, values: CatalogValue[]) => (await store.all(sql, values))[0];
  const product = (row: CatalogRow): Product & { productId?: string } => ({
    ...(area ? { productId: String(row.product_id) } : {}),
    archivedAncestors: area && row.parent_archived_at !== null ? [{ id: parentId!, kind: "product", name: String(row.parent_name) }] : [],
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
    capabilities: { ...capabilities,
      canArchiveProduct: !area && context.canWrite && row.archived_at === null,
      canRestoreProduct: !area && context.canWrite && row.archived_at !== null,
      canArchiveArea: area && context.canWrite && row.archived_at === null && row.parent_archived_at === null,
      canRestoreArea: area && context.canWrite && row.archived_at !== null && row.parent_archived_at === null,
      canUpdateProduct: !area && context.canWrite && row.archived_at === null, canCreateArea: !area && context.canWrite && row.archived_at === null, canUpdateArea: area && context.canWrite && row.archived_at === null && row.parent_archived_at === null, canCreateWorkflow: area && context.canWrite && row.archived_at === null && row.parent_archived_at === null }
  });
  async function get(id: string) {
    const row = await one(`${select} WHERE e.id = ? ${area ? "AND e.product_id = ?" : ""}`, area ? [id, parentId!] : [id]);
    if (!row) throw new CatalogError(404, "not_found", area ? "Area not found in this product." : "Product not found.");
    return product(row);
  }
  async function mutate(operation: "create" | "update" | "archive" | "restore", id: string, raw: unknown) {
    if (!context.canWrite) throw new CatalogError(403, "forbidden", "Your Bugspray role cannot edit the catalog.");
    const input = operation === "create" ? parseCatalog(createProductSchema, raw) : operation === "update" ? parseCatalog(updateProductSchema, raw) : operation === "archive" ? parseCatalog(archiveCatalogEntitySchema, raw) : parseCatalog(restoreCatalogEntitySchema, raw);
    const name = "name" in input ? input.name : undefined, description = "description" in input ? input.description : undefined;
    const normalized = { ...(area ? { entity: "area", productId: parentId } : {}), operation, id: operation === "create" ? null : id, ...input, ...(operation === "create" ? { description: description ?? null } : {}) };
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(normalized)));
    const hash = Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, "0")).join("");
    const nonce = crypto.randomUUID(), now = new Date().toISOString();
    const version = "expectedVersion" in input ? input.expectedVersion + 1 : 1;
    const parentGuard = area ? "EXISTS (SELECT 1 FROM products WHERE id = ? AND archived_at IS NULL)" : "1 = 1";
    const guard = `${parentGuard} AND ${operation === "create" ? "1 = 1" : `EXISTS (SELECT 1 FROM ${table} WHERE id = ? AND version = ? AND archived_at IS ${operation === "restore" ? "NOT " : ""}NULL ${area ? "AND product_id = ?" : ""})`}`;
    // Admission and every dependent write run in one SQLite transaction or D1 batch.
    // A duplicate request or failed version guard cannot authorize a content write.
    const commands: CatalogCommand[] = [{
      sql: `INSERT INTO catalog_mutations (principal, request_id, operation, request_hash, nonce, result_id, result_version, created_at)
        SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE ${guard}
        AND NOT EXISTS (SELECT 1 FROM catalog_mutations WHERE principal = ? AND request_id = ?)`,
      values: [context.principal, input.requestId, operation, hash, nonce, id, version, now,
        ...(area ? [parentId!] : []), ...(operation !== "create" ? [id, version - 1, ...(area ? [parentId!] : [])] : []), context.principal, input.requestId]
    }];
    const admitted = "EXISTS (SELECT 1 FROM catalog_mutations WHERE principal = ? AND request_id = ? AND nonce = ?)";
    const admission = [context.principal, input.requestId, nonce];
    if (operation === "create") {
      commands.push({
        sql: `INSERT INTO ${table} (id, ${area ? "product_id," : ""} name, name_key, description, version, author, created_at, updated_at)
          SELECT ?, ${area ? "?," : ""} ?, ?, ?, 1, ?, ?, ? WHERE ${admitted}`,
        values: [id, ...(area ? [parentId!] : []), name!, catalogNameKey(name!), description ?? null, context.principal, now, now, ...admission]
      });
    } else {
      const assignments = ["version = version + 1", "updated_at = ?"], values: CatalogValue[] = [now];
      if (name !== undefined) { assignments.push("name = ?", "name_key = ?"); values.push(name, catalogNameKey(name)); }
      if (description !== undefined) { assignments.push("description = ?"); values.push(description); }
      if (operation === "archive" || operation === "restore") { assignments.push("archived_at = ?"); values.push(operation === "archive" ? now : null); }
      commands.push({
        sql: `UPDATE ${table} SET ${assignments.join(", ")}
          WHERE id = ? AND version = ? AND ${admitted}`,
        values: [...values, id, version - 1, ...admission]
      });
    }
    try { await store.batch(commands); }
    catch (error) { catalogWriteError(error, area ? "product_areas.product_id, product_areas.name_key" : "products.name_key", `An active ${label} already uses this name${area ? " in this product" : ""}.`, `Choose a different ${label} name.`); }
    const receipt = await catalogReceipt(store, context.principal, input.requestId, hash);
    if (receipt) {
      return { result: { id: String(receipt.result_id), version: Number(receipt.result_version), url: url(String(receipt.result_id)) }, replayed: receipt.nonce !== nonce };
    }
    if (area) await parent();
    const current = await get(id);
    if ("expectedVersion" in input && current.version === input.expectedVersion && operation !== "update")
      throw new CatalogError(409, "state_conflict", `This ${label} is already in a different archive state. Refresh before trying again.`);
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
    archive: (id: string, input: unknown) => mutate("archive", id, input),
    restore: (id: string, input: unknown) => mutate("restore", id, input),
    async list(raw: unknown = {}) {
      const { limit, cursor, includeArchived } = parseCatalog(productListSchema, raw);
      const listScope = `${scope}:${includeArchived === "true" ? "all" : "active"}`;
      const parentRow = area ? await parent(false) : undefined;
      const after = catalogCursor(cursor, listScope);
      const rows = await store.all(`${select} WHERE ${includeArchived === "true" ? "1 = 1" : `e.archived_at IS NULL ${area ? "AND p.archived_at IS NULL" : ""}`} ${area ? "AND e.product_id = ?" : ""} ${after ? "AND (e.name_key > ? OR (e.name_key = ? AND e.id > ?))" : ""} ORDER BY e.name_key, e.id LIMIT ?`, [...(area ? [parentId!] : []), ...(after ? [after[1], after[1], after[2]] : []), limit + 1]);
      return { ...catalogPage(rows, limit, listScope, product), capabilities: { ...capabilities, canCreateArea: area ? context.canWrite && parentRow?.archived_at === null : capabilities.canCreateArea } };
    }
  };
}

export function createCatalog(store: CatalogStore, context: CatalogVideoContext) {
  const products = entities(store, context), workflows = workflowCatalog(store, context);
  async function areaParent(id: string, productId?: string) {
    const row = (await store.all("SELECT product_id FROM product_areas WHERE id = ?", [id]))[0];
    if (!row || (productId !== undefined && row.product_id !== productId)) throw new CatalogError(404, "not_found", "Area not found in this product.");
    return String(row.product_id);
  }
  return { ...products, ...workflows, ...catalogVideos(store, context, workflows), ...catalogVideoTransfers(store, context),
    createArea: (productId: string, input: unknown) => entities(store, context, productId).create(input),
    listAreas: (productId: string, input: unknown = {}) => entities(store, context, productId).list(input),
    async getArea(id: string, productId?: string): Promise<ProductArea> { return await entities(store, context, await areaParent(id, productId)).get(id) as ProductArea; },
    async archiveArea(id: string, input: unknown) {
      if (!context.canWrite) throw new CatalogError(403, "forbidden", "Your Bugspray role cannot edit the catalog.");
      return entities(store, context, await areaParent(id)).archive(id, input);
    },
    async restoreArea(id: string, input: unknown) {
      if (!context.canWrite) throw new CatalogError(403, "forbidden", "Your Bugspray role cannot edit the catalog.");
      return entities(store, context, await areaParent(id)).restore(id, input);
    },
    async updateArea(id: string, input: unknown) {
      if (!context.canWrite) throw new CatalogError(403, "forbidden", "Your Bugspray role cannot edit the catalog.");
      return entities(store, context, await areaParent(id)).update(id, input);
    }
  };
}
