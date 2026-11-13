import { planningDigest } from "./suite-planning.js";
import type { SuiteInventory } from "../../shared/suite-registry.js";
import type { SuiteCiRequest } from "../../shared/suite-ci.js";
import { suiteCiAttestationSchema, suiteCiDeliveryPolicySchema } from "../../shared/suite-ci-delivery.js";
import { suiteCiValueDigest } from "./suite-ci.js";
import { isRecordsStandingJob, RECORDS_REPOSITORY, RECORDS_WORKFLOW } from "../../shared/records-pilot.js";

type Runner = SuiteInventory["manifest"]["suites"][number]["runner"];
// The standing Records job was renamed records-preview -> registered-suites. A candidate's own manifest
// may still use the other name until it is updated with main, so for that one job the two names are the
// same binding. The policy keeps main's declared name; every other job and field must match exactly.
export function recordsStandingAlias(repository: string, approved: Runner, declared: Runner): Runner {
  return repository === RECORDS_REPOSITORY && approved.provider === "github-actions" && declared.provider === "github-actions" &&
    approved.workflow === RECORDS_WORKFLOW && declared.workflow === RECORDS_WORKFLOW &&
    isRecordsStandingJob(approved.job) && isRecordsStandingJob(declared.job) ? { ...declared, job: approved.job } : declared;
}

export async function suiteCiReadiness(request: SuiteCiRequest, inventory: SuiteInventory, rawPolicy: unknown, rawAttestation: unknown, now: number) {
  const policy = suiteCiDeliveryPolicySchema.parse(rawPolicy);
  const attestation = suiteCiAttestationSchema.parse(rawAttestation);
  const blockers: string[] = [];
  if (request.deliveryPolicyDigest && request.deliveryPolicyDigest !== await planningDigest(policy)) blockers.push("ci_delivery_policy_changed");
  const same = async (a: unknown, b: unknown) => await suiteCiValueDigest(a) === await suiteCiValueDigest(b);
  if (!policy.pilotVerified) blockers.push("real_pilot_unverified");
  if (policy.fullBaselineStatus !== "verified") blockers.push(`full_baseline_${policy.fullBaselineStatus}`);
  if (!await same(policy.scope, request.identity.scope) || policy.revision !== request.trustedAdapterRevision) blockers.push("unapproved_ci_policy");
  const { workspaceId, repository, productId, candidateCommit, manifestPath, manifestDigest } = inventory;
  if (!await same({ workspaceId, repository, productId }, request.identity.scope) || inventory.id !== request.identity.inventoryId || !await same({ candidateCommit, manifestPath, manifestDigest }, request.identity.inventory)) blockers.push("inventory_binding_mismatch");
  if (!await same(inventory.manifest.suites.map(s => s.id), request.suiteIds)) blockers.push("incomplete_observation_inventory");
  for (const suite of inventory.manifest.suites) {
    const runner = policy.runners.find(r => r.suiteId === suite.id);
    if (!runner || !await same(runner.runner, recordsStandingAlias(request.identity.scope.repository, runner.runner, suite.runner))) blockers.push(`runner_not_approved:${suite.id}`);
    for (const fixture of suite.fixtures) if (!request.environment.fixtures.some(f => f.id === fixture.id && f.version === fixture.version)) blockers.push(`fixture_unavailable:${fixture.id}`);
    for (const requirement of suite.environment) {
      const actual = request.environment.services.find(s => s.service === requirement.service);
      if (!actual || (requirement.revision === "candidate" && actual.source !== "candidate")) blockers.push(`required_service_unavailable:${requirement.service}`);
    }
  }
  const changed = request.environment.services.filter(s => s.source === "candidate").map(s => s.service);
  if (!await same(changed, policy.changedServiceIds)) blockers.push("changed_service_coverage_mismatch");
  for (const s of request.environment.services) if (s.source === "compatible-baseline" && !policy.compatibility.some(c => c.service === s.service && c.revision === s.revision)) blockers.push(`compatibility_unverified:${s.service}`);
  const observed = Date.parse(attestation.observedAt), expires = Date.parse(attestation.expiresAt);
  if (!Number.isFinite(now) || observed > now + 5000 || now - observed > 60000 || expires <= now || expires <= observed || expires - observed > 300000) blockers.push("stale_environment_attestation");
  if (!attestation.ready) blockers.push("preview_not_ready");
  if (!await same(attestation.environment, request.environment)) blockers.push("preview_environment_mismatch");
  return [...new Set(blockers)];
}
