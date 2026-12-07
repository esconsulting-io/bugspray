import assert from "node:assert/strict";
import { hashToken, type BugsprayBindings } from "./cloudflare-storage.js";
import { authenticateManagedServiceToken, requiredServiceTokenScope } from "./service-tokens.js";

const tenantAToken = "bs_tenant_a_1234567890123456789012345678901234567890";
const tenantBToken = "bs_tenant_b_1234567890123456789012345678901234567890";
const tenantA = bindingsWithToken("tenant-a", await hashToken(tenantAToken));
const tenantB = bindingsWithToken("tenant-b", await hashToken(tenantBToken));

assert.equal(requiredServiceTokenScope("POST", "/api/findings/finding_1/repro-validation"), "submit");
assert.equal(requiredServiceTokenScope("POST", "/api/findings/finding_1/repro-script"), "submit");
assert.equal(requiredServiceTokenScope("POST", "/api/findings/finding_1/comments"), "submit");
assert.equal(requiredServiceTokenScope("DELETE", "/api/findings/finding_1/validation-draft"), "submit");
assert.equal(requiredServiceTokenScope("POST", "/api/findings/finding_1/repro"), "submit");
assert.equal(requiredServiceTokenScope("POST", "/api/findings/finding_1/fix-verifications"), "submit");
assert.equal(requiredServiceTokenScope("GET", "/api/agent-feedback/feedback_1"), "read");
assert.equal(requiredServiceTokenScope("GET", "/api/operational-health"), "read");
assert.equal(requiredServiceTokenScope("HEAD", "/api/operational-health"), "read");
assert.equal(requiredServiceTokenScope("GET", "/api/agent-feedback"), null);
assert.equal(requiredServiceTokenScope("GET", "/api/products"), "read");
assert.equal(requiredServiceTokenScope("POST", "/api/products"), "mcp");
assert.equal(requiredServiceTokenScope("PATCH", "/api/products/p1"), "mcp");
assert.equal(requiredServiceTokenScope("DELETE", "/api/products/p1"), null);
assert.equal(await authenticateManagedServiceToken(tenantA, tenantAToken, "POST", "/api/products"), null);
const mcpOnly = bindingsWithToken("tenant-a", await hashToken(tenantAToken), ["mcp"]);
assert.ok(await authenticateManagedServiceToken(mcpOnly, tenantAToken, "GET", "/api/products"));
assert.ok(await authenticateManagedServiceToken(mcpOnly, tenantAToken, "POST", "/api/products"));
const submitOnly = bindingsWithToken("tenant-a", await hashToken(tenantAToken), ["submit"]);
assert.ok(await authenticateManagedServiceToken(mcpOnly, tenantAToken, "POST", "/api/slack-retests"));
assert.equal(await authenticateManagedServiceToken(submitOnly, tenantAToken, "POST", "/api/slack-retests"), null);
assert.equal(await authenticateManagedServiceToken(tenantB, tenantAToken, "POST", "/api/slack-retests"), null);
assert.equal(await authenticateManagedServiceToken(submitOnly, tenantAToken, "POST", "/api/products"), null);
for (const [method, path] of [["POST", "/api/product-workflows/w1/move"], ["POST", "/api/product-workflows/w1/archive"], ["POST", "/api/product-workflows/w1/restore"], ["PATCH", "/api/product-workflows/w1"], ["POST", "/api/product-areas/a1/workflows"], ["POST", "/api/products/p1/areas"], ["PATCH", "/api/product-areas/a1"]]) {
  assert.equal(requiredServiceTokenScope(method, path), "mcp");
  assert.equal(await authenticateManagedServiceToken(submitOnly, tenantAToken, method, path), null);
  assert.ok(await authenticateManagedServiceToken(mcpOnly, tenantAToken, method, path));
  assert.equal(await authenticateManagedServiceToken(tenantA, tenantAToken, method, path), null);
}
for (const path of ["/api/product-workflows/resolve-current", "/api/product-workflows/resolve-definitions"]) {
  assert.equal(requiredServiceTokenScope("POST", path), "read");
  assert.ok(await authenticateManagedServiceToken(tenantA, tenantAToken, "POST", path));
  assert.ok(await authenticateManagedServiceToken(mcpOnly, tenantAToken, "POST", path));
  assert.equal(await authenticateManagedServiceToken(submitOnly, tenantAToken, "POST", path), null);
  assert.equal(await authenticateManagedServiceToken(tenantB, tenantAToken, "POST", path), null);
}
for (const [method, path] of [["PATCH", "/api/product-workflows/w/videos/a"], ["DELETE", "/api/product-workflows/w/videos/a"], ["POST", "/api/product-workflows/w/videos/a/replace"]]) {
  assert.equal(requiredServiceTokenScope(method, path), "mcp");
  assert.equal(await authenticateManagedServiceToken(tenantA, tenantAToken, method, path), null);
  assert.ok(await authenticateManagedServiceToken(mcpOnly, tenantAToken, method, path));
  assert.equal(await authenticateManagedServiceToken(tenantB, tenantAToken, method, path), null);
}
for (const path of ["/api/products/p1/areas", "/api/product-areas/a1", "/api/product-workflows", "/api/product-workflows/w1"]) {
  assert.equal(requiredServiceTokenScope("GET", path), "read");
  assert.ok(await authenticateManagedServiceToken(mcpOnly, tenantAToken, "GET", path));
}


assert.equal(
  (await authenticateManagedServiceToken(tenantA, tenantAToken, "GET", "/api/findings"))?.id,
  "token-tenant-a"
);
assert.equal(await authenticateManagedServiceToken(tenantB, tenantAToken, "GET", "/api/findings"), null);
assert.equal(await authenticateManagedServiceToken(tenantA, tenantBToken, "GET", "/api/findings"), null);
assert.equal(
  (await authenticateManagedServiceToken(tenantB, tenantBToken, "GET", "/api/findings"))?.id,
  "token-tenant-b"
);

for (const path of ["/api/suite-inventories", `/api/suite-inventories/${"a".repeat(40)}`]) {
  assert.equal(requiredServiceTokenScope("GET", path), "read");
  assert.equal(requiredServiceTokenScope("POST", path), null);
  assert.ok(await authenticateManagedServiceToken(tenantA, tenantAToken, "GET", path));
  assert.equal(await authenticateManagedServiceToken(tenantB, tenantAToken, "GET", path), null);
  assert.equal(await authenticateManagedServiceToken(mcpOnly, tenantAToken, "GET", path), null);
}

for (const [method, route, scope] of [["GET", "/api/product-workflows/w/videos", "read"], ["POST", "/api/product-workflows/w/videos/a/download", "read"], ["POST", "/api/product-workflows/w/videos", "mcp"]]) {
  assert.equal(requiredServiceTokenScope(method, route), scope);
  assert.ok(await authenticateManagedServiceToken(mcpOnly, tenantAToken, method, route));
  assert.equal(Boolean(await authenticateManagedServiceToken(tenantA, tenantAToken, method, route)), scope === "read");
  assert.equal(await authenticateManagedServiceToken(submitOnly, tenantAToken, method, route), null);
}
console.log("service token isolation self-check passed");

function bindingsWithToken(tenantId: string, tokenHash: string, scopes = ["read"]) {
  const row: Record<string, unknown> = {
    id: `token-${tenantId}`,
    name: `${tenantId} agent`,
    token_hash: tokenHash,
    scopes: JSON.stringify(scopes),
    expires_at: new Date(Date.now() + 60_000).toISOString(),
    revoked_at: null,
    last_used_at: new Date().toISOString()
  };
  const DB = {
    prepare() {
      return {
        bind(...values: unknown[]) {
          return {
            async first() {
              return values[0] === tokenHash ? row : null;
            },
            async run() {
              return { success: true, meta: { changes: 1 }, results: [] };
            }
          };
        }
      };
    }
  };
  return { BUGSPRAY_TENANT_ID: tenantId, DB } as unknown as BugsprayBindings;
}
