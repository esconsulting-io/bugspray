import assert from "node:assert/strict";
import {
  CloudflareAccessApi,
  mcpPublicAccessApplications,
  mcpPublicAccessPolicy,
  verifyMcpPublicAccessClaims
} from "./cloudflare-access.js";

const calls: Array<{ method: string; path: string; body: unknown; authorization: string | null }> = [];
const api = new CloudflareAccessApi("account-id", "api-token", async (input, init) => {
  const url = new URL(input);
  const method = init?.method || "GET";
  const body = init?.body ? JSON.parse(String(init.body)) : null;
  const headers = new Headers(init?.headers);
  calls.push({
    method,
    path: `${url.pathname}${url.search}`,
    body,
    authorization: headers.get("Authorization")
  });
  const result = responseFor(method, url.pathname);
  return new Response(JSON.stringify(result.body), {
    status: result.status,
    headers: { "Content-Type": "application/json" }
  });
});

assert.equal(await api.organizationAuthDomain(), "team.cloudflareaccess.com");
assert.deepEqual(await api.listApplications("tenant.bugspray.io"), [{
  id: "app-id",
  name: "Bugspray Tenant",
  audience: "app-audience",
  domain: "tenant.bugspray.io",
  type: "self_hosted"
}]);
assert.equal(await api.getApplication("missing"), null);
assert.deepEqual(await api.createApplication("Bugspray Tenant", "tenant.bugspray.io"), {
  id: "app-id",
  name: "Bugspray Tenant",
  audience: "app-audience",
  domain: "tenant.bugspray.io",
  type: "self_hosted"
});
assert.equal((await api.createPolicy("app-id", {
  name: "Bugspray tenant people",
  decision: "allow",
  include: [{ email: { email: "owner@example.com" } }]
})).id, "policy-id");
assert.deepEqual(await api.listPolicies("app-id"), [{
  id: "policy-id",
  name: "Bugspray tenant people",
  decision: "allow",
  include: [{ email: { email: "owner@example.com" } }]
}]);
assert.equal((await api.updatePolicy("app-id", "policy-id", {
  name: "Bugspray tenant people",
  decision: "allow",
  include: [{ email: { email: "owner@example.com" } }]
})).id, "policy-id");
assert.deepEqual(await api.listIdentityProviders(), [{
  id: "otp-id",
  name: "Email code",
  type: "onetimepin"
}]);
assert.equal((await api.createIdentityProvider({
  name: "Email code",
  type: "onetimepin",
  config: {}
})).id, "otp-id");
assert.deepEqual(await api.listServiceTokens("Bugspray tenant runner"), [{
  id: "service-token-id",
  name: "Bugspray tenant runner",
  expiresAt: "2999-07-16T12:00:00Z"
}]);
assert.deepEqual(await api.createServiceToken("Bugspray tenant runner"), {
  id: "service-token-id",
  name: "Bugspray tenant runner",
  clientId: "client-id",
  clientSecret: "client-secret"
});
assert.deepEqual(await api.rotateServiceToken("service-token-id"), {
  id: "service-token-id",
  name: "Bugspray tenant runner",
  clientId: "client-id",
  clientSecret: "rotated-secret"
});
assert.deepEqual(await api.refreshServiceToken("service-token-id"), {
  id: "service-token-id",
  name: "Bugspray tenant runner",
  expiresAt: "2999-07-16T12:00:00Z"
});

const publicApplications = mcpPublicAccessApplications("abccorp", "abccorp.bugspray.io");
const publicClaims = Object.fromEntries(publicApplications.map(({ key }, index) => [key, {
  applicationId: `public-app-${index}`,
  policyId: `public-policy-${index}`
}]));
await verifyMcpPublicAccessClaims({
  async getApplication(applicationId) {
    const expected = publicApplications[Number(applicationId.slice(-1))];
    return expected ? {
      id: applicationId,
      name: expected.name,
      audience: `audience-${expected.key}`,
      domain: expected.domain,
      type: "self_hosted"
    } : null;
  },
  async getPolicy(_applicationId, policyId) {
    const expected = publicApplications[Number(policyId.slice(-1))];
    return expected ? {
      id: policyId,
      ...mcpPublicAccessPolicy("abccorp", expected.key)
    } : null;
  }
}, "abccorp", "abccorp.bugspray.io", publicClaims);
await assert.rejects(() => verifyMcpPublicAccessClaims({
  async getApplication(applicationId) {
    const expected = publicApplications[Number(applicationId.slice(-1))];
    return expected ? {
      id: applicationId,
      name: expected.name,
      audience: `audience-${expected.key}`,
      domain: expected.domain,
      type: "self_hosted"
    } : null;
  },
  async getPolicy(_applicationId, policyId) {
    return { id: policyId, name: "retargeted", decision: "allow", include: [] };
  }
}, "abccorp", "abccorp.bugspray.io", publicClaims), /not the expected Everyone bypass/);

assert.ok(calls.every((call) => call.authorization === "Bearer api-token"));
assert.deepEqual(
  calls.find((call) => call.method === "POST" && call.path.endsWith("/access/apps"))?.body,
  {
    app_launcher_visible: false,
    domain: "tenant.bugspray.io",
    name: "Bugspray Tenant",
    session_duration: "24h",
    type: "self_hosted"
  }
);
assert.deepEqual(
  calls.find((call) => call.method === "POST" && call.path.endsWith("/access/service_tokens"))?.body,
  { duration: "8760h", name: "Bugspray tenant runner" }
);
assert.ok(calls.some((call) =>
  call.method === "GET" && call.path.endsWith("/access/identity_providers?per_page=1000")
));

console.log("Cloudflare Access API self-check passed");

function responseFor(method: string, pathname: string): { status: number; body: unknown } {
  if (pathname.endsWith("/access/organizations")) {
    return success({ auth_domain: "team.cloudflareaccess.com" });
  }
  if (pathname.endsWith("/access/apps") && method === "GET") {
    return success([
      { id: "app-id", name: "Bugspray Tenant", aud: "app-audience", domain: "tenant.bugspray.io", type: "self_hosted" },
      { id: "launcher-id", aud: "launcher-audience", type: "app_launcher" }
    ]);
  }
  if (pathname.endsWith("/access/apps/missing")) {
    return { status: 404, body: { success: false, errors: [{ message: "not found" }] } };
  }
  if (pathname.endsWith("/access/apps") || pathname.endsWith("/access/apps/app-id")) {
    return success({ id: "app-id", name: "Bugspray Tenant", aud: "app-audience", domain: "tenant.bugspray.io", type: "self_hosted" });
  }
  if (pathname.endsWith("/policies") && method === "GET") {
    return success([{
      id: "policy-id",
      name: "Bugspray tenant people",
      decision: "allow",
      include: [{ email: { email: "owner@example.com" } }]
    }]);
  }
  if (pathname.includes("/policies")) {
    return success({
      id: "policy-id",
      name: "Bugspray tenant people",
      decision: "allow",
      include: [{ email: { email: "owner@example.com" } }]
    });
  }
  if (pathname.endsWith("/access/identity_providers") && method === "GET") {
    return success([{ id: "otp-id", name: "Email code", type: "onetimepin" }]);
  }
  if (pathname.includes("/access/identity_providers")) {
    return success({ id: "otp-id", name: "Email code", type: "onetimepin" });
  }
  if (pathname.endsWith("/access/service_tokens") && method === "GET") {
    return success([serviceToken()]);
  }
  if (pathname.endsWith("/access/service_tokens") && method === "POST") {
    return success({
      id: "service-token-id",
      name: "Bugspray tenant runner",
      client_id: "client-id",
      client_secret: "client-secret"
    });
  }
  if (pathname.endsWith("/access/service_tokens/service-token-id/rotate")) {
    return success({
      id: "service-token-id",
      name: "Bugspray tenant runner",
      client_id: "client-id",
      client_secret: "rotated-secret"
    });
  }
  if (pathname.endsWith("/access/service_tokens/service-token-id/refresh")) return success(serviceToken());
  throw new Error(`Unexpected test request: ${method} ${pathname}`);
}

function serviceToken() {
  return {
    id: "service-token-id",
    name: "Bugspray tenant runner",
    expires_at: "2999-07-16T12:00:00Z"
  };
}

function success(result: unknown) {
  return { status: 200, body: { success: true, result } };
}
