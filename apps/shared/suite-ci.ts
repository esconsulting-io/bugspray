import { z } from "zod";
import { planningIdentitySchema } from "./suite-planning.js";
import { registryBindingSchema, registryRepository, suiteIdsSchema } from "./suite-registry.js";

export const SUITE_CI_MAX_BYTES = 256 * 1024;
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const label = z.string().min(1).max(200).refine(v => v === v.trim() && !/[\u0000-\u001f\u007f]/u.test(v));
const key = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,99}$/);
const revision = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64}|sha256:[a-f0-9]{64})$/);
const origin = z.string().max(300).refine(v => {
  try { const u = new URL(v); return u.protocol === "https:" && u.origin === v && !u.username && !u.password; } catch { return false; }
}, "Use an exact HTTPS origin, without path, credentials, query or fragment.");
// "runner-local": the suites ran against a stack the CI job started on its own runner, with no public origin.
export const RUNNER_LOCAL_ORIGIN = "runner-local";
export const suiteCiEnvironmentSchema = z.object({
  origin: z.union([origin, z.literal(RUNNER_LOCAL_ORIGIN)]), deploymentId: label,
  services: z.array(z.object({ service: key, repository: registryRepository, revision,
    servedCommit: registryBindingSchema.shape.candidateCommit, source: z.enum(["candidate", "compatible-baseline"]) }).strict()).min(1).max(30)
    .refine(v => new Set(v.map(s => s.service)).size === v.length, "Duplicate services."),
  fixtures: z.array(z.object({ id: key, version: label }).strict()).max(100)
    .refine(v => new Set(v.map(f => f.id)).size === v.length, "Duplicate fixtures.")
}).strict();
// A CI-owned artifact envelope, not authorization to execute a plan or a manifest locator.
export const suiteCiRequestSchema = z.object({
  schemaVersion: z.literal(1), requestId: digest, planId: digest, identity: planningIdentitySchema,
  pullRequestNumber: z.number().int().min(1).max(2147483647),
  deliveryPolicyDigest: digest.optional(),
  trustedAdapterRevision: revision, attempt: z.number().int().min(1).max(3),
  mode: z.literal("observation"), suiteIds: suiteIdsSchema,
  selectedSuiteIds: suiteIdsSchema, environment: suiteCiEnvironmentSchema,
  canSkip: z.literal(false), canAutoMerge: z.literal(false)
}).strict();
export const suiteCiResultSchema = z.object({
  schemaVersion: z.literal(1), requestId: digest,
  attempt: z.number().int().min(1).max(3),
  runId: z.string().regex(/^[1-9][0-9]{0,19}$/), runAttempt: z.number().int().min(1).max(3),
  // CI retains detailed logs/traces. Only same-repository Actions links are accepted by the verifier.
  artifactUrl: z.string().url().max(1000),
  before: suiteCiEnvironmentSchema, after: suiteCiEnvironmentSchema,
  outcomes: z.array(z.object({
    suiteId: key, status: z.enum(["passed", "failed", "blocked"]),
    tests: z.number().int().min(0).max(1000000), skipped: z.number().int().min(0).max(1000000),
    durationMs: z.number().int().min(0).max(86400000), detail: label
  }).strict().refine(v => v.skipped <= v.tests && (v.status !== "passed" || (v.tests > 0 && v.skipped === 0)),
    "A pass requires executed tests and no skipped tests.")).max(100)
    .refine(v => new Set(v.map(o => o.suiteId)).size === v.length, "Duplicate suite outcomes.")
}).strict();
export type SuiteCiRequest = z.infer<typeof suiteCiRequestSchema>;
export type SuiteCiResult = z.infer<typeof suiteCiResultSchema>;
export type SuiteCiEnvironment = z.infer<typeof suiteCiEnvironmentSchema>;
