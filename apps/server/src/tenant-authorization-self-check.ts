import assert from "node:assert/strict";
import { tenantRoleAllowsRequest } from "./tenant-authorization.js";

for (const role of ["read_only", "reviewer", "admin", "owner"] as const) {
  const admin = role === "admin" || role === "owner";
  assert.equal(tenantRoleAllowsRequest(role, "GET", "/api/integrations/github/installations"), admin);
  assert.equal(tenantRoleAllowsRequest(role, "POST", "/api/integrations/github/reconnect"), admin);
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
for (const role of ["read_only", "reviewer", "admin", "owner"] as const) {
  assert.equal(tenantRoleAllowsRequest(role, "POST", "/api/preflight/re-enable"), role === "owner");
  assert.equal(tenantRoleAllowsRequest(role, "PUT", "/api/members/member@example.com/github"), role === "owner");
}
assert.equal(tenantRoleAllowsRequest("admin", "GET", "/api/audit-events"), false);
assert.equal(tenantRoleAllowsRequest("admin", "GET", "/api/service-tokens"), false);
assert.equal(tenantRoleAllowsRequest("admin", "POST", "/api/future-sensitive-operation"), false);
assert.equal(tenantRoleAllowsRequest("owner", "DELETE", "/api/members/member@example.com"), true);

console.log("tenant authorization self-check passed");
assert.equal(tenantRoleAllowsRequest("read_only", "POST", "/api/product-workflows/w/videos/a/download"), true);
assert.equal(tenantRoleAllowsRequest("read_only", "POST", "/api/product-workflows/w/videos"), false);
assert.equal(tenantRoleAllowsRequest("reviewer", "POST", "/api/product-workflows/w/videos"), true);

// Design rules: reads for everyone, rule edits and restores for reviewers, sets/projects/import/export for admins.
const designRuleRoles: [method: string, path: string, minimum: "read_only" | "reviewer" | "admin" | "owner"][] = [
  ["GET", "/api/ui-review/projects", "read_only"],
  ["GET", "/api/ui-review/projects/acme.web", "read_only"],
  ["GET", "/api/ui-review/projects/import-environment", "read_only"],
  ["GET", "/api/ui-review/projects/acme.web/rules", "read_only"],
  ["GET", "/api/ui-review/projects/acme.web/change-detection", "read_only"],
  ["GET", "/api/design-rule-sets", "read_only"],
  ["GET", "/api/design-rule-sets/import", "read_only"],
  ["GET", "/api/design-rule-sets/acorn-ui/export-status", "read_only"],
  ["GET", "/api/design-rule-sets/acorn-ui/rules/forms%2Fprimary-button", "read_only"],
  ["GET", "/api/design-rule-sets/acorn-ui/revisions/r1", "read_only"],
  ["POST", "/api/design-rule-sets/acorn-ui/rules", "reviewer"],
  ["PATCH", "/api/design-rule-sets/acorn-ui/rules/forms%2Fprimary-button", "reviewer"],
  ["DELETE", "/api/design-rule-sets/acorn-ui/rules/forms%2Fprimary-button", "reviewer"],
  ["POST", "/api/design-rule-sets/acorn-ui/revisions/r1/restore", "reviewer"],
  ["POST", "/api/design-rule-sets", "admin"],
  ["PATCH", "/api/design-rule-sets/acorn-ui", "admin"],
  ["POST", "/api/design-rule-sets/import", "admin"],
  ["POST", "/api/design-rule-sets/acorn-ui/export", "admin"],
  ["POST", "/api/ui-review/projects", "admin"],
  ["POST", "/api/ui-review/projects/import-environment", "admin"],
  ["PATCH", "/api/ui-review/projects/acme.web", "admin"],
  ["DELETE", "/api/ui-review/projects/acme.web", "admin"],
  ["DELETE", "/api/design-rule-sets/acorn-ui", "owner"],
  ["PATCH", "/api/design-rule-sets/acorn-ui/revisions/r1", "owner"],
  ["GET", "/api/ui-review/traces", "read_only"],
  ["HEAD", "/api/ui-review/traces/trc_abcdefgh", "read_only"],
  ["GET", "/api/ui-review/traces/trc_abcdefgh/rules/forms%2Fprimary-button", "read_only"],
  ["POST", "/api/ui-review/traces", "owner"],
  ["DELETE", "/api/ui-review/traces/trc_abcdefgh", "owner"]
];
const roleOrder = ["read_only", "reviewer", "admin", "owner"] as const;
for (const [method, path, minimum] of designRuleRoles) for (const role of roleOrder) {
  assert.equal(tenantRoleAllowsRequest(role, method, path), roleOrder.indexOf(role) >= roleOrder.indexOf(minimum), `${role} ${method} ${path}`);
}
console.log("design rule authorization self-check passed");

// Blueprints: reading, selection and checks are the agent path for every member; authoring and suggestions are reviewer work.
const blueprintRoles: [method: string, path: string, minimum: typeof roleOrder[number]][] = [
  ["GET", "/api/blueprints", "read_only"],
  ["GET", "/api/blueprints/bp_starter-list/failed-checks", "read_only"],
  ["GET", "/api/blueprint-assets/bpa_abcdefgh", "read_only"],
  ["GET", "/api/blueprint-checks/bpc_abcdefgh", "read_only"],
  ["POST", "/api/blueprint-selection", "read_only"],
  ["POST", "/api/blueprint-checks", "read_only"],
  ["POST", "/api/blueprints", "reviewer"],
  ["PUT", "/api/blueprints/bp_starter-list/draft", "reviewer"],
  ["DELETE", "/api/blueprints/bp_starter-list/draft", "reviewer"],
  ["POST", "/api/blueprints/bp_starter-list/publish", "reviewer"],
  ["POST", "/api/blueprints/bp_starter-list/archive", "reviewer"],
  ["POST", "/api/blueprints/bp_starter-list/restore", "reviewer"],
  ["POST", "/api/blueprints/bp_starter-list/examples", "reviewer"],
  ["POST", "/api/blueprints/bp_starter-list/edits", "reviewer"],
  ["POST", "/api/blueprint-assets", "reviewer"],
  ["POST", "/api/blueprint-suggestions", "reviewer"],
  ["POST", "/api/blueprint-checks/bpc_abcdefgh/return", "reviewer"],
  ["POST", "/api/blueprint-checks/bpc_abcdefgh/recheck", "reviewer"],
  ["DELETE", "/api/blueprints/bp_starter-list", "owner"],
  ["PATCH", "/api/blueprint-checks/bpc_abcdefgh", "owner"]
];
for (const [method, path, minimum] of blueprintRoles) for (const role of roleOrder) {
  assert.equal(tenantRoleAllowsRequest(role, method, path), roleOrder.indexOf(role) >= roleOrder.indexOf(minimum), `${role} ${method} ${path}`);
}
console.log("blueprint authorization self-check passed");
