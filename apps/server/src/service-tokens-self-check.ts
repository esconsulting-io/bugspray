import assert from "node:assert/strict";
import { hashToken, type BugsprayBindings } from "./cloudflare-storage.js";
import { authenticateManagedServiceToken, requiredServiceTokenScope } from "./service-tokens.js";

const tenantAToken = "bs_tenant_a_1234567890123456789012345678901234567890";
const tenantBToken = "bs_tenant_b_1234567890123456789012345678901234567890";
const tenantA = bindingsWithToken("tenant-a", await hashToken(tenantAToken));
const tenantB = bindingsWithToken("tenant-b", await hashToken(tenantBToken));

assert.equal(requiredServiceTokenScope("POST", "/api/findings/finding_1/repro-validation"), "submit");
assert.equal(requiredServiceTokenScope("POST", "/api/findings/finding_1/repro-script"), "submit");
assert.equal(requiredServiceTokenScope("DELETE", "/api/findings/finding_1/validation-draft"), "submit");
assert.equal(requiredServiceTokenScope("POST", "/api/findings/finding_1/repro"), "submit");
assert.equal(requiredServiceTokenScope("POST", "/api/findings/finding_1/fix-verifications"), "submit");
assert.equal(requiredServiceTokenScope("GET", "/api/agent-feedback/feedback_1"), "read");
assert.equal(requiredServiceTokenScope("GET", "/api/agent-feedback"), null);

// The gate's CI caller resolves a run and then posts to it, so one `submit` token has to reach
// both. The lookup rule sits ahead of the pr-runs collection rule; if it ever moves after it,
// the path silently becomes `read` and the CI token stops being able to find its own run.
assert.equal(requiredServiceTokenScope("GET", "/api/pr-runs/lookup"), "submit");
assert.equal(requiredServiceTokenScope("POST", "/api/pr-runs/pr_run_1/replays"), "submit");
// Reading a run by id stays a read, and the lookup rule must not have widened that.
assert.equal(requiredServiceTokenScope("GET", "/api/pr-runs/pr_run_1"), "read");
assert.equal(requiredServiceTokenScope("POST", "/api/pr-runs/lookup"), null);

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

console.log("service token isolation self-check passed");

function bindingsWithToken(tenantId: string, tokenHash: string) {
  const row: Record<string, unknown> = {
    id: `token-${tenantId}`,
    name: `${tenantId} agent`,
    token_hash: tokenHash,
    scopes: '["read"]',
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
