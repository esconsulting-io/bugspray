import { currentWorkflowBatchSchema, exactDefinitionBatchSchema } from "../../shared/catalog-retrieval.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { archiveCatalogEntitySchema, restoreCatalogEntitySchema, createProductSchema, updateProductSchema, productListSchema, createProductWorkflowSchema, workflowListSchema, updateProductWorkflowSchema, moveProductWorkflowSchema, archiveProductWorkflowSchema, restoreProductWorkflowSchema } from "../../shared/catalog.js";

export function registerCatalogTools(server: McpServer, api: (path: string, init?: RequestInit) => Promise<unknown>) {
  const productId = z.string().min(1).max(200);
  for (const [name, path, schema, description] of [
    ["resolve_current_workflows", "resolve-current", currentWorkflowBatchSchema, "Resolve 1–50 stable workflow IDs within a required product to lightweight current summaries (no full expectations). Each input has an ordered resolved, archived (inactive), invalid, or unavailable result. Unavailable combines missing and out-of-scope references without disclosure. Record returned definition IDs when validating; intended coverage is not execution or pass evidence."],
    ["resolve_workflow_definitions", "resolve-definitions", exactDefinitionBatchSchema, "Retrieve 1–5 exact workflowId/definitionId pairs within a required product. Returns full saved expectations and current lifecycle context per reference. Never substitutes latest; invalid/unavailable pairs are explicit. Archived definitions remain readable but inactive. Requests exceeding bounds fail, never truncate."]
  ] as const) server.registerTool(name, { description, inputSchema: schema }, async (input: unknown) => call(() => api(`/product-workflows/${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) })));

  for (const entity of ["product", "product_area"] as const) for (const action of ["archive", "restore"] as const) {
    const key = entity === "product" ? "productId" : "areaId", route = entity === "product" ? "products" : "product-areas";
    server.registerTool(`${action}_${entity}`, {
      description: `${action === "archive" ? "Archive only this record; descendants become effectively archived without changing their independent state. History and direct links remain available." : "Restore only this record with active ancestors. Independently archived descendants remain archived. Optional name resolves a sibling collision atomically."} Supply expectedVersion and reuse requestId for retries.`,
      inputSchema: (action === "archive" ? archiveCatalogEntitySchema : restoreCatalogEntitySchema).extend({ [key]: productId })
    }, async input => { const { [key]: id, ...body } = input; return call(() => api(`/${route}/${encodeURIComponent(String(id))}/${action}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })); });
  }
  server.registerTool("list_products", {
    description: "List active products with a bounded continuation cursor. Set includeArchived to true for explicit archived lookup. Products describe application identity, not QA results.", inputSchema: productListSchema
  }, async input => call(() => api(`/products?${new URLSearchParams(Object.entries(input).map(([k, v]) => [k, String(v)]))}`)));
  server.registerTool("get_product", {
    description: "Read one product by its stable ID, including its direct UI link and authoring capabilities.", inputSchema: z.object({ productId }).strict()
  }, async ({ productId: id }) => call(() => api(`/products/${encodeURIComponent(id)}`)));
  server.registerTool("create_product", {
    description: "Create a product with a required name and optional description. Reuse requestId when retrying the same save.", inputSchema: createProductSchema
  }, async input => call(() => api("/products", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) })));
  server.registerTool("update_product", {
    description: "Edit a product using its last-read expectedVersion. Reuse requestId for retries; conflicts require re-reading.", inputSchema: updateProductSchema.safeExtend({ productId })
  }, async ({ productId: id, ...input }) => call(() => api(`/products/${encodeURIComponent(id)}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) })));
  server.registerTool("list_product_areas", {
    description: "List active areas within a product using a bounded cursor scoped to that product and filter. Set includeArchived to true for explicit archived lookup with own and inherited state.", inputSchema: productListSchema.extend({ productId })
  }, async ({ productId: id, ...input }) => call(() => api(`/products/${encodeURIComponent(id)}/areas?${new URLSearchParams(Object.entries(input).map(([k,v]) => [k,String(v)]))}`)));
  server.registerTool("get_product_area", {
    description: "Read an area by stable ID, with immutable productId and direct UI link. Optional productId checks hierarchy.", inputSchema: z.object({ areaId: productId, productId: productId.optional() }).strict()
  }, async ({ areaId, productId: parent }) => call(() => api(`/product-areas/${encodeURIComponent(areaId)}${parent ? `?productId=${encodeURIComponent(parent)}` : ""}`)));
  server.registerTool("create_product_area", {
    description: "Create a named area under an active product. Names are unique within the product. Reuse requestId on retries.", inputSchema: createProductSchema.extend({ productId })
  }, async ({ productId: id, ...input }) => call(() => api(`/products/${encodeURIComponent(id)}/areas`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) })));
  server.registerTool("update_product_area", {
    description: "Edit area name or description using last-read expectedVersion and a retry requestId. Product ownership cannot change.", inputSchema: updateProductSchema.safeExtend({ areaId: productId })
  }, async ({ areaId, ...input }) => call(() => api(`/product-areas/${encodeURIComponent(areaId)}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) })));

  server.registerTool("list_product_workflows", {
    description: "Search current workflow names and behavior with a trimmed literal query (max 120 characters), within required productId and optional same-product areaId. Limit defaults to 20, maximum 100. Return items and nextCursor; resume with identical product/area/query/archival filters. Pages are live reads in (name_key,id) order, not a snapshot: deduplicate stable IDs if records change. Set includeArchived to true for explicit archived lookup with ancestor context. Retrieve full expectations with get_product_workflow; no QA outcome is implied.", inputSchema: workflowListSchema
  }, async input => call(() => api(`/product-workflows?${new URLSearchParams(Object.entries(input).map(([k,v]) => [k,String(v)]))}`)));
  server.registerTool("get_product_workflow", {
    description: "Read a workflow’s full current immutable definition, parent context, stable workflow/definition IDs and direct UI link. Optional productId checks hierarchy. Steps and videos may be empty.", inputSchema: z.object({ workflowId: productId, productId: productId.optional() }).strict()
  }, async ({ workflowId, productId: parent }) => call(() => api(`/product-workflows/${encodeURIComponent(workflowId)}${parent ? `?productId=${encodeURIComponent(parent)}` : ""}`)));
  server.registerTool("create_product_workflow", {
    description: "Create a workflow and its first immutable definition together under an active area. Requires name, behavior and expectedResult; prerequisites and ordered steps are optional, videos are unnecessary. Names are unique within the area. Reuse requestId for retries. Does not execute tests or record QA results.", inputSchema: createProductWorkflowSchema.safeExtend({ areaId: productId })
  }, async ({ areaId, ...input }) => call(() => api(`/product-areas/${encodeURIComponent(areaId)}/workflows`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) })));

  server.registerTool("update_product_workflow", {
    description: "Save workflow expectation edits using last-read expectedVersion (row version) and requestId for retries. Real changes append an immutable saved definition; identical content retains identifiers. Clear prerequisites with null and steps with []. Stale drafts must be reconciled before a new save.", inputSchema: updateProductWorkflowSchema.extend({ workflowId: productId })
  }, async ({ workflowId, ...input }) => call(() => api(`/product-workflows/${encodeURIComponent(workflowId)}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) })));
  for (const [action, schema, description] of [
    ["move", moveProductWorkflowSchema, "Move to an active area in the same immutable product. Preserves workflow ID, link and saved versions. Same-area moves are no-ops."],
    ["archive", archiveProductWorkflowSchema, "Archive an active workflow, removing it from active discovery. Direct detail and history remain readable; no deletion."],
    ["restore", restoreProductWorkflowSchema, "Restore with active ancestors and a free sibling name. Optional name resolves a collision atomically and appends a saved definition only when renamed."]
  ] as const) server.registerTool(`${action}_product_workflow`, {
    description: `${description} Supply last-read expectedVersion and reuse requestId for retries.`, inputSchema: schema.extend({ workflowId: productId })
  }, async ({ workflowId, ...input }: { workflowId: string; requestId: string; expectedVersion: number; areaId?: string; name?: string }) => call(() => api(`/product-workflows/${encodeURIComponent(workflowId)}/${action}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) })));
  server.registerTool("list_workflow_definitions", {
    description: "Read a bounded page of immutable saved versions, newest first. Cursor belongs to this workflow. Sequence orders saved versions; it is distinct from the workflow edit-lock version.", inputSchema: productListSchema.extend({ workflowId: productId })
  }, async ({ workflowId, ...input }) => call(() => api(`/product-workflows/${encodeURIComponent(workflowId)}/definitions?${new URLSearchParams(Object.entries(input).map(([k,v]) => [k,String(v)]))}`)));
  server.registerTool("get_workflow_definition", {
    description: "Read the exact workflowId/definitionId saved expectation pair. A missing or wrong-workflow reference is unavailable (404); never substitutes latest. Read current row version using get_product_workflow before editing.", inputSchema: z.object({ workflowId: productId, definitionId: productId }).strict()
  }, async ({ workflowId, definitionId }) => call(() => api(`/product-workflows/${encodeURIComponent(workflowId)}/definitions/${encodeURIComponent(definitionId)}`)));

}
async function call(operation: () => Promise<unknown>) {
  try { const result = await operation() as Record<string, unknown>; return { content: [{ type: "text" as const, text: JSON.stringify(result) }], structuredContent: result }; }
  catch (error) {
    const e = error as Error & { status?: number; code?: string; fieldErrors?: unknown; conflict?: unknown };
    const result = { error: e.message, ...(e.status ? { status: e.status } : {}), ...(e.code ? { code: e.code } : {}), ...(e.fieldErrors ? { fieldErrors: e.fieldErrors } : {}), ...(e.conflict ? { conflict: e.conflict } : {}) };
    return { isError: true, content: [{ type: "text" as const, text: JSON.stringify(result) }], structuredContent: result };
  }
}
