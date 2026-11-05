import { z } from "zod";
import { registryScopeSchema } from "./suite-registry.js";
import { recordsDeclarationSchema } from "./records-pilot.js";

export const AUTOMATIC_PR_POLICY_PATH = ".bugspray/automatic-execution-policy.json";
export const AUTOMATIC_PR_CHECK = "Bugspray / registered suites";
export const automaticPrActions = ["opened", "reopened", "ready_for_review", "synchronize"] as const;
const sha = z.string().regex(/^[a-f0-9]{40}$/), digest = z.string().regex(/^[a-f0-9]{64}$/);
export const standingExecutionPolicySchema = z.object({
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
export const standingAuthorizationSchema = z.object({ kind: z.literal("standing-policy"), schemaVersion: z.literal(1),
  policyId: z.literal("syncly-records-full/v1"), policyDigest: digest, declaration: recordsDeclarationSchema }).strict();
export const automaticPrSnapshotSchema = z.object({ number: z.number().int().positive(), state: z.enum(["open", "closed"]), draft: z.boolean(),
  base: z.object({ ref: z.string(), repo: z.object({ id: z.number().int().positive() }) }),
  head: z.object({ sha, repo: z.object({ id: z.number().int().positive() }).nullable() }) });
export type StandingExecutionPolicy = z.infer<typeof standingExecutionPolicySchema>;
export type AutomaticPrSnapshot = z.infer<typeof automaticPrSnapshotSchema>;

export type StandingAuthorization = z.infer<typeof standingAuthorizationSchema>;
