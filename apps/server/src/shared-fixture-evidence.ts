import { sharedFixtureEvidenceSchema, readonlySharedFixtureEvidenceSchema } from "../../shared/devnext-default.js";
import { RECORDS_SUITES } from "../../shared/records-pilot.js";

type Identity = { tenant: string; userId: string };
export function requireSharedFixtureCleanup(raw: unknown, identity: Identity) {
  return requireCleanup(sharedFixtureEvidenceSchema.parse(raw), identity, 2);
}
export function requireReadonlySharedFixtureCleanup(raw: unknown, identity: Identity) {
  return requireCleanup(readonlySharedFixtureEvidenceSchema.parse(raw), identity, 0);
}
function requireCleanup(evidence: ReturnType<typeof sharedFixtureEvidenceSchema.parse> | ReturnType<typeof readonlySharedFixtureEvidenceSchema.parse>, identity: Identity, accounts: number) {
  const leases = new Set<string>(), ids = new Set<string>();
  if (evidence.receipts.length !== RECORDS_SUITES.length || new Set(evidence.receipts.map(r=>r.suiteId)).size !== RECORDS_SUITES.length) throw new Error("shared_fixture_inventory_incomplete");
  for (const r of evidence.receipts) {
    if (r.status !== "cleaned" || r.identity.tenant !== identity.tenant || r.identity.userId !== identity.userId || r.prefix !== `Syncly Pilot ${r.leaseId}` || leases.has(r.leaseId)) throw new Error("shared_fixture_identity_or_cleanup_invalid");
    leases.add(r.leaseId);
    const counts = { account: 0, view: 0, "column-config": 0 };
    for (const resource of r.resources) {
      if (ids.has(resource.id) || resource.cleanup !== "deleted" || !resource.name.startsWith(`${r.prefix} `) || (resource.kind !== "account" && resource.accessType !== "private") || (resource.kind === "account" && resource.accessType !== undefined)) throw new Error("shared_fixture_resource_not_owned_or_cleaned");
      ids.add(resource.id); counts[resource.kind]++;
    }
    if (counts.account !== accounts || counts["column-config"] !== 1 || counts.view !== (r.suiteId === "records-private-view" ? 2 : 1)) throw new Error("shared_fixture_resources_incomplete");
  }
  return evidence;
}
