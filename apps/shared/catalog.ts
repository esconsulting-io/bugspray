import { z } from "zod";
import { catalogVideoSchema } from "./catalog-videos.js";

export const catalogName = z.string().trim().min(1, "Enter a name.").max(200);
export const catalogDescription = z.string().max(4000).nullable();
export const catalogRequestId = z.string().min(1).max(128);
export const catalogVersion = z.number().int().positive();
export const createProductSchema = z.object({ requestId: catalogRequestId, name: catalogName, description: catalogDescription.optional() }).strict();
export const updateProductSchema = z.object({ requestId: catalogRequestId, expectedVersion: catalogVersion, name: catalogName.optional(), description: catalogDescription.optional() }).strict()
  .refine(value => value.name !== undefined || value.description !== undefined, "Change the name or description.");
export const productListSchema = z.object({ includeArchived: z.enum(["true", "false"]).optional(), limit: z.coerce.number().int().min(1).max(100).default(20), cursor: z.string().max(16384).optional() }).strict();
export const workflowContentSchema = z.object({ name: catalogName, behavior: z.string().min(1).max(16000).refine(value => value.trim().length > 0, "Enter behavior."), expectedResult: z.string().min(1).max(16000).refine(value => value.trim().length > 0, "Enter an expected result."), prerequisites: z.string().max(8000).nullable().optional(), steps: z.array(z.string().min(1).max(2000).refine(value => value.trim().length > 0, "Enter step text.")).max(100).default([]) }).strict()
  .refine(value => new TextEncoder().encode(JSON.stringify({ name: value.name, behavior: value.behavior, expectedResult: value.expectedResult, prerequisites: value.prerequisites ?? null, steps: value.steps })).byteLength <= 256 * 1024, "Workflow content exceeds 256 KiB.");
export const createProductWorkflowSchema = workflowContentSchema.safeExtend({ requestId: catalogRequestId });
export const updateProductWorkflowSchema = z.object({ requestId: catalogRequestId, expectedVersion: catalogVersion, name: catalogName.optional(), behavior: workflowContentSchema.shape.behavior.optional(), expectedResult: workflowContentSchema.shape.expectedResult.optional(), prerequisites: workflowContentSchema.shape.prerequisites, steps: workflowContentSchema.shape.steps.removeDefault().optional() }).strict();
export const workflowListSchema = productListSchema.extend({
  productId: z.string().min(1),
  areaId: z.string().min(1).optional(),
  query: z.string().trim().max(120).optional(),
  includeArchived: z.union([z.boolean(), z.enum(["true", "false"])]).transform(value => value === true || value === "true").default(false),
  // HTTP supplies strings; MCP may supply native numbers. Reject coercible non-numbers.
  limit: z.union([z.number(), z.string().regex(/^\d+$/).transform(Number)]).pipe(z.number().int().min(1).max(100)).default(20),
  cursor: z.string().min(1).max(16384).regex(/^[A-Za-z0-9_-]+$/).optional()
});
export const catalogCapabilitiesSchema = z.object({ canArchiveProduct: z.boolean().optional(), canRestoreProduct: z.boolean().optional(), canArchiveArea: z.boolean().optional(), canRestoreArea: z.boolean().optional(), canCreateProduct: z.boolean(), canUpdateProduct: z.boolean(), canCreateArea: z.boolean().default(false), canUpdateArea: z.boolean().default(false), canCreateWorkflow: z.boolean().optional(), canUpdateWorkflow: z.boolean().optional(), canMoveWorkflow: z.boolean().optional(), canArchiveWorkflow: z.boolean().optional(), canRestoreWorkflow: z.boolean().optional() });
const identity = { archivedAncestors: z.array(z.object({ id: z.string(), kind: z.enum(["product", "area"]), name: z.string() })).default([]), id: z.string(), name: z.string(), description: z.string().nullable(), ownArchivedAt: z.string().nullable(), effectiveArchived: z.boolean(), version: catalogVersion, author: z.string(), createdAt: z.string(), updatedAt: z.string(), url: z.string(), capabilities: catalogCapabilitiesSchema };
export const productSchema = z.object({ ...identity, areaCount: z.number().int().nonnegative().default(0), workflowCount: z.number().int().nonnegative().default(0) });
export const productAreaSchema = productSchema.extend({ productId: z.string() });
export const productAreaListResponseSchema = z.object({ items: z.array(productAreaSchema), nextCursor: z.string().nullable(), capabilities: catalogCapabilitiesSchema });
export const createProductAreaSchema = createProductSchema;
export const updateProductAreaSchema = updateProductSchema;
export const productListResponseSchema = z.object({ items: z.array(productSchema), nextCursor: z.string().nullable(), capabilities: catalogCapabilitiesSchema });
export const catalogMutationResponseSchema = z.object({ result: z.object({ id: z.string(), version: catalogVersion, definitionId: z.string().optional(), url: z.string() }), replayed: z.boolean() });
export type Product = z.infer<typeof productSchema>;
export type ProductArea = z.infer<typeof productAreaSchema>;
export type ProductAreaList = z.infer<typeof productAreaListResponseSchema>;
export const workflowDefinitionSchema = z.object({ id: z.string(), workflowId: z.string(), sequence: catalogVersion, name: z.string(), behavior: z.string(), expectedResult: z.string(), prerequisites: z.string().nullable(), steps: z.array(z.string()), videos: z.array(catalogVideoSchema), author: z.string(), createdAt: z.string() });
export const productWorkflowSchema = z.object({ ...identity, productId: z.string(), areaId: z.string(), productName: z.string(), areaName: z.string(), definitionId: z.string(), sequence: catalogVersion }).omit({ description: true });
export const workflowDetailSchema = productWorkflowSchema.extend({ definition: workflowDefinitionSchema });
export const workflowListResponseSchema = z.object({ items: z.array(productWorkflowSchema), nextCursor: z.string().nullable() });
export type ProductWorkflow = z.infer<typeof productWorkflowSchema>;
export type WorkflowDetail = z.infer<typeof workflowDetailSchema>;
export type WorkflowList = z.infer<typeof workflowListResponseSchema>;
export type WorkflowDefinition = z.infer<typeof workflowDefinitionSchema>;
export type CatalogMutation = z.infer<typeof catalogMutationResponseSchema>;
export type ProductList = z.infer<typeof productListResponseSchema>;
export function catalogNameKey(name: string) { return name.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase(); }

export const workflowDefinitionListSchema = z.object({ workflowId: z.string(), version: catalogVersion, currentDefinitionId: z.string(), items: z.array(workflowDefinitionSchema), nextCursor: z.string().nullable() });
export type WorkflowDefinitionList = z.infer<typeof workflowDefinitionListSchema>;

export const workflowDefinitionDetailSchema = workflowDefinitionSchema.extend({ version: catalogVersion, currentDefinitionId: z.string(), url: z.string() });

export type WorkflowDefinitionDetail = z.infer<typeof workflowDefinitionDetailSchema>;

export const archiveCatalogEntitySchema = z.object({ requestId: catalogRequestId, expectedVersion: catalogVersion }).strict();
export const restoreCatalogEntitySchema = archiveCatalogEntitySchema.extend({ name: catalogName.optional() });

export const archiveProductWorkflowSchema = archiveCatalogEntitySchema;
export const moveProductWorkflowSchema = archiveProductWorkflowSchema.extend({ areaId: z.string().min(1) });
export const restoreProductWorkflowSchema = restoreCatalogEntitySchema;
