import { z } from "zod";
import { registryBindingSchema, registryPath, registryRepository } from "./suite-registry.js";

export const PREFLIGHT_CONFIG_PATH = ".bugspray/preflight.json";
export const PREFLIGHT_LCOV_BYTES = 16 * 1024 * 1024;
const { candidateCommit: sha, manifestDigest: digest } = registryBindingSchema.shape;
const name = z.string().min(1).max(200).refine(s => s === s.trim() && !/[\x00-\x1f\x7f]/.test(s));
const versions = z.record(name, name);
const distinct = (names: string[]) => new Set(names).size === names.length;

export const preflightConfigSchema = z.strictObject({
  enabled: z.boolean().default(false),
  manifestPath: registryPath,
  command: z.string().trim().min(1).max(4096),
  eligibleChecks: z.array(name).max(1000).refine(distinct, "Duplicate eligible checks"),
  maxAgeHours: z.number().positive().max(Number.MAX_SAFE_INTEGER / 3600000).default(24)
});

export const preflightKeySchema = z.strictObject({ mergedTreeSha: sha, manifestDigest: digest });
const check = z.strictObject({
  name, commandDigest: digest, exitCode: z.int(), durationMs: z.number().nonnegative(), logDigest: digest
});

// Only the server can supply the runner identity, record time and receipt ID.
export const preflightSubmissionSchema = preflightKeySchema.extend({
  repository: registryRepository,
  headRepository: registryRepository,
  pullRequestNumber: z.int().positive().optional(),
  headSha: sha, headTreeSha: sha, baseBranch: name, baseSha: sha,
  manifestPath: registryPath, lockfileDigest: digest,
  toolVersions: versions, serviceVersions: versions,
  checks: z.array(check).min(1).max(1000).refine(rows => distinct(rows.map(c => c.name)), "Duplicate checks"),
  lcov: z.string().max(PREFLIGHT_LCOV_BYTES).refine(
    text => new TextEncoder().encode(text).length <= PREFLIGHT_LCOV_BYTES, "Coverage exceeds 16 MiB"
  ).optional()
});

export const preflightReceiptSchema = preflightSubmissionSchema.extend({
  id: z.uuid(),
  actorId: z.string().min(1).max(1024),
  actorEmail: z.string().min(1).max(320),
  githubUserId: z.int().positive(),
  githubLogin: name,
  recordedAt: z.iso.datetime()
});
export type PreflightConfig = z.output<typeof preflightConfigSchema>;
export type PreflightReceipt = z.output<typeof preflightReceiptSchema>;
export type PreflightSubmission = z.output<typeof preflightSubmissionSchema>;

export const preflightLookupSchema = preflightKeySchema.extend({
  checks: z.array(name).min(1).max(1000).refine(distinct, "Duplicate checks")
});
export type PreflightLookupResult = { covered: false } | { covered: true; receiptId: string; githubLogin: string };
