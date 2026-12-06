import { selectionPathsSchema } from "./suite-planning.js";
import { z } from "zod";
import { registryScopeSchema } from "./suite-registry.js";
import { devNextBackendSchema, sharedRecordsDeclarationSchema } from "./devnext-default.js";
import { recordsDeclarationSchema } from "./records-pilot.js";
import { registeredSuitesPolicySchema } from "./registered-suites.js";

export const AUTOMATIC_PR_POLICY_PATH = ".bugspray/automatic-execution-policy.json";
export const AUTOMATIC_PR_CHECK = "Bugspray / registered suites";
export const automaticPrActions = ["opened", "reopened", "ready_for_review", "synchronize"] as const;
const sha = z.string().regex(/^[a-f0-9]{40}$/), digest = z.string().regex(/^[a-f0-9]{64}$/);
export const standingExecutionPolicyV1Schema = z.object({
  schemaVersion: z.literal(1), policyId: z.literal("syncly-records-full/v1"), enabled: z.boolean(),
  scope: registryScopeSchema, repositoryId: z.literal(341532874), baseBranch: z.literal("main"),
  runner: z.object({ workflow: z.literal(".github/workflows/e2e-evals.yml"), ref: z.literal("refs/heads/main") }).strict(),
  allowedEventActions: z.tuple([z.literal("opened"), z.literal("reopened"), z.literal("ready_for_review"), z.literal("synchronize")]),
  observationSuiteIds: z.tuple([z.literal("syncly-smoke"), z.literal("records-filter"), z.literal("records-private-view")]),
  mandatorySuiteIds: z.tuple([z.literal("syncly-smoke")]), maxAttempts: z.literal(1),
  expiresAt: z.iso.datetime().nullable(),
  dispatcher: z.object({ id: z.number().int().positive(), login: z.string().regex(/^[a-zA-Z0-9-]{1,39}(?:\[bot\])?$/), type: z.literal("Bot") }).strict().nullable(),
  allowedApiPrs: z.array(z.number().int().positive()).max(20).refine(v => new Set(v).size === v.length), defaultApiPr: z.number().int().positive().nullable(),
  fixtureProfile: z.literal("owned-search-preview-api-crud/v1"), tenant: z.literal("syncly"), userId: z.literal("auth0|67fef3ba355994e428491a51"),
  canSkip: z.literal(false), canAutoMerge: z.literal(false)
}).strict().refine(p => p.scope.workspaceId === "syncly" && p.scope.repository === "synclyus/snc-spa" && p.scope.productId === "87f62a55-8d3a-4a29-bad8-bbf07da8328e", "Policy must bind the registered Syncly product.");
const { schemaVersion: _version, policyId: _id, defaultApiPr: _default, allowedApiPrs: _allowlist, fixtureProfile: _profile, tenant: _tenant, userId: _user, ...defaultPolicyFields } = standingExecutionPolicyV1Schema.shape;
// Only the continuous v2 policy may widen observation to the reviewed promoted suites, in this order.
const standingObservationSchema = z.union([standingExecutionPolicyV1Schema.shape.observationSuiteIds,
  z.tuple([z.literal("syncly-smoke"), z.literal("records-filter"), z.literal("records-private-view"), z.literal("records-account-detail"),
    z.literal("records-opportunity-detail"), z.literal("tasks-completion-persistence"), z.literal("records-column-set-persistence"),
    z.literal("dashboard-layout-persistence"), z.literal("workflow-draft-persistence")])]);
export const standingExecutionPolicyV2Schema = z.object({ ...defaultPolicyFields, schemaVersion: z.literal(2), policyId: z.literal("syncly-records-full/v2"), observationSuiteIds: standingObservationSchema,
  defaultBackend: devNextBackendSchema.extend({ fixtureProfile: z.literal("shared-dev-next-existing-records/v1"), deploymentPath: z.literal("/.well-known/syncly-deployment.json") }),
  apiPrFixtureProfile: z.literal("owned-search-preview-api-crud/v1"), allowedApiPrs: z.union([z.literal("selected-ready"), standingExecutionPolicyV1Schema.shape.allowedApiPrs]),
  minimumApiPrRemainingSeconds: z.literal(720),
  tenant: standingExecutionPolicyV1Schema.shape.tenant, userId: standingExecutionPolicyV1Schema.shape.userId,
  // Reviewed on main: a PR whose every changed file matches runs no registered suite. The broker re-reads the
  // PR's files from GitHub against this list before it publishes that pass.
  nonRuntimePaths: selectionPathsSchema.optional()
}).strict().refine(p => p.scope.workspaceId === "syncly" && p.scope.repository === "synclyus/snc-spa" && p.scope.productId === "87f62a55-8d3a-4a29-bad8-bbf07da8328e", "Policy must bind the registered Syncly product.");
export const standingExecutionPolicySchema = z.union([standingExecutionPolicyV1Schema, standingExecutionPolicyV2Schema]);
export function standingPolicyReady(p: z.infer<typeof standingExecutionPolicySchema>, now: number) {
  if (!p.enabled || !p.dispatcher || (p.expiresAt !== null && Date.parse(p.expiresAt) <= now)) return false;
  return p.schemaVersion === 1 ? Boolean(p.expiresAt && p.defaultApiPr && p.allowedApiPrs.includes(p.defaultApiPr)) : Boolean(p.tenant && p.userId);
}
const standingAuthorizationV1Schema = z.object({ kind: z.literal("standing-policy"), schemaVersion: z.literal(1),
  policyId: z.literal("syncly-records-full/v1"), policyDigest: digest, declaration: recordsDeclarationSchema }).strict();
export const standingAuthorizationSchema = z.union([standingAuthorizationV1Schema,
  z.object({ kind: z.literal("standing-policy"), schemaVersion: z.literal(2), policyId: z.literal("syncly-records-full/v2"), policyDigest: digest, declaration: z.union([sharedRecordsDeclarationSchema, recordsDeclarationSchema]) }).strict()
]);
export const automaticPrSnapshotSchema = z.object({ number: z.number().int().positive(), state: z.enum(["open", "closed"]), draft: z.boolean(),
  base: z.object({ ref: z.string(), repo: z.object({ id: z.number().int().positive() }) }),
  head: z.object({ sha, repo: z.object({ id: z.number().int().positive() }).nullable() }),
  labels: z.array(z.object({ name: z.string() })).max(100).optional() });
// The flow accepts the Syncly standing policies and the tenant-configured registered-suites policy.
// Providers keep parsing only the kinds they implement.
export const automaticPrPolicySchema = z.union([standingExecutionPolicyV1Schema, standingExecutionPolicyV2Schema, registeredSuitesPolicySchema]);
export type AutomaticPrPolicy = z.infer<typeof automaticPrPolicySchema>;
export function automaticPolicyReady(p: AutomaticPrPolicy, now: number) {
  if (p.schemaVersion !== 3) return standingPolicyReady(p, now);
  return p.enabled && Boolean(p.dispatcher) && (p.expiresAt === null || Date.parse(p.expiresAt) > now);
}
export type StandingExecutionPolicy = z.infer<typeof standingExecutionPolicySchema>;
export type AutomaticPrSnapshot = z.infer<typeof automaticPrSnapshotSchema>;

export type StandingAuthorization = z.infer<typeof standingAuthorizationSchema>;
