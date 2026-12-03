import assert from "node:assert/strict";
import {
  isMcpActivityDeployment,
  isSurfaceCoverageEnabled,
  shouldBlockDiscoveryOnDrafts,
  readTenantDeployment,
  requestHasTenantHeader,
  requestMatchesTenantOrigin
} from "./tenant.js";

const tenant = readTenantDeployment({
  BUGSPRAY_TENANT_ID: "abc-corp",
  BUGSPRAY_TENANT_NAME: "ABC Corp",
  BUGSPRAY_HUMAN_AUTH_MODE: "cloudflare-access",
  BUGSPRAY_ACCESS_TEAM_DOMAIN: "https://syncly.cloudflareaccess.com",
  BUGSPRAY_ACCESS_AUD: "access-audience",
  BUGSPRAY_ENFORCE_PUBLIC_ORIGIN: "1",
  QA_SUITE_PUBLIC_URL: "https://abc-corp.bugspray.io"
});

assert.equal(tenant.id, "abc-corp");
assert.equal(tenant.publicOrigin, "https://abc-corp.bugspray.io");
assert.equal(requestMatchesTenantOrigin(new Request("https://abc-corp.bugspray.io/api/health"), tenant), true);
assert.equal(requestMatchesTenantOrigin(new Request("https://bugspray.workers.dev/api/health"), tenant), false);
assert.equal(requestHasTenantHeader(new Headers({ "X-Bugspray-Tenant": "abc-corp" }), tenant.id), true);
assert.equal(requestHasTenantHeader(new Headers({ "X-Bugspray-Tenant": "acme" }), tenant.id), false);
assert.equal(requestHasTenantHeader(new Headers(), tenant.id), false);
assert.equal(requestHasTenantHeader(new Headers(), tenant.id, true), true);
assert.equal(isMcpActivityDeployment("https://syncly.bugspray.io"), true);
assert.equal(isMcpActivityDeployment("https://abc-corp.bugspray.io"), false);
assert.equal(isMcpActivityDeployment("http://syncly.bugspray.io"), false);
assert.equal(isMcpActivityDeployment(null), false);

assert.throws(() => readTenantDeployment({
  BUGSPRAY_TENANT_ID: "ABC",
  BUGSPRAY_TENANT_NAME: "ABC Corp",
  QA_SUITE_PUBLIC_URL: "https://abc-corp.bugspray.io"
}), /lowercase slug/);
assert.throws(() => readTenantDeployment({
  BUGSPRAY_TENANT_ID: "abc-corp",
  BUGSPRAY_TENANT_NAME: "ABC Corp",
  BUGSPRAY_HUMAN_AUTH_MODE: "cloudflare-access",
  QA_SUITE_PUBLIC_URL: "https://abc-corp.bugspray.io"
}), /BUGSPRAY_ACCESS_TEAM_DOMAIN/);
assert.throws(() => readTenantDeployment({
  BUGSPRAY_TENANT_ID: "abc-corp",
  BUGSPRAY_TENANT_NAME: "ABC Corp",
  QA_SUITE_PUBLIC_URL: "https://abc-corp.bugspray.io:8443"
}), /HTTPS origin/);

assert.equal(isSurfaceCoverageEnabled({}), true);
assert.equal(isSurfaceCoverageEnabled({ BUGSPRAY_ENABLE_SURFACE_COVERAGE: "1" }), true);
assert.equal(isSurfaceCoverageEnabled({ BUGSPRAY_ENABLE_SURFACE_COVERAGE: " 0 " }), false);
for (const invalid of ["", "false", "true", "2"]) {
  assert.throws(() => isSurfaceCoverageEnabled({ BUGSPRAY_ENABLE_SURFACE_COVERAGE: invalid }), /must be 0 or 1/);
}

assert.equal(shouldBlockDiscoveryOnDrafts({}), true);
assert.equal(shouldBlockDiscoveryOnDrafts({ BUGSPRAY_DRAFT_RECOVERY_BLOCKS_DISCOVERY: "1" }), true);
assert.equal(shouldBlockDiscoveryOnDrafts({ BUGSPRAY_DRAFT_RECOVERY_BLOCKS_DISCOVERY: " 0 " }), false);
for (const invalid of ["", "false", "true", "2"]) {
  assert.throws(() => shouldBlockDiscoveryOnDrafts({ BUGSPRAY_DRAFT_RECOVERY_BLOCKS_DISCOVERY: invalid }), /must be 0 or 1/);
}

console.log("tenant self-check passed");
