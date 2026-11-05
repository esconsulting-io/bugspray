import { suitePlanJsonParser } from "./suite-plan-body.js";
import assert from "node:assert/strict";
import express from "express";
import { once } from "node:events";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createAccessControl } from "./access.js";
import { requiredServiceTokenScope } from "./service-tokens.js";
import { tenantRoleAllowsRequest } from "./tenant-authorization.js";
import { registerSuitePlanningTool } from "./suite-planning-mcp.js";
import { createPrSuiteReports } from "./pr-suite-report.js";
import { createSuitePlanRuntime, suitePlanReportSource } from "./suite-plan-runtime.js";
import { dispatchSuitePlanRoute, registerSuitePlanRoutes, suitePlanRoutePattern } from "./suite-plan-routes.js";
import { planningRouteInput } from "./suite-planning-routes.js";
import type { SuiteRegistryStore } from "./suite-registry-store.js";
import type { checkSuitePlanBridge } from "./suite-plan-bridge-contract.js";
import { HttpError } from "./validation.js";
import { isTenantRole } from "../../shared/types.js";

export async function checkSuitePlanBridgeAdapters(f: Awaited<ReturnType<typeof checkSuitePlanBridge>>, store: SuiteRegistryStore) {
  const runtime = createSuitePlanRuntime({ store, configuration: async () => ({ workspaceId: f.scope.workspaceId, productId: f.scope.productId }),
    coordinator: f.coordinator, inventoryProvider: async () => ({ getPullRequestHead: async () => ({ headSha: f.request.candidate }),
      readManifest: async () => ({ status: "missing", reason: "Unused synthetic read seam" }) }) });
  let latestSubmission = f.submission;
  const api = async (path: string, init?: RequestInit) => {
    const url = new URL(`/api${path}`, "https://synthetic.example"), query = Object.fromEntries(url.searchParams);
    if (url.pathname === "/api/suite-plans" && init?.method === "POST") latestSubmission = JSON.parse(String(init.body));
    if (suitePlanRoutePattern.test(url.pathname)) return dispatchSuitePlanRoute(runtime, init?.method ?? "GET", url.pathname, query, init?.body ? JSON.parse(String(init.body)) : undefined);
    return f.coordinator.prepare(planningRouteInput(url.pathname.split("/").at(-1)!, query));
  };
  const server = new McpServer({ name: "synthetic-plan-bridge", version: "1" });
  registerSuitePlanningTool(server, api);
  const client = new Client({ name: "synthetic-no-model-host", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(a); await client.connect(b);
    const tools = await client.listTools();
    assert.equal(tools.tools.find(t => t.name === "plan_pr_suites")?.annotations?.readOnlyHint, true);
    assert.equal(tools.tools.find(t => t.name === "plan_and_save_pr_suites")?.annotations?.readOnlyHint, false);
    const result = await client.callTool({ name: "plan_and_save_pr_suites", arguments: f.request });
    assert.ok(!result.isError, JSON.stringify(result));
    const value = result.structuredContent as { plan: { id: string }; persistence: { status: string; planId: string } };
    assert.ok(["stored", "duplicate"].includes(value.persistence.status)); assert.equal(value.persistence.planId, value.plan.id);
    assert.equal(value.plan.id, latestSubmission.expectedPlanId);
  } finally { await client.close(); await server.close(); }
  const source = suitePlanReportSource(runtime);
  const report = await createPrSuiteReports({ store, imports: f.imports, source })({ repository: f.scope.repository, pullRequestNumber: f.request.pr, headSha: f.request.candidate });
  assert.equal(report.plans.find(p => p.plan.id === f.plan.id)?.freshness, "superseded");
  assert.equal(report.plans.find(p => p.plan.id === latestSubmission.expectedPlanId)?.freshness, "current");
  const prior = report.ci.attempts.find(a => a.receipt);
  assert.equal(prior?.status, "superseded"); assert.equal(prior?.receipt?.suites[0]?.reportedStatus, "passed");
  assert.ok(!report.blockers.includes("persisted_plan_current_ci_bridge_unavailable"));
  await assert.rejects(source.readPlans({ ...f.scope, workspaceId: "other" }, f.request.pr), /scope/);
  const app = express(); app.post("/api/suite-plans", suitePlanJsonParser); app.use(express.json({ limit: "3mb" }));
  const token = "synthetic-bridge-token-at-least-32-characters", password = "synthetic-local-test-password";
  const access = createAccessControl({ enabled: true, adminPassword: password, apiToken: token, publicOrigin: "", secureCookie: false });
  app.post("/api/session", access.login); app.use("/api", access.requireApiAccess); registerSuitePlanRoutes(app, runtime);
  app.use((error: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (error instanceof HttpError) return res.status(error.status).json({ error: error.message }); next(error);
  });
  const http = app.listen(0, "127.0.0.1"); await once(http, "listening");
  const address = http.address(); assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`, path = `/api/suite-plans/${f.plan.id}?pr=${f.request.pr}`;
  const auth = { Authorization: `Bearer ${token}` };
  try {
    assert.equal((await fetch(base + path)).status, 401);
    const stored = await fetch(base + path, { headers: auth }); assert.equal(stored.status, 200);
    assert.equal(stored.headers.get("Cache-Control"), "no-store");
    assert.equal((await stored.json() as { plan: { id: string } }).plan.id, f.plan.id);
    const oversized = await fetch(base + "/api/suite-plans", { method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: " ".repeat(512 * 1024) + "{}" });
    assert.equal(oversized.status, 413);
    const save = await fetch(base + "/api/suite-plans", { method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify(latestSubmission) });
    assert.equal(save.status, 200); assert.equal((await save.json() as {status:string}).status, "duplicate");
    assert.equal((await fetch(base + "/api/suite-plans", { method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify({ ...latestSubmission, approval: {} }) })).status, 400);
    const dispatch = `/api/suite-plans/${f.plan.id}/dispatch?pr=${f.request.pr}`;
    assert.equal((await fetch(base + dispatch, { method: "POST", headers: auth })).status, 403);
    const login = await fetch(base + "/api/session", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password }) });
    assert.equal(login.status, 200); const cookie = login.headers.get("Set-Cookie")!.split(";")[0];
    const attempt = await fetch(base + dispatch, { method: "POST", headers: { Cookie: cookie, Origin: base } });
    assert.equal(attempt.status, 200); assert.equal((await attempt.json() as {status:string}).status, "blocked");
    assert.equal(requiredServiceTokenScope("GET", "/api/suite-plans"), "read");
    assert.equal(requiredServiceTokenScope("POST", "/api/suite-plans"), "mcp");
    assert.equal(requiredServiceTokenScope("POST", `/api/suite-plans/${f.plan.id}/dispatch`), null);
    assert.equal(tenantRoleAllowsRequest("read_only", "POST", "/api/suite-plans"), false);
    assert.equal(tenantRoleAllowsRequest("reviewer", "POST", `/api/suite-plans/${f.plan.id}/dispatch`), false);
    assert.equal(tenantRoleAllowsRequest("admin", "POST", `/api/suite-plans/${f.plan.id}/dispatch`), true);
  } finally { await new Promise<void>(resolve => http.close(() => resolve())); }
  // Exercise the hosted human-role boundary, rather than the password-admin fixture above.
  const hosted = express();
  hosted.post("/api/suite-plans", suitePlanJsonParser);
  const hostedAccess = createAccessControl({ enabled: true, adminPassword: "", apiToken: token, publicOrigin: "", secureCookie: false,
    accessJwtVerifier: async assertion => {
      if (!isTenantRole(assertion)) throw new Error("Unknown synthetic identity");
      return { id: assertion, email: `${assertion}@example.com`, name: assertion, role: assertion };
    },
    authorizeIdentity: (identity, req) => Boolean(identity.role) && tenantRoleAllowsRequest(identity.role!, req.method, req.path)
  });
  hosted.use(hostedAccess.requireApiAccess);
  registerSuitePlanRoutes(hosted, runtime);
  const hostedHttp = hosted.listen(0, "127.0.0.1"); await once(hostedHttp, "listening");
  const hostedAddress = hostedHttp.address(); assert.ok(hostedAddress && typeof hostedAddress !== "string");
  const hostedBase = `http://127.0.0.1:${hostedAddress.port}`;
  try {
    for (const role of ["read_only", "reviewer", "admin", "owner"]) {
      const response = await fetch(hostedBase + "/api/suite-plans", { method: "POST",
        headers: { "Content-Type": "application/json", Origin: hostedBase, "Cf-Access-Jwt-Assertion": role },
        body: JSON.stringify(latestSubmission)
      });
      assert.equal(response.status, ["admin", "owner"].includes(role) ? 200 : 403, `${role} plan-save authorization`);
      if (response.ok) assert.equal((await response.json() as { status: string }).status, "duplicate");
    }
  } finally { await new Promise<void>(resolve => hostedHttp.close(() => resolve())); }
}
