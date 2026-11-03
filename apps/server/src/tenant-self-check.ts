import assert from "node:assert/strict";
import {
  isMcpActivityDeployment,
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
assert.deepEqual(tenant.signupDomains, []);
const signupBindings = {
  BUGSPRAY_TENANT_ID: "abc-corp",
  BUGSPRAY_TENANT_NAME: "ABC Corp",
  BUGSPRAY_HUMAN_AUTH_MODE: "cloudflare-access",
  BUGSPRAY_ACCESS_TEAM_DOMAIN: "https://syncly.cloudflareaccess.com",
  BUGSPRAY_ACCESS_AUD: "access-audience",
  QA_SUITE_PUBLIC_URL: "https://abc-corp.bugspray.io"
};
assert.deepEqual(readTenantDeployment({
  ...signupBindings,
  BUGSPRAY_SIGNUP_DOMAINS: '["DataRobot.com","datarobot.com"]'
}).signupDomains, ["datarobot.com"]);
for (const invalid of ['"datarobot.com"', '["*.datarobot.com"]', '["datarobot.com/path"]', '[null]', 'invalid']) {
  assert.throws(() => readTenantDeployment({ ...signupBindings, BUGSPRAY_SIGNUP_DOMAINS: invalid }), /BUGSPRAY_SIGNUP_DOMAINS/);
}
assert.throws(() => readTenantDeployment({
  ...signupBindings,
  BUGSPRAY_HUMAN_AUTH_MODE: "password",
  BUGSPRAY_SIGNUP_DOMAINS: '["datarobot.com"]'
}), /signup.*Cloudflare Access/);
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

console.log("tenant self-check passed");
