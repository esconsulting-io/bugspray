import { z } from "zod";
import { planningIdentitySchema, suitePlanSchema } from "./suite-planning.js";
import { planningCandidateSchema } from "./suite-planning-coordinator.js";
import { suiteCiEnvironmentSchema, suiteCiRequestSchema } from "./suite-ci.js";

export const SUITE_PLAN_MAX_BYTES = 512 * 1024;
export const plannerFailureReasonSchema = z.enum(["stale_candidate_input_inventory_or_policy", "current_identity_unavailable", "sampling_host_unavailable", "model_input_unavailable_or_stale", "request_budget_exhausted", "response_budget_exhausted", "model_timeout", "model_incomplete_response", "model_or_input_failure"]);
export const plannerOutcomeSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("available"), output: z.unknown() }).strict(),
  z.object({ status: z.enum(["unavailable", "budget_exhausted"]), reason: plannerFailureReasonSchema.optional(),
    modelVersion: z.string().trim().min(1).max(4000).optional(), promptVersion: z.string().trim().min(1).max(4000).optional() }).strict()
]);
export const saveSuitePlanSchema = z.object({ request: planningCandidateSchema, identity: planningIdentitySchema,
  expectedPlanId: suitePlanSchema.shape.id, planner: plannerOutcomeSchema }).strict();
// An independently trusted operator/provider supplies this record, never an API/model body.
export const suitePlanApprovalSchema = z.object({
  planId: suitePlanSchema.shape.id, identity: planningIdentitySchema,
  pullRequestNumber: suiteCiRequestSchema.shape.pullRequestNumber,
  policyDigest: suitePlanSchema.shape.id,
  environment: suiteCiEnvironmentSchema,
  attempt: suiteCiRequestSchema.shape.attempt,
  approvedAt: z.iso.datetime(), expiresAt: z.iso.datetime()
}).strict();
export type PlannerOutcome = z.infer<typeof plannerOutcomeSchema>;
export type SaveSuitePlan = z.infer<typeof saveSuitePlanSchema>;
export type SuitePlanApproval = z.infer<typeof suitePlanApprovalSchema>;
