import assert from "node:assert/strict";
import { tenantRoleAllowsRequest } from "./tenant-authorization.js";

assert.equal(tenantRoleAllowsRequest("read_only", "GET", "/api/findings"), true);
assert.equal(tenantRoleAllowsRequest("read_only", "PATCH", "/api/findings/finding_1"), false);
assert.equal(tenantRoleAllowsRequest("reviewer", "PATCH", "/api/findings/finding_1"), true);
assert.equal(tenantRoleAllowsRequest("reviewer", "PATCH", "/api/agent-feedback/feedback_1"), true);
assert.equal(tenantRoleAllowsRequest("read_only", "PATCH", "/api/agent-feedback/feedback_1"), false);
assert.equal(tenantRoleAllowsRequest("reviewer", "POST", "/api/findings/finding_1/github"), true);
assert.equal(tenantRoleAllowsRequest("reviewer", "POST", "/api/findings/finding_1/repro-validation"), true);
assert.equal(tenantRoleAllowsRequest("reviewer", "POST", "/api/findings/finding_1/repro-script"), true);
assert.equal(tenantRoleAllowsRequest("read_only", "POST", "/api/findings/finding_1/repro-script"), false);
assert.equal(tenantRoleAllowsRequest("reviewer", "DELETE", "/api/findings/finding_1/validation-draft"), true);
assert.equal(tenantRoleAllowsRequest("read_only", "DELETE", "/api/findings/finding_1/validation-draft"), false);
assert.equal(tenantRoleAllowsRequest("reviewer", "POST", "/api/findings/finding_1/repro"), false);
assert.equal(tenantRoleAllowsRequest("reviewer", "POST", "/api/findings/finding_1/fix-verifications"), false);
assert.equal(tenantRoleAllowsRequest("admin", "POST", "/api/findings/finding_1/fix-verifications"), true);
assert.equal(tenantRoleAllowsRequest("reviewer", "GET", "/api/integrations/slack/install"), false);
assert.equal(tenantRoleAllowsRequest("admin", "GET", "/api/integrations/slack/channels"), true);
assert.equal(tenantRoleAllowsRequest("admin", "PATCH", "/api/settings"), true);
assert.equal(tenantRoleAllowsRequest("admin", "POST", "/api/members"), false);
assert.equal(tenantRoleAllowsRequest("admin", "GET", "/api/audit-events"), false);
assert.equal(tenantRoleAllowsRequest("admin", "GET", "/api/service-tokens"), false);
assert.equal(tenantRoleAllowsRequest("admin", "POST", "/api/future-sensitive-operation"), false);
assert.equal(tenantRoleAllowsRequest("owner", "DELETE", "/api/members/member@example.com"), true);

console.log("tenant authorization self-check passed");
