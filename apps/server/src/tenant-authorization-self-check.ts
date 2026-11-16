import assert from "node:assert/strict";
import { tenantRoleAllowsRequest } from "./tenant-authorization.js";

for (const role of ["read_only", "reviewer", "admin", "owner"] as const) {
  assert.equal(tenantRoleAllowsRequest(role, "GET", "/api/suite-plans"), true);
  assert.equal(tenantRoleAllowsRequest(role, "POST", "/api/suite-plans"), role === "admin" || role === "owner");
  assert.equal(tenantRoleAllowsRequest(role, "POST", "/api/suite-plans/unknown"), role === "owner");
}

assert.equal(tenantRoleAllowsRequest("read_only", "GET", "/api/findings"), true);
for (const [method, path] of [["POST", "/api/product-areas/a1/workflows"], ["POST", "/api/products"], ["PATCH", "/api/products/p1"], ["POST", "/api/products/p1/areas"], ["PATCH", "/api/product-areas/a1"]]) {
  assert.equal(tenantRoleAllowsRequest("read_only", method, path), false);
  assert.equal(tenantRoleAllowsRequest("reviewer", method, path), true);
}
assert.equal(tenantRoleAllowsRequest("read_only", "GET", "/api/products/p1"), true);
assert.equal(tenantRoleAllowsRequest("reviewer", "DELETE", "/api/products/p1"), false);
assert.equal(tenantRoleAllowsRequest("read_only", "GET", "/api/surface-coverage"), true);
for (const method of ["POST", "DELETE"]) {
  assert.equal(tenantRoleAllowsRequest("read_only", method, "/api/surface-coverage"), false);
  assert.equal(tenantRoleAllowsRequest("reviewer", method, "/api/surface-coverage"), true);
}
assert.equal(tenantRoleAllowsRequest("read_only", "GET", "/api/members"), true);
assert.equal(tenantRoleAllowsRequest("read_only", "PATCH", "/api/findings/finding_1"), false);
assert.equal(tenantRoleAllowsRequest("reviewer", "PATCH", "/api/findings/finding_1"), true);
assert.equal(tenantRoleAllowsRequest("reviewer", "POST", "/api/findings/finding_1/comments"), true);
assert.equal(tenantRoleAllowsRequest("read_only", "POST", "/api/findings/finding_1/comments"), false);
assert.equal(tenantRoleAllowsRequest("reviewer", "PATCH", "/api/agent-feedback/feedback_1"), true);
assert.equal(tenantRoleAllowsRequest("read_only", "PATCH", "/api/agent-feedback/feedback_1"), false);
assert.equal(tenantRoleAllowsRequest("reviewer", "POST", "/api/findings/finding_1/github"), true);
assert.equal(tenantRoleAllowsRequest("reviewer", "POST", "/api/findings/finding_1/repro-validation"), true);
assert.equal(tenantRoleAllowsRequest("reviewer", "POST", "/api/findings/finding_1/repro-script"), true);
assert.equal(tenantRoleAllowsRequest("read_only", "POST", "/api/findings/finding_1/repro-script"), false);
assert.equal(tenantRoleAllowsRequest("reviewer", "DELETE", "/api/findings/finding_1/validation-draft"), true);
assert.equal(tenantRoleAllowsRequest("read_only", "DELETE", "/api/findings/finding_1/validation-draft"), false);
assert.equal(tenantRoleAllowsRequest("reviewer", "POST", "/api/findings/finding_1/slack"), true);
assert.equal(tenantRoleAllowsRequest("read_only", "POST", "/api/findings/finding_1/slack"), false);
assert.equal(tenantRoleAllowsRequest("reviewer", "POST", "/api/findings/finding_1/repro"), false);
assert.equal(tenantRoleAllowsRequest("reviewer", "POST", "/api/findings/finding_1/fix-verifications"), false);
assert.equal(tenantRoleAllowsRequest("admin", "POST", "/api/findings/finding_1/fix-verifications"), true);
assert.equal(tenantRoleAllowsRequest("reviewer", "GET", "/api/integrations/slack/install"), false);
assert.equal(tenantRoleAllowsRequest("admin", "GET", "/api/integrations/slack/channels"), true);
assert.equal(tenantRoleAllowsRequest("admin", "PATCH", "/api/settings"), true);
for (const role of ["read_only", "reviewer", "admin", "owner"] as const) {
  assert.equal(tenantRoleAllowsRequest(role, "GET", "/api/merge-risk-settings"), true);
  assert.equal(tenantRoleAllowsRequest(role, "GET", "/api/merge-risk-settings/acme/app"), true);
  assert.equal(tenantRoleAllowsRequest(role, "PUT", "/api/merge-risk-settings/acme/app"), role === "admin" || role === "owner");
}
assert.equal(tenantRoleAllowsRequest("owner", "GET", "/api/admin/metrics"), true);
assert.equal(tenantRoleAllowsRequest("admin", "GET", "/api/admin/metrics"), true);
assert.equal(tenantRoleAllowsRequest("reviewer", "GET", "/api/admin/metrics"), false);
assert.equal(tenantRoleAllowsRequest("read_only", "GET", "/api/admin/metrics"), false);
for (const pathname of ["/api/admin/metrics/", "/api/Admin/Metrics", "/API/ADMIN/METRICS/"]) {
  assert.equal(tenantRoleAllowsRequest("reviewer", "GET", pathname), false);
  assert.equal(tenantRoleAllowsRequest("read_only", "GET", pathname), false);
  assert.equal(tenantRoleAllowsRequest("admin", "GET", pathname), true);
}
assert.equal(tenantRoleAllowsRequest("admin", "POST", "/api/members"), false);
assert.equal(tenantRoleAllowsRequest("admin", "GET", "/api/audit-events"), false);
assert.equal(tenantRoleAllowsRequest("admin", "GET", "/api/service-tokens"), false);
assert.equal(tenantRoleAllowsRequest("admin", "POST", "/api/future-sensitive-operation"), false);
assert.equal(tenantRoleAllowsRequest("owner", "DELETE", "/api/members/member@example.com"), true);

console.log("tenant authorization self-check passed");
assert.equal(tenantRoleAllowsRequest("read_only", "POST", "/api/product-workflows/w/videos/a/download"), true);
assert.equal(tenantRoleAllowsRequest("read_only", "POST", "/api/product-workflows/w/videos"), false);
assert.equal(tenantRoleAllowsRequest("reviewer", "POST", "/api/product-workflows/w/videos"), true);
