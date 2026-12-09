import { z } from "zod";
import { currentWorkflowBatchSchema, exactDefinitionBatchSchema, type CurrentWorkflowBatch, type ExactDefinitionBatch } from "../../shared/catalog-retrieval.js";
import { readWorkflowVideos } from "./catalog-video-read.js";
import { workflowLifecycle } from "./catalog-workflow-lifecycle.js";
import { workflowHistory } from "./catalog-workflow-history.js";
import { catalogNameKey, createProductWorkflowSchema, workflowListSchema, type ProductWorkflow, type WorkflowDetail } from "../../shared/catalog.js";
import { catalogCursor, catalogPage } from "./catalog-pagination.js";
import { CatalogError, catalogReceipt, catalogWriteError, parseCatalog, type CatalogContext } from "./catalog-common.js";
import type { CatalogStore, CatalogRow } from "./catalog-store.js";

// Join the highest committed definition with identity and ancestors in a single read.
const summarySelect = `SELECT w.*, p.name AS product_name, a.name AS area_name,
  p.archived_at AS product_archived_at, a.archived_at AS area_archived_at,
  d.id AS definition_id, d.sequence`;
const joins = `FROM product_workflows w JOIN product_areas a ON a.id = w.area_id AND a.product_id = w.product_id
  JOIN products p ON p.id = w.product_id
  JOIN workflow_definitions d ON d.workflow_id = w.id
    AND d.sequence = (SELECT MAX(current.sequence) FROM workflow_definitions current WHERE current.workflow_id = w.id)`;
const detailSelect = `${summarySelect}, d.name AS definition_name, d.behavior, d.expected_result,
  d.prerequisites, d.steps_json, d.author AS definition_author, d.created_at AS definition_created_at ${joins}`;

export function workflowCatalog(store: CatalogStore, context: CatalogContext) {
  const one = async (sql: string, values: (string | number | null)[]) => (await store.all(sql, values))[0];
  const url = (productId: string, id: string) => new URL(`/products/${encodeURIComponent(productId)}/workflows/${encodeURIComponent(id)}`, context.baseUrl).href;
  function entity(row: CatalogRow): ProductWorkflow {
    return { id: String(row.id), productId: String(row.product_id), areaId: String(row.area_id),
      productName: String(row.product_name), areaName: String(row.area_name), name: String(row.name),
      archivedAncestors: [...(row.product_archived_at !== null ? [{ id: String(row.product_id), kind: "product" as const, name: String(row.product_name) }] : []), ...(row.area_archived_at !== null ? [{ id: String(row.area_id), kind: "area" as const, name: String(row.area_name) }] : [])],
      ownArchivedAt: row.archived_at === null ? null : String(row.archived_at),
      effectiveArchived: [row.archived_at, row.area_archived_at, row.product_archived_at].some(value => value !== null),
      version: Number(row.version), definitionId: String(row.definition_id), sequence: Number(row.sequence),
      author: String(row.author), createdAt: String(row.created_at), updatedAt: String(row.updated_at),
      url: url(String(row.product_id), String(row.id)),
      capabilities: { canCreateProduct: context.canWrite, canUpdateProduct: false, canCreateArea: false, canUpdateArea: false, canCreateWorkflow: false, canMoveWorkflow: context.canWrite && [row.archived_at, row.area_archived_at, row.product_archived_at].every(value => value === null), canArchiveWorkflow: context.canWrite && [row.archived_at, row.area_archived_at, row.product_archived_at].every(value => value === null), canRestoreWorkflow: context.canWrite && row.archived_at !== null && [row.area_archived_at, row.product_archived_at].every(value => value === null), canUpdateWorkflow: context.canWrite && [row.archived_at, row.area_archived_at, row.product_archived_at].every(value => value === null) } };
  }
  async function parent(areaId: string, productId?: string) {
    const row = await one(`SELECT a.product_id, a.archived_at, p.archived_at AS product_archived_at
      FROM product_areas a JOIN products p ON p.id = a.product_id WHERE a.id = ?`, [areaId]);
    if (!row || (productId !== undefined && row.product_id !== productId)) throw new CatalogError(404, "not_found", "Area not found in this product.");
    return row;
  }
  const workflows = {
    async getWorkflow(id: string, productId?: string): Promise<WorkflowDetail> {
      const row = await one(`${detailSelect} WHERE w.id = ? ${productId !== undefined ? "AND w.product_id = ?" : ""}`, [id, ...(productId !== undefined ? [productId] : [])]);
      if (!row) throw new CatalogError(404, "not_found", "Workflow not found in this product.");
      return { ...entity(row), definition: { id: String(row.definition_id), workflowId: id, sequence: Number(row.sequence),
        name: String(row.definition_name), behavior: String(row.behavior), expectedResult: String(row.expected_result),
        prerequisites: row.prerequisites === null ? null : String(row.prerequisites), steps: JSON.parse(String(row.steps_json)),
        videos: await readWorkflowVideos(store, id, String(row.definition_id)), author: String(row.definition_author), createdAt: String(row.definition_created_at) } };
    },
    async listWorkflows(raw: unknown) {
      const { productId, areaId, limit, cursor, includeArchived, query } = parseCatalog(workflowListSchema, raw);
      if (!await one("SELECT id FROM products WHERE id = ?", [productId])) throw new CatalogError(404, "not_found", "Product not found.");
      if (areaId) {
        const area = await one("SELECT product_id FROM product_areas WHERE id = ?", [areaId]);
        if (!area || area.product_id !== productId) throw new CatalogError(400, "invalid_area", "Choose an area in this product.");
      }
      const search = query ? catalogNameKey(query) : "";
      const scope = JSON.stringify(["workflows:v2", productId, areaId ?? null, includeArchived, search]);
      const after = catalogCursor(cursor, scope);
      const rows = await store.all(`${summarySelect} ${joins} WHERE w.product_id = ? ${areaId ? "AND w.area_id = ?" : ""}
        ${includeArchived ? "" : "AND w.archived_at IS NULL AND a.archived_at IS NULL AND p.archived_at IS NULL"}
        ${search ? "AND instr(d.search_text, ?) > 0" : ""}
        ${after ? "AND (w.name_key > ? OR (w.name_key = ? AND w.id > ?))" : ""}
        ORDER BY w.name_key, w.id LIMIT ?`, [productId, ...(areaId ? [areaId] : []), ...(search ? [search] : []), ...(after ? [after[1], after[1], after[2]] : []), limit + 1]);
      return catalogPage(rows, limit, scope, entity);
    },
    async createWorkflow(areaId: string, raw: unknown) {
      if (!context.canWrite) throw new CatalogError(403, "forbidden", "Your Bugspray role cannot edit the catalog.");
      const input = parseCatalog(createProductWorkflowSchema, raw);
      const content = { ...input, prerequisites: input.prerequisites ?? null };
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify({ operation: "create_workflow", areaId, requestId: input.requestId, name: input.name, behavior: input.behavior, expectedResult: input.expectedResult, prerequisites: content.prerequisites, steps: input.steps })));
      const hash = Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, "0")).join("");
      const id = crypto.randomUUID(), definitionId = crypto.randomUUID(), nonce = crypto.randomUUID(), now = new Date().toISOString();
      const admission = [context.principal, input.requestId, nonce];
      const admitted = "EXISTS (SELECT 1 FROM catalog_mutations WHERE principal = ? AND request_id = ? AND nonce = ?)";
      // The active hierarchy check is inside admission, not a preflight read. Every insert
      // depends on this attempt's nonce; any constraint failure rolls back the receipt too.
      try {
        await store.batch([{
          sql: `INSERT INTO catalog_mutations (principal,request_id,operation,request_hash,nonce,result_id,result_version,result_definition_id,created_at)
            SELECT ?,?,'create_workflow',?,?,?,1,?,? WHERE EXISTS (
              SELECT 1 FROM product_areas a JOIN products p ON p.id = a.product_id
              WHERE a.id = ? AND a.archived_at IS NULL AND p.archived_at IS NULL)
            AND NOT EXISTS (SELECT 1 FROM catalog_mutations WHERE principal = ? AND request_id = ?)`,
          values: [context.principal, input.requestId, hash, nonce, id, definitionId, now, areaId, context.principal, input.requestId]
        }, {
          sql: `INSERT INTO product_workflows (id,product_id,area_id,name,name_key,version,author,created_at,updated_at)
            SELECT ?, a.product_id, a.id, ?, ?, 1, ?, ?, ? FROM product_areas a WHERE a.id = ? AND ${admitted}`,
          values: [id, input.name, catalogNameKey(input.name), context.principal, now, now, areaId, ...admission]
        }, {
          sql: `INSERT INTO workflow_definitions (id,workflow_id,sequence,name,behavior,expected_result,prerequisites,steps_json,search_text,author,created_at)
            SELECT ?,?,1,?,?,?,?,?,?,?,? WHERE ${admitted}`,
          values: [definitionId, id, input.name, input.behavior, input.expectedResult, content.prerequisites, JSON.stringify(input.steps), catalogNameKey(`${input.name} ${input.behavior}`), context.principal, now, ...admission]
        }]);
      } catch (error) { catalogWriteError(error, "product_workflows.area_id, product_workflows.name_key", "An active workflow already uses this name in this area.", "Choose a different workflow name."); }
      const receipt = await catalogReceipt(store, context.principal, input.requestId, hash);
      if (receipt) {
        const workflow = await one("SELECT product_id FROM product_workflows WHERE id = ?", [String(receipt.result_id)]);
        return { result: { id: String(receipt.result_id), version: Number(receipt.result_version), definitionId: String(receipt.result_definition_id), url: url(String(workflow!.product_id), String(receipt.result_id)) }, replayed: receipt.nonce !== nonce };
      }
      await parent(areaId);
      throw new CatalogError(409, "parent_archived", "The workflow’s area or product is archived.");
    }
  };
  const history = workflowHistory(store, context, workflows.getWorkflow);
  async function resolveCurrentWorkflows(raw: unknown): Promise<CurrentWorkflowBatch> {
    const { productId, workflowIds } = parseCatalog(currentWorkflowBatchSchema, raw);
    const ids = workflowIds.filter(id => z.uuid().safeParse(id).success).map(id => id.toLowerCase());
    const rows = ids.length ? await store.all(`${summarySelect} ${joins} WHERE w.product_id = ? AND w.id IN (${ids.map(() => "?").join(",")})`, [productId.toLowerCase(), ...ids]) : [];
    const found = new Map(rows.map(row => [String(row.id), entity(row)]));
    return { productId, items: workflowIds.map(workflowId => {
      if (!z.uuid().safeParse(workflowId).success) return { workflowId, status: "invalid" };
      const workflow = found.get(workflowId.toLowerCase());
      return workflow ? { workflowId, status: workflow.effectiveArchived ? "archived" : "resolved", workflow } : { workflowId, status: "unavailable" };
    }) };
  }
  async function resolveWorkflowDefinitions(raw: unknown): Promise<ExactDefinitionBatch> {
    const { productId, references } = parseCatalog(exactDefinitionBatchSchema, raw);
    const current = await resolveCurrentWorkflows({ productId, workflowIds: references.map(r => r.workflowId) });
    // The references are independent exact reads; reading them together keeps their order.
    const items: ExactDefinitionBatch["items"] = await Promise.all(references.map(async (reference, i) => {
      const match = current.items[i];
      if (!z.uuid().safeParse(reference.definitionId).success || match.status === "invalid") return { ...reference, status: "invalid" as const };
      if (!("workflow" in match)) return { ...reference, status: "unavailable" as const };
      try {
        const definition = await history.getWorkflowDefinition(match.workflow.id, reference.definitionId.toLowerCase());
        return { ...reference, status: match.status, workflow: match.workflow, definition };
      } catch (error) {
        if (!(error instanceof CatalogError) || error.status !== 404) throw error;
        return { ...reference, status: "unavailable" as const };
      }
    }));
    return { productId, items };
  }
  return { ...workflows, ...history, ...workflowLifecycle(store, context, workflows.getWorkflow), resolveCurrentWorkflows, resolveWorkflowDefinitions };
}
