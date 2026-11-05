import { z } from "zod";
import { recordsDeclarationSchema } from "./records-pilot.js";

export const DEV_NEXT_ORIGIN = "https://api.next.syncly-dev.net";
const sha = z.string().regex(/^[a-f0-9]{40}$/), positive = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const devNextBackendSchema = z.object({ kind: z.literal("dev-next"), origin: z.literal(DEV_NEXT_ORIGIN) }).strict();
const pairedFields = { kind: z.literal("api-pr"), apiPr: positive, origin: z.string() };
const validPair = (b: { apiPr: number; origin: string }) => b.origin === `https://api-pr-${b.apiPr}.syncly-dev.net`;
export const selectedBackendSchema = z.union([devNextBackendSchema, z.object(pairedFields).strict().refine(validPair, "Use the actual paired API PR origin.")]);
const { schemaVersion: _version, apiPr: _apiPr, apiCandidate: _apiCandidate, fixtureProfile: _profile, tenant: _tenant, userId: _user, ...declarationFields } = recordsDeclarationSchema.shape;
export const defaultPublicationSchema = z.object({ schemaVersion: z.literal(2), candidate: sha, pullRequestNumber: positive, previewRunId: positive, backend: selectedBackendSchema }).strict();
// Ordinary API endpoint validates existing deployment environment; no fake image/PR/session proof.
export const devNextDeploymentSchema = z.object({ schemaVersion: z.literal(1), kind: z.literal("dev-next"), repository: z.literal("SynclyUS/api"),
  origin: z.literal(DEV_NEXT_ORIGIN), servedCommit: sha, deployedAt: z.iso.datetime(), observedAt: z.iso.datetime(),
  proof: z.literal("runtime-deployment-environment") }).strict();
export const stableDevNextDeploymentSchema = devNextDeploymentSchema.omit({ observedAt: true });
export const sharedRecordsDeclarationSchema = z.object({ ...declarationFields, schemaVersion: z.literal(4),
  fixtureProfile: z.literal("shared-dev-next-native/v1"), tenant: recordsDeclarationSchema.shape.tenant, userId: recordsDeclarationSchema.shape.userId,
  backend: z.object({ kind: z.literal("dev-next"), deployment: stableDevNextDeploymentSchema }).strict()
}).strict().superRefine((d, ctx) => {
  if (d.origin !== `https://pr-${d.pr}.next.syncly-dev.net` || d.apiOrigin !== DEV_NEXT_ORIGIN || d.graphqlUrl !== `${DEV_NEXT_ORIGIN}/graphql`) ctx.addIssue({ code: "custom", message: "Use exact frontend and Dev Next origins." });
});
const resourceSchema = z.object({ kind: z.enum(["account", "view", "column-config"]), id: z.uuid(), name: z.string().min(1).max(300),
  accessType: z.literal("private").optional(), cleanup: z.enum(["deleted", "not_created", "unknown"]) }).strict();
export const sharedFixtureEvidenceSchema = z.object({ schemaVersion: z.literal(1), profile: z.literal("uuid-owned-records/v1"), receipts: z.array(z.object({
  suiteId: z.enum(["syncly-smoke", "records-filter", "records-private-view"]), leaseId: z.uuid(), prefix: z.string().max(100),
  identity: z.object({ tenant: z.string().min(1).max(100), userId: z.string().min(1).max(200) }).strict(),
  crmWriteback: z.object({ crm: z.null(), enabled: z.literal(false) }).strict(), journalPersisted: z.literal(true),
  status: z.enum(["cleaned", "failed", "unknown"]), resources: z.array(resourceSchema).max(5)
}).strict()).max(3) }).strict();
export type SharedFixtureEvidence = z.infer<typeof sharedFixtureEvidenceSchema>;
