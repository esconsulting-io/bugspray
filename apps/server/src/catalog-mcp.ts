import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { createProductSchema, updateProductSchema, productListSchema, createProductWorkflowSchema, workflowListSchema } from "../../shared/catalog.js";

export function registerCatalogTools(server: McpServer, api: (path: string, init?: RequestInit) => Promise<unknown>) {
  const productId = z.string().min(1).max(200);
  server.registerTool("list_products", {
    description: "List active products with a bounded continuation cursor. Products describe application identity, not QA results.", inputSchema: productListSchema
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
    description: "List active areas within a product using a bounded cursor scoped to that product.", inputSchema: productListSchema.extend({ productId })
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
    description: "List current active workflow identities within a required product and optional area, using a bounded scope-bound cursor. Retrieve full expectations with get_product_workflow; no QA outcome is implied.", inputSchema: workflowListSchema
  }, async input => call(() => api(`/product-workflows?${new URLSearchParams(Object.entries(input).map(([k,v]) => [k,String(v)]))}`)));
  server.registerTool("get_product_workflow", {
    description: "Read a workflow’s full current immutable definition, parent context, stable workflow/definition IDs and direct UI link. Optional productId checks hierarchy. Steps and videos may be empty.", inputSchema: z.object({ workflowId: productId, productId: productId.optional() }).strict()
  }, async ({ workflowId, productId: parent }) => call(() => api(`/product-workflows/${encodeURIComponent(workflowId)}${parent ? `?productId=${encodeURIComponent(parent)}` : ""}`)));
  server.registerTool("create_product_workflow", {
    description: "Create a workflow and its first immutable definition together under an active area. Requires name, behavior and expectedResult; prerequisites and ordered steps are optional, videos are unnecessary. Names are unique within the area. Reuse requestId for retries. Does not execute tests or record QA results.", inputSchema: createProductWorkflowSchema.safeExtend({ areaId: productId })
  }, async ({ areaId, ...input }) => call(() => api(`/product-areas/${encodeURIComponent(areaId)}/workflows`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) })));

}
async function call(operation: () => Promise<unknown>) {
  try { const result = await operation() as Record<string, unknown>; return { content: [{ type: "text" as const, text: JSON.stringify(result) }], structuredContent: result }; }
  catch (error) {
    const e = error as Error & { status?: number; code?: string; fieldErrors?: unknown; conflict?: unknown };
    const result = { error: e.message, ...(e.status ? { status: e.status } : {}), ...(e.code ? { code: e.code } : {}), ...(e.fieldErrors ? { fieldErrors: e.fieldErrors } : {}), ...(e.conflict ? { conflict: e.conflict } : {}) };
    return { isError: true, content: [{ type: "text" as const, text: JSON.stringify(result) }], structuredContent: result };
  }
}
