import { z } from "zod";
import { registryScopeSchema } from "./suite-registry.js";
import { workflowDefinitionSchema } from "./catalog.js";

export const planningCatalogSchema = z.object({
  scope: registryScopeSchema,
  status: z.enum(["available", "unavailable", "budget_exhausted"]),
  omittedWorkflowCount: z.number().int().min(0).max(5000),
  items: z.array(z.object({
    workflowId: z.uuid(), definitionId: z.uuid().nullable(),
    status: z.enum(["resolved", "archived", "unavailable", "budget_exhausted"]),
    summary: z.object({ name: z.string().max(200), areaId: z.uuid(), areaName: z.string().max(200), currentDefinitionId: z.uuid(),
      effectiveArchived: z.boolean() }).strict().optional(),
    // Saved text expectations only. Video identities are provenance, never draft ingestion.
    definition: workflowDefinitionSchema.omit({ videos: true, author: true, createdAt: true }).strict().optional(),
    videoIds: z.array(z.uuid()).max(100).optional()
  }).strict()).max(100)
}).strict();
export type PlanningCatalog = z.infer<typeof planningCatalogSchema>;
