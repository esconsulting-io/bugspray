import { z } from "zod";
import { planningInputSchema, suitePlanningPolicySchema } from "./suite-planning.js";
import { registryBindingSchema, registryScopeSchema, registryRepository, suiteManifestSchema } from "./suite-registry.js";
export const planningCandidateSchema = z.object({ candidate: registryBindingSchema.shape.candidateCommit,
  pr: z.number().int().positive().max(2147483647), repository: registryRepository }).strict();
export const preparedPlanningSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("ready"), input: planningInputSchema, policy: suitePlanningPolicySchema,
    inventory: registryScopeSchema.extend(registryBindingSchema.shape).extend({ id: z.string().regex(/^[a-f0-9]{64}$/), importedAt: z.string(),
      manifest: suiteManifestSchema, catalogResolution: z.literal("not_requested") }).strict() }).strict(),
  z.object({ status: z.literal("blocked"), blockers: z.array(z.string().min(1).max(300)).min(1).max(30), plan: z.null() }).strict()
]);
export type PlanningCandidate = z.infer<typeof planningCandidateSchema>;
export type PreparedPlanning = z.infer<typeof preparedPlanningSchema>;
