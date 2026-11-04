import { z } from "zod";
import { suitePlanApprovalSchema } from "./suite-plan-bridge.js";
import { suiteCiDeliveryPolicySchema } from "./suite-ci-delivery.js";
import { suitePlanSchema } from "./suite-planning.js";

export const RECORDS_REPOSITORY = "synclyus/snc-spa";
export const RECORDS_WORKFLOW = ".github/workflows/e2e-evals.yml";
export const RECORDS_SUITES = ["syncly-smoke", "records-filter", "records-private-view"];
const sha = z.string().regex(/^[a-f0-9]{40}$/), digest = z.string().regex(/^[a-f0-9]{64}$/);
const positive = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const recordsDeclarationSchema = z.object({
  schemaVersion: z.literal(3), fixtureProfile: z.literal("owned-search-preview-api-crud/v1"), pr: positive, apiPr: positive,
  candidate: sha, apiCandidate: sha, origin: z.string(), apiOrigin: z.string(), graphqlUrl: z.string(),
  tenant: z.literal("syncly"), userId: z.literal("auth0|67fef3ba355994e428491a51"), approvalReference: z.string().min(1).max(300), previewRunId: positive
}).strict().superRefine((v, ctx) => {
  if (v.origin !== `https://pr-${v.pr}.next.syncly-dev.net` || v.apiOrigin !== `https://api-pr-${v.apiPr}.syncly-dev.net` || v.graphqlUrl !== `${v.apiOrigin}/graphql`) ctx.addIssue({ code: "custom", message: "Use canonical pilot preview origins." });
});
export const recordsApprovalArtifactSchema = z.object({
  schemaVersion: z.literal(1), kind: z.literal("independent_records_operator_approval"),
  approval: suitePlanApprovalSchema, policy: suiteCiDeliveryPolicySchema, plan: suitePlanSchema,
  declaration: recordsDeclarationSchema, runnerCommit: sha, approvalRunId: positive,
  operator: z.string().regex(/^[a-zA-Z0-9-]{1,39}$/),
  preview: z.object({
    publication: z.object({ candidate: sha, runId: positive, attempt: positive, url: z.string(), artifactId: positive, htmlDigest: digest }).strict(),
    api: z.object({ sessionId: z.string().min(1).max(200), expiresAt: positive, deployed: z.record(z.string(), z.unknown()) }).strict()
  }).strict(),
  pilotPrerequisite: z.object({ runId: z.literal(41901292921), artifactId: z.literal(13358166965), digest: z.literal("06cf82fdb6487356afab1bdd0c6feb0495e8f855acd93be5d3a5e875e34d5fba") }).strict()
}).strict();
export type RecordsApprovalArtifact = z.infer<typeof recordsApprovalArtifactSchema>;
