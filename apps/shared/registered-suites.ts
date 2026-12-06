import { z } from "zod";
import { registryPath, registryScopeSchema } from "./suite-registry.js";
import { suitePlanningPolicySchema } from "./suite-planning.js";

// Tenant-configurable automatic "Bugspray / registered suites" policy for any repository.
// Reviewed in the tenant manifest, never in Settings or request JSON; the broker separately
// allow-lists the exact installation, repository, workflow and ref it may dispatch.
export const REGISTERED_SUITES_POLICY_ID = /^[a-z][a-z0-9-]{1,38}[a-z0-9]\/registered-suites\/v[1-9][0-9]{0,3}$/;
export const registeredSuiteActions = ["opened", "reopened", "ready_for_review", "synchronize", "labeled"] as const;
const key = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,99}$/);
const ids = z.array(key).max(20).refine(v => new Set(v).size === v.length, "Duplicate suite IDs.");
const branch = z.string().min(1).max(200).regex(/^[A-Za-z0-9._/-]+$/).refine(v => !v.includes("..") && !v.startsWith("/") && !v.endsWith("/"), "Use a plain branch name.");
const label = z.string().min(1).max(50).refine(v => v === v.trim() && !/[\u0000-\u001f\u007f,]/u.test(v), "Use a label name without surrounding whitespace, commas or control characters.");
export const registeredSuiteWorkflow = registryPath.refine(v => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(v), "Use a GitHub Actions workflow file.");
const runnerPath = z.string().min(1).max(200).regex(/^[A-Za-z0-9._-][A-Za-z0-9._/-]*$/).refine(v => !v.split("/").includes(".."), "Use a repository-relative path.");
export const registeredSuitesPolicySchema = z.object({
  schemaVersion: z.literal(3), kind: z.literal("registered-suites"),
  policyId: z.string().regex(REGISTERED_SUITES_POLICY_ID, "Use <tenant>/registered-suites/v<n>."),
  enabled: z.boolean(), scope: registryScopeSchema, repositoryId: z.number().int().positive().safe(), baseBranch: branch,
  // `paths`: files, or directories ending in "/", on the runner ref that a run uses besides its workflow, `.github/` and
  // `.bugspray/`. A merge to the runner ref that touches none of them leaves in-flight runs valid (no re-dispatch).
  runner: z.object({ workflow: registeredSuiteWorkflow, ref: z.string().regex(/^refs\/heads\/[A-Za-z0-9._/-]{1,200}$/), job: key,
    paths: z.array(runnerPath).min(1).max(20).optional() }).strict(),
  allowedEventActions: z.array(z.enum(registeredSuiteActions)).min(1).max(5).refine(v => new Set(v).size === v.length, "Duplicate event actions."),
  // Empty: every eligible PR runs. Otherwise the PR must carry one of these labels.
  requiredLabels: z.array(label).max(10).default([]),
  observationSuiteIds: ids.refine(v => v.length > 0, "Name at least one registered suite."),
  mandatorySuiteIds: ids.refine(v => v.length > 0, "Name at least one mandatory suite."),
  maxAttempts: z.literal(1), expiresAt: z.iso.datetime().nullable(),
  dispatcher: z.object({ id: z.number().int().positive(), login: z.string().regex(/^[a-zA-Z0-9-]{1,39}\[bot\]$/), type: z.literal("Bot") }).strict().nullable(),
  // Environment the workflow tests: the candidate checkout of this repository, plus fixtures it provides.
  serviceId: key.default("app"), fixtures: z.array(z.object({ id: key, version: z.string().min(1).max(100) }).strict()).max(30).default([]),
  resultMode: z.enum(["artifact", "conclusion"]).default("artifact"),
  timeouts: z.object({ waitMinutes: z.number().int().min(5).max(360).default(60), evidenceMinutes: z.number().int().min(5).max(360).default(60) }).strict().default({ waitMinutes: 60, evidenceMinutes: 60 }),
  canSkip: z.literal(false), canAutoMerge: z.literal(false)
}).strict().superRefine((p, ctx) => {
  if (p.mandatorySuiteIds.some(id => !p.observationSuiteIds.includes(id))) ctx.addIssue({ code: "custom", path: ["mandatorySuiteIds"], message: "Mandatory suites must be observed suites." });
  if (p.allowedEventActions.includes("labeled") && !p.requiredLabels.length) ctx.addIssue({ code: "custom", path: ["requiredLabels"], message: "A labeled trigger needs requiredLabels." });
  if (p.policyId.split("/")[0] !== p.scope.workspaceId) ctx.addIssue({ code: "custom", path: ["policyId"], message: "Policy id must start with the tenant id." });
});
export type RegisteredSuitesPolicy = z.infer<typeof registeredSuitesPolicySchema>;

// Tenant manifest `suiteInventory.repositories`: further repositories, beside the one selected in Settings,
// that the tenant gates through the same GitHub installation. Each brings its own product, manifest and
// reviewed policies, and the broker must allow-list it separately.
export const suiteRepositorySchema = z.object({
  productId: z.uuid(), manifestPath: registryPath.default(".bugspray/suites.json"),
  planningPolicy: suitePlanningPolicySchema.optional(), automaticPrPolicy: registeredSuitesPolicySchema
}).strict().superRefine((r, ctx) => {
  if (r.automaticPrPolicy.scope.productId !== r.productId) ctx.addIssue({ code: "custom", path: ["automaticPrPolicy", "scope", "productId"], message: "The policy must name this repository's product." });
  if (r.planningPolicy && (r.planningPolicy.scope.productId !== r.productId || r.planningPolicy.scope.repository !== r.automaticPrPolicy.scope.repository || r.planningPolicy.scope.workspaceId !== r.automaticPrPolicy.scope.workspaceId)) {
    ctx.addIssue({ code: "custom", path: ["planningPolicy", "scope"], message: "The planning policy must name the same tenant, repository and product." });
  }
});
export const suiteRepositoriesSchema = z.array(suiteRepositorySchema).max(10).refine(v => new Set(v.map(r => r.automaticPrPolicy.repositoryId)).size === v.length, "Each repository may appear once.");
export type SuiteRepository = z.infer<typeof suiteRepositorySchema>;

export const registeredSuiteRunTitle = (requestId: string) => `Bugspray request ${requestId}`;
export const registeredSuiteArtifact = (requestId: string) => `bugspray-ci-${requestId}`;
export const registeredSuiteRunUrl = (repository: string, runId: number, attempt?: number) =>
  `https://github.com/${repository}/actions/runs/${runId}${attempt ? `/attempts/${attempt}` : ""}`;

// Broker manifest `automaticPr`: who may drive the automatic check, and for registered suites the one
// installation/repository/workflow/ref the broker will dispatch for that tenant.
export const automaticPrTenantSchema = z.discriminatedUnion("mode", [
  z.object({ tenantId: z.string().regex(/^[a-z][a-z0-9-]{1,38}[a-z0-9]$/), mode: z.literal("records-pilot") }).strict(),
  z.object({ tenantId: z.string().regex(/^[a-z][a-z0-9-]{1,38}[a-z0-9]$/), mode: z.literal("registered-suites"), installationId: z.number().int().positive().safe(),
    repositoryId: z.number().int().positive().safe(), repository: z.string().regex(/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/),
    workflow: registeredSuiteWorkflow, ref: z.string().regex(/^refs\/heads\/[A-Za-z0-9._/-]{1,200}$/).default("refs/heads/main") }).strict()
]);
export type AutomaticPrTenant = z.infer<typeof automaticPrTenantSchema>;
