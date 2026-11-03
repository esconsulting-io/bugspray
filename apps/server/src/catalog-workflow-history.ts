import { catalogNameKey, productListSchema, updateProductWorkflowSchema, workflowContentSchema, type WorkflowDetail, type WorkflowDefinition } from "../../shared/catalog.js";
import { base64Url } from "../../shared/crypto.js";
import { catalogCursor } from "./catalog-pagination.js";
import { CatalogError, catalogReceipt, catalogWriteError, parseCatalog, type CatalogContext } from "./catalog-common.js";
import type { CatalogStore, CatalogRow, CatalogCommand } from "./catalog-store.js";

function definition(row: CatalogRow): WorkflowDefinition {
  return { id: String(row.id), workflowId: String(row.workflow_id), sequence: Number(row.sequence), name: String(row.name),
    behavior: String(row.behavior), expectedResult: String(row.expected_result), prerequisites: row.prerequisites === null ? null : String(row.prerequisites),
    steps: JSON.parse(String(row.steps_json)), videos: [], author: String(row.author), createdAt: String(row.created_at) };
}

export function workflowHistory(store: CatalogStore, context: CatalogContext, getWorkflow: (id: string) => Promise<WorkflowDetail>) {
  async function result(receipt: CatalogRow, replayed: boolean) {
    const current = await getWorkflow(String(receipt.result_id));
    return { result: { id: current.id, version: Number(receipt.result_version), definitionId: String(receipt.result_definition_id), url: current.url }, replayed };
  }
  return {
    async getWorkflowDefinition(workflowId: string, definitionId: string) {
      const row = (await store.all(`SELECT d.*, w.version, w.product_id, (SELECT id FROM workflow_definitions WHERE workflow_id = w.id ORDER BY sequence DESC LIMIT 1) AS current_definition_id FROM workflow_definitions d JOIN product_workflows w ON w.id = d.workflow_id WHERE d.workflow_id = ? AND d.id = ?`, [workflowId, definitionId]))[0];
      if (!row) throw new CatalogError(404, "not_found", "Saved version not found in this workflow.");
      return { ...definition(row), version: Number(row.version), currentDefinitionId: String(row.current_definition_id), url: new URL(`/products/${encodeURIComponent(String(row.product_id))}/workflows/${encodeURIComponent(workflowId)}?definitionId=${encodeURIComponent(definitionId)}`, context.baseUrl).href };
    },
    async listWorkflowDefinitions(workflowId: string, raw: unknown = {}) {
      const { limit, cursor } = parseCatalog(productListSchema, raw);
      const current = await getWorkflow(workflowId);
      const scope = `definitions:v1:${workflowId}`, after = catalogCursor(cursor, scope);
      if (after && (!/^[1-9]\d*$/.test(after[1]) || !Number.isSafeInteger(Number(after[1])))) throw new CatalogError(400, "invalid_cursor", "Invalid saved-version page.");
      const rows = await store.all(`SELECT * FROM workflow_definitions WHERE workflow_id = ? ${after ? "AND sequence < ?" : ""} ORDER BY sequence DESC LIMIT ?`, [workflowId, ...(after ? [Number(after[1])] : []), limit + 1]);
      const page = rows.slice(0, limit), last = page.at(-1);
      return { workflowId, version: current.version, currentDefinitionId: current.definitionId, items: page.map(definition), nextCursor: rows.length > limit && last ? base64Url(new TextEncoder().encode(JSON.stringify([scope, String(last.sequence), String(last.id)]))) : null };
    },
    async updateWorkflow(id: string, raw: unknown) {
      if (!context.canWrite) throw new CatalogError(403, "forbidden", "Your Bugspray role cannot edit the catalog.");
      const input = parseCatalog(updateProductWorkflowSchema, raw);
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify({ operation: "update_workflow", id, ...input })));
      const hash = Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, "0")).join("");
      const previousReceipt = await catalogReceipt(store, context.principal, input.requestId, hash);
      if (previousReceipt) return result(previousReceipt, true);
      const current = await getWorkflow(id), old = current.definition;
      const content = parseCatalog(workflowContentSchema, { name: input.name ?? old.name, behavior: input.behavior ?? old.behavior,
        expectedResult: input.expectedResult ?? old.expectedResult, prerequisites: input.prerequisites === undefined ? old.prerequisites : input.prerequisites, steps: input.steps ?? old.steps });
      const changed = content.name !== old.name || content.behavior !== old.behavior || content.expectedResult !== old.expectedResult || content.prerequisites !== old.prerequisites || JSON.stringify(content.steps) !== JSON.stringify(old.steps);
      const definitionId = changed ? crypto.randomUUID() : old.id, version = input.expectedVersion + (changed ? 1 : 0);
      const nonce = crypto.randomUUID(), now = new Date().toISOString(), admission = [context.principal, input.requestId, nonce];
      const admitted = "EXISTS (SELECT 1 FROM catalog_mutations WHERE principal = ? AND request_id = ? AND nonce = ?)";
      const commands: CatalogCommand[] = [{
        sql: `INSERT INTO catalog_mutations(principal,request_id,operation,request_hash,nonce,result_id,result_version,result_definition_id,created_at)
          SELECT ?,?,'update_workflow',?,?,?,?,?,? WHERE EXISTS (
            SELECT 1 FROM product_workflows w JOIN product_areas a ON a.id = w.area_id JOIN products p ON p.id = w.product_id
            WHERE w.id = ? AND w.version = ? AND w.archived_at IS NULL AND a.archived_at IS NULL AND p.archived_at IS NULL)
          AND NOT EXISTS (SELECT 1 FROM catalog_mutations WHERE principal = ? AND request_id = ?)`,
        values: [context.principal, input.requestId, hash, nonce, id, version, definitionId, now, id, input.expectedVersion, context.principal, input.requestId]
      }];
      if (changed) commands.push({
        sql: `UPDATE product_workflows SET name = ?, name_key = ?, version = version + 1, updated_at = ? WHERE id = ? AND version = ? AND ${admitted}`,
        values: [content.name, catalogNameKey(content.name), now, id, input.expectedVersion, ...admission]
      }, {
        sql: `INSERT INTO workflow_definitions(id,workflow_id,sequence,name,behavior,expected_result,prerequisites,steps_json,search_text,author,created_at)
          SELECT ?,?,?,?,?,?,?,?,?,?,? WHERE ${admitted}`,
        values: [definitionId, id, old.sequence + 1, content.name, content.behavior, content.expectedResult, content.prerequisites ?? null, JSON.stringify(content.steps), catalogNameKey(`${content.name} ${content.behavior}`), context.principal, now, ...admission]
      }, {
        // Preserve associations and their original illustrated definition when media is added.
        // This extension point copies metadata only; it never invents attachments or video bytes.
        sql: `INSERT INTO workflow_definition_videos(definition_id,artifact_id,illustrated_definition_id,title,note,captured_at,capture_context,author,created_at,display_order)
          SELECT ?,artifact_id,illustrated_definition_id,title,note,captured_at,capture_context,author,created_at,display_order
          FROM workflow_definition_videos WHERE definition_id = ? AND ${admitted}`,
        values: [definitionId, old.id, ...admission]
      });
      try { await store.batch(commands); }
      catch (error) { catalogWriteError(error, "product_workflows.area_id, product_workflows.name_key", "An active workflow already uses this name in this area.", "Choose a different workflow name."); }
      const receipt = await catalogReceipt(store, context.principal, input.requestId, hash);
      if (receipt) return result(receipt, receipt.nonce !== nonce);
      const latest = await getWorkflow(id);
      if (latest.version !== input.expectedVersion) throw new CatalogError(409, "version_conflict", "This workflow changed. Your draft can be reconciled with the current saved version.", undefined, { currentVersion: latest.version });
      throw new CatalogError(409, "parent_archived", "This workflow or its product or area is archived.");
    }
  };
}
