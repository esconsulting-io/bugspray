import { z } from "zod";
import type { ProductWorkflow, WorkflowDefinitionDetail } from "./catalog.js";

// Invalid bounded strings get an explicit per-reference result. Malformed envelopes fail.
const reference = z.string().max(200);
export const currentWorkflowBatchSchema = z.object({ productId: z.uuid(), workflowIds: z.array(reference).min(1).max(50) }).strict();
export const exactDefinitionBatchSchema = z.object({ productId: z.uuid(), references: z.array(z.object({ workflowId: reference, definitionId: reference }).strict()).min(1).max(5) }).strict();
export type WorkflowReferenceResult = { workflowId: string } & (
  { status: "resolved" | "archived"; workflow: ProductWorkflow } |
  { status: "invalid" | "unavailable" }
);
export type CurrentWorkflowBatch = { productId: string; items: WorkflowReferenceResult[] };
export type ExactDefinitionResult = { workflowId: string; definitionId: string } & (
  { status: "resolved" | "archived"; workflow: ProductWorkflow; definition: WorkflowDefinitionDetail } |
  { status: "invalid" | "unavailable" }
);
export type ExactDefinitionBatch = { productId: string; items: ExactDefinitionResult[] };
export function isCatalogBatchRead(method: string, path: string) {
  return method === "POST" && ["/api/product-workflows/resolve-current", "/api/product-workflows/resolve-definitions"].includes(path);
}
