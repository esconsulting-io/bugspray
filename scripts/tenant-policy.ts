import { z } from "zod";

const explanation = z.string().trim().min(1).max(2000);
export const migrationReviewSchema = z.object({
  owner: explanation,
  reason: explanation,
  reviewedAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
  exitCriteria: explanation
}).strict();
export const releasePolicySchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("ready") }).strict(),
  z.object({
    status: z.enum(["held", "migration-only"]),
    owner: explanation,
    reason: explanation,
    exitCriteria: explanation
  }).strict()
]);
export const migrationReviewsSchema = z.object({
  passwordAuth: migrationReviewSchema.optional(),
  directIntegrations: migrationReviewSchema.optional(),
  legacyRunnerCallbacks: migrationReviewSchema.optional()
}).strict();

const policyManifestSchema = z.object({
  id: z.string(),
  releasePolicy: releasePolicySchema.optional(),
  migrationReviews: migrationReviewsSchema.optional(),
  migrationExceptions: z.object({ passwordAuth: z.boolean(), directIntegrations: z.boolean() }),
  acceptLegacyRunnerCallbacks: z.boolean().optional(),
  humanAccess: z.object({ mode: z.string() }),
  integrationBroker: z.object({ mode: z.string() })
});

export type MigrationException = keyof z.infer<typeof migrationReviewsSchema>;

// A runtime mode that still needs compatibility counts as active even when its flag was cleared.
export function activeMigrationExceptions(value: unknown): MigrationException[] {
  const manifest = policyManifestSchema.parse(value);
  const active = {
    passwordAuth: manifest.migrationExceptions.passwordAuth || manifest.humanAccess.mode === "password",
    directIntegrations: manifest.migrationExceptions.directIntegrations || manifest.integrationBroker.mode === "direct",
    legacyRunnerCallbacks: manifest.acceptLegacyRunnerCallbacks === true
  };
  return Object.entries(active).filter(([, enabled]) => enabled).map(([key]) => key as MigrationException);
}

// Policy accepts an object so private operations manifests use the same checks as tracked ones.
export function assertTenantReleaseEligible(value: unknown, migrationOnly = false, now = new Date()) {
  const manifest = policyManifestSchema.parse(value);
  const policy = manifest.releasePolicy;
  if (policy?.status === "held") {
    throw new Error(`${manifest.id} is held from release: ${policy.reason}.`);
  }
  const exceptions = activeMigrationExceptions(manifest);
  if (!migrationOnly && ((policy && policy.status !== "ready") || exceptions.length)) {
    throw new Error(`${manifest.id} is excluded from ordinary release batches; migration compatibility requires a separate --migration-only release.`);
  }
  if (migrationOnly && policy?.status !== "migration-only") {
    throw new Error(`${manifest.id} must explicitly declare releasePolicy.status migration-only for a migration release.`);
  }
  for (const key of exceptions) {
    const review = manifest.migrationReviews?.[key];
    if (!review) throw new Error(`${manifest.id} requires a bounded migration review for ${key}.`);
    const reviewed = Date.parse(review.reviewedAt);
    const expires = Date.parse(review.expiresAt);
    if (reviewed > now.getTime() || expires <= now.getTime() || expires <= reviewed || expires - reviewed > 30 * 86400_000) {
      throw new Error(`${manifest.id} migration review for ${key} must be current and expire within 30 days of review.`);
    }
  }
  return manifest;
}

// Each remote mutation needs a current decision; backup can outlast an exception window.
export function runTenantReleaseMutations(
  checkEligibility: () => void,
  steps: { backup: () => void; migrate: () => void; deploy: () => void }
) {
  for (const step of [steps.backup, steps.migrate, steps.deploy]) {
    checkEligibility();
    step();
  }
}
