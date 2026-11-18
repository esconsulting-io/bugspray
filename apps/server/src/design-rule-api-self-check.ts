import assert from "node:assert/strict";
import { once } from "node:events";
import express from "express";
import type { UiReviewProjectList } from "../../shared/design-rule-sets.js";
import { ACORN_DETECTION } from "../../shared/ui-change-detection.js";
import { createAccessControl } from "./access.js";
import { createSqliteCatalogStore } from "./catalog-sqlite.js";
import { agentRule, designRuleDatabase, fakeRuleRepositoryAccess, ruleManifest } from "./design-rule-repository-self-check.js";
import { registerDesignRuleRoutes } from "./design-rule-routes.js";
import { createDesignRules } from "./design-rules.js";
import { tenantRoleAllowsRequest } from "./tenant-authorization.js";

const roles = ["read_only", "reviewer", "admin", "owner"] as const;
type Role = typeof roles[number];
const github = fakeRuleRepositoryAccess();
github.put("main", "design/rules.json", ruleManifest("acorn-ui", [agentRule("forms/label"), agentRule("css/units")]));
github.put("main", "billing/rules.json", ruleManifest("billing-ui", [agentRule("forms/label", "Billing labels win in billing."), agentRule("billing/totals")]));
const pinned = github.head();
let environment: string | undefined;

const app = express();
app.use(express.json());
const access = createAccessControl({ enabled: true, adminPassword: "", apiToken: "", publicOrigin: "", secureCookie: false,
  // Authentication is supplied at its verifier seam; the real middleware and role policy run below.
  accessJwtVerifier: async assertion => {
    if (!(roles as readonly string[]).includes(assertion)) throw new Error("Unknown test identity");
    return { id: assertion, email: `${assertion}@example.com`, name: assertion, role: assertion as Role };
  }, authorizeIdentity: (identity, req) => tenantRoleAllowsRequest(identity.role!, req.method, new URL(req.originalUrl, "http://test").pathname) });
app.use("/api", access.requireApiAccess);
const store = createSqliteCatalogStore(designRuleDatabase());
registerDesignRuleRoutes(app, store, { baseUrl: "https://bugspray.example", environment: () => environment, access: () => github.access });
const listener = app.listen(0, "127.0.0.1");
await once(listener, "listening");

try {
  const address = listener.address(); assert.ok(address && typeof address === "object");
  const base = `http://127.0.0.1:${address.port}/api`;
  const call = async (role: Role | "unknown", method: string, path: string, body?: unknown) => {
    const response = await fetch(`${base}${path}`, { method, headers: { "Content-Type": "application/json", "cf-access-jwt-assertion": role, Origin: new URL(base).origin }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, allow: response.headers.get("allow"), body: (method === "HEAD" ? null : await response.json()) as Record<string, any> };
  };

  // The env-var fallback: none, invalid, then a valid configuration listed read-only while no project exists.
  let list = (await call("read_only", "GET", "/ui-review/projects")).body as UiReviewProjectList;
  assert.deepEqual(list, { source: "none", projects: [], environment: { configured: false, valid: false, projects: [] }, capabilities: { canAdminister: false } });
  environment = "[{\"id\":\"broken\"}]";
  list = (await call("admin", "GET", "/ui-review/projects")).body as UiReviewProjectList;
  assert.deepEqual([list.source, list.environment.configured, list.environment.valid, list.capabilities.canAdminister], ["none", true, false, true]);
  const legacyRule = { id: "legacy-label", scope: "settings", criterion: "Labels name the setting.", source: { url: "https://example.com/guide", revision: "r1" }, method: "judge", requiredText: ["title"] };
  environment = JSON.stringify([
    { id: "acme.web", manifests: [{ repository: "acme/design", repositoryId: 456, path: "design/rules.json", commit: pinned }], rules: [legacyRule], clefMinConfidence: 0.8 },
    { id: "acme.billing", manifests: [{ repository: "acme/design", repositoryId: 456, path: "billing/rules.json" }] },
    { id: "acme.legacy", rules: [legacyRule] }
  ]);
  list = (await call("read_only", "GET", "/ui-review/projects")).body as UiReviewProjectList;
  assert.equal(list.source, "environment");
  assert.deepEqual(list.environment.projects[0], { key: "acme.web", manifests: [{ repository: "acme/design", repositoryId: 456, path: "design/rules.json", commit: pinned }], legacyRuleCount: 1, clefMinConfidence: 0.8 });
  assert.equal(list.environment.projects[1].manifests[0].commit, null);
  // Change detection for an environment project: nothing configured, nothing to report, a notice saying so.
  const envDetection = await call("read_only", "GET", "/ui-review/projects/acme.web/change-detection");
  assert.deepEqual([envDetection.status, envDetection.body.detection, envDetection.body.lintPackages, envDetection.body.configured], [200, null, [], false]);
  assert.match(envDetection.body.notices[0], /environment fallback.*Acorn preset/);
  assert.equal((await call("read_only", "GET", "/ui-review/projects/acme.missing/change-detection")).status, 404);

  // import-environment: admins only; imports each manifest source once, creates the projects, reports skipped legacy rules.
  assert.equal((await call("reviewer", "POST", "/ui-review/projects/import-environment", { requestId: "seed" })).status, 403);
  const seeded = await call("admin", "POST", "/ui-review/projects/import-environment", { requestId: "seed" });
  assert.equal(seeded.status, 201, JSON.stringify(seeded.body));
  assert.deepEqual(seeded.body.projects.map((project: { key: string }) => project.key), ["acme.web", "acme.billing"]);
  assert.deepEqual(seeded.body.projects[0].ruleSets.map((set: { name: string }) => set.name), ["acorn-ui"]);
  assert.equal(seeded.body.projects[0].clefMinConfidence, 0.8);
  assert.deepEqual(seeded.body.ruleSets.map((set: { name: string; source: { commit: string } }) => [set.name, set.source.commit]), [["acorn-ui", pinned], ["billing-ui", github.head()]]);
  assert.match(seeded.body.notices.join(" "), /acme\.web: 1 hand-copied rule in the environment configuration was not imported/);
  assert.match(seeded.body.notices.join(" "), /acme\.legacy has no manifest sources/);
  assert.equal((await call("admin", "POST", "/ui-review/projects/import-environment", { requestId: "seed-again" })).body.code, "projects_exist");
  list = (await call("read_only", "GET", "/ui-review/projects")).body as UiReviewProjectList;
  assert.equal(list.source, "database"); assert.equal(list.projects.length, 2); assert.equal(list.environment.valid, true);

  // Rule sets: create (201), replay (200), read by name, admin-only changes.
  const setInput = { requestId: "set-1", name: "forms-ui", description: "Forms" };
  assert.equal((await call("reviewer", "POST", "/design-rule-sets", setInput)).status, 403);
  const created = await call("admin", "POST", "/design-rule-sets", setInput);
  assert.equal(created.status, 201);
  const replayed = await call("admin", "POST", "/design-rule-sets", setInput);
  assert.deepEqual([replayed.status, replayed.body.replayed], [200, true]);
  const set = await call("read_only", "GET", "/design-rule-sets/forms-ui");
  assert.equal(set.body.id, created.body.result.ruleSetId);
  assert.equal((await call("read_only", "GET", "/design-rule-sets")).body.items.length, 3);
  assert.equal((await call("reviewer", "PATCH", "/design-rule-sets/forms-ui", { requestId: "rename", expectedVersion: 1, description: "Edited" })).status, 403);
  assert.equal((await call("admin", "PATCH", "/design-rule-sets/forms-ui", { requestId: "rename", expectedVersion: 1, description: "Edited" })).status, 200);

  // Rules: reviewers edit; IDs with "/" travel URL-encoded; revisions are readable and restorable.
  const rule = agentRule("forms/primary-button");
  assert.equal((await call("read_only", "POST", "/design-rule-sets/forms-ui/rules", { requestId: "rule-1", rule })).status, 403);
  const added = await call("reviewer", "POST", "/design-rule-sets/forms-ui/rules", { requestId: "rule-1", rule });
  assert.equal(added.status, 201, JSON.stringify(added.body));
  const firstRevision = added.body.result.revisionId as string;
  const rulePath = `/design-rule-sets/forms-ui/rules/${encodeURIComponent("forms/primary-button")}`;
  assert.equal((await call("read_only", "GET", rulePath)).body.rule.agent.check, rule.agent.check);
  const invalid = await call("reviewer", "PATCH", rulePath, { requestId: "rule-bad", expectedRevisionId: firstRevision, rule: { ...rule, priority: "P9" } });
  assert.equal(invalid.status, 400); assert.ok(invalid.body.fieldErrors, JSON.stringify(invalid.body));
  const edited = await call("reviewer", "PATCH", rulePath, { requestId: "rule-2", expectedRevisionId: firstRevision, rule: { ...rule, agent: { check: "Exactly one primary button." } } });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  const stale = await call("reviewer", "PATCH", rulePath, { requestId: "rule-3", expectedRevisionId: firstRevision, rule });
  assert.deepEqual([stale.status, stale.body.code], [409, "version_conflict"]);
  const asOf = await call("read_only", "GET", `${rulePath}?revisionId=${firstRevision}`);
  assert.deepEqual([asOf.body.rule.agent.check, asOf.body.current], [rule.agent.check, false]);
  assert.equal((await call("read_only", "GET", `${rulePath}?other=1`)).status, 400);
  const revisions = await call("read_only", "GET", "/design-rule-sets/forms-ui/revisions?limit=10");
  assert.equal(revisions.body.items.length, 2);
  assert.equal((await call("read_only", "GET", `/design-rule-sets/forms-ui/revisions/${firstRevision}`)).body.id, firstRevision);
  assert.equal((await call("read_only", "POST", `/design-rule-sets/forms-ui/revisions/${firstRevision}/restore`, { requestId: "restore" })).status, 403);
  const restored = await call("reviewer", "POST", `/design-rule-sets/forms-ui/revisions/${firstRevision}/restore`, { requestId: "restore" });
  assert.equal(restored.status, 200, JSON.stringify(restored.body));
  assert.equal((await call("read_only", "GET", rulePath)).body.rule.agent.check, rule.agent.check);
  const current = (await call("read_only", "GET", rulePath)).body.revisionId;
  assert.equal((await call("reviewer", "DELETE", rulePath, { requestId: "remove", expectedRevisionId: current })).status, 200);
  assert.equal((await call("read_only", "GET", rulePath)).status, 404);

  // Projects: merged rules with hiddenBy, admin edits with versions, delete.
  const billing = await call("read_only", "GET", "/ui-review/projects/acme.billing/rules");
  assert.equal(billing.status, 200);
  const project = await call("admin", "POST", "/ui-review/projects", { requestId: "project", key: "acme.forms", name: "Forms", ruleSets: ["forms-ui", "acorn-ui"] });
  assert.equal(project.status, 201, JSON.stringify(project.body));
  const merged = await call("read_only", "GET", "/ui-review/projects/acme.forms/rules");
  assert.deepEqual(merged.body.items.map((item: { rule: { id: string } }) => item.rule.id).sort(), ["css/units", "forms/label"]);
  // Change detection: lint packages come from visible lint rules only; settings resolve through the preset.
  const lintRule = (id: string, pkg: string) => ({ ...agentRule(id), enforcement: "lint", agent: undefined, lint: { tool: "eslint", rule: "acme/x", introducedIn: { package: pkg, version: "2.0.0" } } });
  for (const [set, rule] of [["forms-ui", lintRule("lint/tokens", "@acme/ui-lint")], ["acorn-ui", lintRule("lint/tokens", "@hidden/lint")], ["acorn-ui", lintRule("lint/extra", "@acme/a-lint")]] as const) {
    assert.equal((await call("reviewer", "POST", `/design-rule-sets/${set}/rules`, { requestId: `lint-${set}-${rule.id}`, rule })).status, 201);
  }
  const unconfigured = (await call("read_only", "GET", "/ui-review/projects/acme.forms/change-detection")).body;
  assert.deepEqual([unconfigured.project, unconfigured.configured, unconfigured.detection, unconfigured.lintPackages], ["acme.forms", false, null, ["@acme/a-lint", "@acme/ui-lint"]]);
  assert.match(unconfigured.notices[0], /falls back to the built-in Acorn preset.*Settings → UI review/);

  assert.equal((await call("admin", "PATCH", "/ui-review/projects/acme.forms", { requestId: "p-edit", expectedVersion: 1, name: "Renamed" })).body.result.key, "acme.forms");
  assert.equal((await call("read_only", "GET", "/ui-review/projects/acme.forms")).body.name, "Renamed");
  assert.equal((await call("admin", "PATCH", "/ui-review/projects/acme.forms", { requestId: "p-detect", expectedVersion: 2, changeDetection: { preset: "acorn" } })).status, 200);
  const acorn = (await call("read_only", "GET", "/ui-review/projects/acme.forms/change-detection")).body;
  assert.deepEqual([acorn.configured, acorn.detection, acorn.notices], [true, ACORN_DETECTION, []]);
  assert.deepEqual((await call("read_only", "GET", "/ui-review/projects/acme.forms")).body.changeDetection, { preset: "acorn" });
  // Repositories recorded by the UI review tools (as the Worker's read-only source) are listed on each project.
  const tools = createDesignRules(store, { principal: "service:mcp", canWrite: false, administer: false, baseUrl: "https://bugspray.example" });
  await tools.recordProjectRepository("acme.forms", "Acme/Forms");
  const listed = ((await call("read_only", "GET", "/ui-review/projects")).body as UiReviewProjectList).projects;
  assert.deepEqual(listed.find(item => item.key === "acme.forms")?.repositories.map(item => item.repository), ["acme/forms"]);
  assert.deepEqual(listed.find(item => item.key === "acme.web")?.repositories, []);
  assert.deepEqual((await call("read_only", "GET", "/ui-review/projects/acme.forms")).body.repositories.map((item: { repository: string }) => item.repository), ["acme/forms"]);
  assert.equal((await call("admin", "DELETE", "/ui-review/projects/acme.forms", { requestId: "p-delete", expectedVersion: 3 })).status, 200);
  assert.equal((await call("read_only", "GET", "/ui-review/projects/acme.forms")).status, 404);

  // Import, export and drift over HTTP.
  github.put("main", "forms/rules.json", ruleManifest("checkout-ui", [agentRule("checkout/pay")]));
  assert.equal((await call("reviewer", "POST", "/design-rule-sets/import", { requestId: "import", repository: "acme/design", path: "forms/rules.json" })).status, 403);
  const imported = await call("admin", "POST", "/design-rule-sets/import", { requestId: "import", repository: "acme/design", path: "forms/rules.json" });
  assert.equal(imported.status, 201, JSON.stringify(imported.body));
  assert.equal(imported.body.ruleSet.name, "checkout-ui");
  assert.equal((await call("admin", "POST", "/design-rule-sets/import", { requestId: "import", repository: "acme/design", path: "forms/rules.json" })).status, 200, "a replayed import answers 200");
  assert.equal((await call("read_only", "GET", "/design-rule-sets/checkout-ui/export-status")).body.status, "never_exported");
  assert.equal((await call("reviewer", "POST", "/design-rule-sets/checkout-ui/export", { requestId: "export" })).status, 403);
  const exported = await call("admin", "POST", "/design-rule-sets/checkout-ui/export", { requestId: "export" });
  assert.equal(exported.status, 200, JSON.stringify(exported.body));
  assert.equal(exported.body.export.written, true);
  assert.equal((await call("read_only", "GET", "/design-rule-sets/checkout-ui/export-status")).body.status, "in_sync");

  // Methods: 405 with Allow (owners pass the role policy for unlisted methods); action segments stay valid names.
  for (const [method, path, allow] of [
    ["DELETE", "/design-rule-sets/forms-ui", "GET, HEAD, PATCH"],
    ["PUT", "/ui-review/projects", "GET, HEAD, POST"],
    ["GET", "/design-rule-sets/forms-ui/export", "POST"],
    ["POST", "/design-rule-sets/forms-ui/export-status", "GET, HEAD"],
    ["PATCH", "/design-rule-sets/import", "GET, HEAD, PATCH, POST"],
    ["PUT", "/ui-review/projects/import-environment", "GET, HEAD, PATCH, DELETE, POST"],
    ["POST", "/ui-review/projects/acme.web", "GET, HEAD, PATCH, DELETE"],
    ["POST", "/ui-review/projects/acme.web/change-detection", "GET, HEAD"]
  ] as const) {
    const response = await call("owner", method, path, method === "GET" ? undefined : { requestId: "method" });
    if (method === "PATCH" && path === "/design-rule-sets/import") { assert.notEqual(response.status, 405, "PATCH reaches the rule set named import"); continue; }
    assert.deepEqual([response.status, response.allow], [405, allow], `${method} ${path}`);
  }
  assert.equal((await call("read_only", "GET", "/design-rule-sets/import")).status, 404);
  assert.equal((await call("read_only", "HEAD", "/design-rule-sets")).status, 200);
  assert.equal((await call("unknown", "GET", "/design-rule-sets")).status, 401);
  assert.equal((await call("read_only", "GET", "/design-rule-sets/forms-ui?unexpected=1")).status, 400);
  console.log("design rule HTTP routes, roles, env fallback, import-environment and replay self-check passed");
} finally {
  listener.close();
}
