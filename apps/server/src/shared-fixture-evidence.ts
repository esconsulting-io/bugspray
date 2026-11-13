import { sharedFixtureEvidenceSchema, readonlySharedFixtureEvidenceSchema } from "../../shared/devnext-default.js";
import { RECORDS_PROMOTED_SUITES, RECORDS_SUITES, RECORDS_TEST_NAME_PREFIX } from "../../shared/records-pilot.js";

type Identity = { tenant: string; userId: string };
type Evidence = ReturnType<typeof sharedFixtureEvidenceSchema.parse> | ReturnType<typeof readonlySharedFixtureEvidenceSchema.parse>;
export function requireSharedFixtureCleanup(raw: unknown, identity: Identity, suiteIds: readonly string[] = RECORDS_SUITES) {
  return requireCleanup(sharedFixtureEvidenceSchema.parse(raw), identity, 2, suiteIds);
}
export function requireReadonlySharedFixtureCleanup(raw: unknown, identity: Identity, suiteIds: readonly string[] = RECORDS_SUITES) {
  return requireCleanup(readonlySharedFixtureEvidenceSchema.parse(raw), identity, 0, suiteIds);
}
// Lease names carry the test marker; runners that predate it used the bare pilot label.
const leasePrefixes = (leaseId: string) => [`${RECORDS_TEST_NAME_PREFIX} Syncly Pilot ${leaseId}`, `Syncly Pilot ${leaseId}`];
// Every selected suite needs its cleaned receipts: one lease receipt for each of the original three, one
// run-owned receipt per test for a promoted suite. A runner may also have executed unselected suites;
// their receipts must still be unique and cleaned.
function requireCleanup(evidence: Evidence, identity: Identity, accounts: number, suiteIds: readonly string[]) {
  const leases = new Set<string>(), ids = new Set<string>(), suites = evidence.receipts.map(r=>r.suiteId);
  if (new Set(suites).size !== suites.length || suiteIds.some(id=>RECORDS_SUITES.includes(id) && !suites.includes(id as typeof suites[number]))) throw new Error("shared_fixture_inventory_incomplete");
  for (const r of evidence.receipts) {
    if (r.status !== "cleaned" || r.identity.tenant !== identity.tenant || r.identity.userId !== identity.userId || !leasePrefixes(r.leaseId).includes(r.prefix) || leases.has(r.leaseId)) throw new Error("shared_fixture_identity_or_cleanup_invalid");
    leases.add(r.leaseId);
    const counts = { account: 0, view: 0, "column-config": 0 };
    for (const resource of r.resources) {
      if (ids.has(resource.id) || resource.cleanup !== "deleted" || !resource.name.startsWith(`${r.prefix} `) || (resource.kind !== "account" && resource.accessType !== "private") || (resource.kind === "account" && resource.accessType !== undefined)) throw new Error("shared_fixture_resource_not_owned_or_cleaned");
      ids.add(resource.id); counts[resource.kind]++;
    }
    if (counts.account !== accounts || counts["column-config"] !== 1 || counts.view !== (r.suiteId === "records-private-view" ? 2 : 1)) throw new Error("shared_fixture_resources_incomplete");
  }
  const runOwned = evidence.runOwned ?? [], runIds = new Set<string>();
  const promoted = suiteIds.filter(id => (RECORDS_PROMOTED_SUITES as readonly string[]).includes(id));
  if (promoted.some(id => !runOwned.some(r => r.suiteId === id))) throw new Error("shared_fixture_inventory_incomplete");
  for (const r of runOwned) {
    if (runIds.has(r.runId) || r.identity.tenant !== identity.tenant || r.identity.userId !== identity.userId) throw new Error("shared_fixture_identity_or_cleanup_invalid");
    if (!r.ready || r.status !== "cleaned" || r.reserved < 1 || r.cleaned !== r.reserved) throw new Error("shared_fixture_resource_not_owned_or_cleaned");
    runIds.add(r.runId);
  }
  return evidence;
}
