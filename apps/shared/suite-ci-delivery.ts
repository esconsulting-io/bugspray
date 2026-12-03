import { z } from "zod";
import { registryScopeSchema, suiteIdsSchema, suiteManifestSchema } from "./suite-registry.js";
import { suiteCiEnvironmentSchema, suiteCiRequestSchema, type SuiteCiFailure } from "./suite-ci.js";

const service = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,99}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const suiteCiDeliveryPolicySchema = z.object({
  scope: registryScopeSchema, revision: suiteCiRequestSchema.shape.trustedAdapterRevision,
  pilotVerified: z.boolean(), fullBaselineStatus: z.enum(["verified", "held", "unavailable"]),
  changedServiceIds: suiteIdsSchema,
  runners: z.array(z.object({ suiteId: service, runner: suiteManifestSchema.shape.suites.element.shape.runner }).strict()).min(1).max(100)
    .refine(v => new Set(v.map(r => r.suiteId)).size === v.length),
  compatibility: z.array(z.object({ service, revision: suiteCiEnvironmentSchema.shape.services.element.shape.revision, evidenceDigest: digest }).strict()).max(30)
    .refine(v => new Set(v.map(s => s.service)).size === v.length)
}).strict();
// Produced by a trusted deployment/CI adapter, never fetched from a PR-controlled URL.
export const suiteCiAttestationSchema = z.object({
  observedAt: z.iso.datetime(), expiresAt: z.iso.datetime(), ready: z.boolean(), environment: suiteCiEnvironmentSchema
}).strict();
export type SuiteCiDeliveryPolicy = z.infer<typeof suiteCiDeliveryPolicySchema>;
export type SuiteCiAttestation = z.infer<typeof suiteCiAttestationSchema>;
export type SuiteCiReceipt = {
  status: "passed" | "failed" | "blocked" | "partial" | "superseded" | "invalidated";
  reason: string | null; artifactUrl: string; jobUrl?: string; runId: string; runAttempt: number;
  // CI artifacts remain authoritative; this is a bounded reporting projection, not raw logs/traces.
  suites: { suiteId: string; reportedStatus: "passed" | "failed" | "blocked" | "not_run"; tests: number; skipped: number; durationMs: number; failures?: SuiteCiFailure[] }[];
};

export type SuiteCiReport = {
  attempts: {
    request: import("./suite-ci.js").SuiteCiRequest;
    suites: { suiteId: string; status: string }[];
    deliveryStatus: string; status: string; receipt: SuiteCiReceipt | null;
    blockers: string[]; evidenceDigest: string | null;
  }[];
  hasMore: boolean; canSkip: false; canAutoMerge: false;
};
