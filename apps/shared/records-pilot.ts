import { z } from "zod";
import { suitePlanApprovalSchema } from "./suite-plan-bridge.js";
import { suiteCiDeliveryPolicySchema } from "./suite-ci-delivery.js";
import { suitePlanSchema } from "./suite-planning.js";
import type { SuiteManifest } from "./suite-registry.js";

export const RECORDS_REPOSITORY = "synclyus/snc-spa";
/** GitHub's id for RECORDS_REPOSITORY; a name alone never approves it. */
export const RECORDS_REPOSITORY_ID = 341532874;
export const RECORDS_WORKFLOW = ".github/workflows/e2e-evals.yml";
export const RECORDS_MANIFEST_PATH = ".bugspray/suites.json";
// The standing job in RECORDS_WORKFLOW that runs the plan-selected registered suites. It was named
// `records-preview` and is renamed `registered-suites`; both are accepted while the rename rolls out.
// Delivery-policy runner bindings use whichever one the runner commit's manifest declares.
export const RECORDS_STANDING_JOBS = ["records-preview", "registered-suites"] as const;
export type RecordsStandingJob = typeof RECORDS_STANDING_JOBS[number];
// Records-workflow jobs a standing projection may keep: the standing job (either name) or the opt-in rehearsal.
export const RECORDS_WORKFLOW_JOBS: readonly string[] = [...RECORDS_STANDING_JOBS, "preview-rehearsal"];
export const isRecordsStandingJob = (job: unknown): job is RecordsStandingJob => RECORDS_STANDING_JOBS.some(j => j === job);
// The original three Records suites: lease-journal fixtures and the human-approval pilot.
export const RECORDS_SUITES = ["syncly-smoke", "records-filter", "records-private-view"];
// Reviewed opt-in rehearsal suites the standing job may also run.
export const RECORDS_PROMOTED_SUITES = ["records-account-detail", "records-opportunity-detail", "tasks-completion-persistence",
  "records-column-set-persistence", "dashboard-layout-persistence", "workflow-draft-persistence"] as const;
// A standing policy observes either the original three or all nine, in this order.
export const RECORDS_STANDING_SUITES = [...RECORDS_SUITES, ...RECORDS_PROMOTED_SUITES];
/** One standing-job runner binding per suite, in the given order. */
export const recordsRunnerBindings = (suiteIds: readonly string[], job: RecordsStandingJob) =>
  suiteIds.map(suiteId => ({ suiteId, runner: { provider: "github-actions" as const, workflow: RECORDS_WORKFLOW, job, suite: suiteId } }));
/** The standing job a trusted manifest declares: the original three must all name the same accepted standing job. */
export function standingRecordsJob(manifest: SuiteManifest): RecordsStandingJob {
  const jobs = new Set(RECORDS_SUITES.map(id => {
    const suite = manifest.suites.find(s => s.id === id);
    return suite && suite.runner.provider === "github-actions" && suite.runner.workflow === RECORDS_WORKFLOW && suite.runner.suite === id ? suite.runner.job : undefined;
  }));
  const [job] = jobs;
  if (jobs.size !== 1 || !isRecordsStandingJob(job)) throw new Error("standing_runner_job_not_approved");
  return job;
}
// Every record a standing run creates starts with this marker, then its unique run or lease ID.
export const RECORDS_TEST_NAME_PREFIX = "E2E Test";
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
