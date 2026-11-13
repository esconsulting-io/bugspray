import { z } from "zod";
import { recordsDeclarationSchema, RECORDS_PROMOTED_SUITES, RECORDS_TEST_NAME_PREFIX } from "./records-pilot.js";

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
  fixtureProfile: z.literal("shared-dev-next-existing-records/v1"), tenant: recordsDeclarationSchema.shape.tenant, userId: recordsDeclarationSchema.shape.userId,
  backend: z.object({ kind: z.literal("dev-next"), deployment: stableDevNextDeploymentSchema }).strict()
}).strict().superRefine((d, ctx) => {
  if (d.origin !== `https://pr-${d.pr}.next.syncly-dev.net` || d.apiOrigin !== DEV_NEXT_ORIGIN || d.graphqlUrl !== `${DEV_NEXT_ORIGIN}/graphql`) ctx.addIssue({ code: "custom", message: "Use exact frontend and Dev Next origins." });
});
// A promoted rehearsal suite reports one fixed-shape cleanup receipt per test: no names, IDs or customer data.
const runOwnedReceiptSchema = z.object({ schemaVersion: z.literal(1), suiteId: z.enum(RECORDS_PROMOTED_SUITES), runId: z.uuid(),
  namePrefix: z.literal(RECORDS_TEST_NAME_PREFIX), identity: z.object({ tenant: z.string().min(1).max(100), userId: z.string().min(1).max(200) }).strict(),
  crmWriteback: z.union([z.object({ crm: z.null(), enabled: z.literal(false) }).strict(), z.object({ crm: z.enum(["salesforce", "hubspot"]), enabled: z.boolean() }).strict()]),
  ready: z.boolean(), reserved: z.number().int().min(0).max(100), cleaned: z.number().int().min(0).max(100), status: z.enum(["cleaned", "failed", "unknown"])
}).strict();
export const runOwnedReceiptsSchema = z.array(runOwnedReceiptSchema).max(20);
const resourceSchema = z.object({ kind: z.enum(["account", "view", "column-config"]), id: z.uuid(), name: z.string().min(1).max(300),
  accessType: z.literal("private").optional(), cleanup: z.enum(["deleted", "not_created", "unknown"]) }).strict();
export const sharedFixtureEvidenceSchema = z.object({ schemaVersion: z.literal(1), profile: z.literal("uuid-owned-records/v1"), receipts: z.array(z.object({
  suiteId: z.enum(["syncly-smoke", "records-filter", "records-private-view"]), leaseId: z.uuid(), prefix: z.string().max(100),
  identity: z.object({ tenant: z.string().min(1).max(100), userId: z.string().min(1).max(200) }).strict(),
  crmWriteback: z.object({ crm: z.null(), enabled: z.literal(false) }).strict(), journalPersisted: z.literal(true),
  status: z.enum(["cleaned", "failed", "unknown"]), resources: z.array(resourceSchema).max(5)
}).strict()).max(3), runOwned: runOwnedReceiptsSchema.optional() }).strict();
export type SharedFixtureEvidence = z.infer<typeof sharedFixtureEvidenceSchema>;

// Existing accounts are read-only references, never resources owned for deletion.
const selectionDigest = z.string().regex(/^[a-f0-9]{64}$/);
const readonlySelectionSchema = z.object({ mode: z.literal("existing-accounts-read-only"), sampleSize: z.literal(2), scopeCount: z.literal(2),
  selectionDigest, beforeDigest: selectionDigest, afterDigest: selectionDigest
}).strict().refine(s => s.selectionDigest === s.beforeDigest && s.selectionDigest === s.afterDigest, "Read-only account selection changed.");
const readonlyCrmObservationSchema = z.union([
  z.object({ crm: z.null(), enabled: z.literal(false) }).strict(),
  z.object({ crm: z.enum(["salesforce", "hubspot"]), enabled: z.boolean() }).strict()
]);
export const readonlySharedFixtureEvidenceSchema = z.object({ schemaVersion: z.literal(2), profile: z.literal("uuid-owned-private-views-readonly-accounts/v1"),
  receipts: z.array(sharedFixtureEvidenceSchema.shape.receipts.element.extend({
    crmWriteback: readonlyCrmObservationSchema, selection: readonlySelectionSchema, writeBoundary: z.literal("private-view-only/v1"),
    resources: z.array(resourceSchema.extend({ kind: z.enum(["view", "column-config"]), accessType: z.literal("private") })).max(3)
  }).strict()).max(3), runOwned: runOwnedReceiptsSchema.optional()
}).strict();
export const sharedFixtureEnvelopeSchema = z.union([sharedFixtureEvidenceSchema, readonlySharedFixtureEvidenceSchema]);
