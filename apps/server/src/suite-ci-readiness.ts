import { planningDigest } from "./suite-planning.js";
import type { SuiteInventory } from "../../shared/suite-registry.js";
import type { SuiteCiRequest } from "../../shared/suite-ci.js";
import { suiteCiAttestationSchema, suiteCiDeliveryPolicySchema } from "../../shared/suite-ci-delivery.js";
import { suiteCiValueDigest } from "./suite-ci.js";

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
    if (!runner || !await same(runner.runner, suite.runner)) blockers.push(`runner_not_approved:${suite.id}`);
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
