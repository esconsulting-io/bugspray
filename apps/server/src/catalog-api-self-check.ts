import { checkRetrievalAdapter } from "./catalog-retrieval-self-check.js";
import { videoFixture } from "./catalog-video-self-check.js";
import { checkAncestorAdapter } from "./catalog-ancestor-self-check.js";
import { checkWorkflowAdapter } from "./catalog-workflow-self-check.js";
import { checkAreaAdapter } from "./catalog-area-contract-self-check.js";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import express from "express";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { createAccessControl } from "./access.js";
import { tenantRoleAllowsRequest } from "./tenant-authorization.js";
import { registerCatalogRoutes } from "./catalog-routes.js";
import { createSqliteCatalogStore, initializeCatalog } from "./catalog-sqlite.js";
import { availablePort, jsonRequest, startTestServer, waitForServer } from "./self-check-utils.js";

export async function withCatalogServer(check: (base: string, directory: string) => Promise<void>, authenticated = false, ui = false) {
  const root = path.resolve(import.meta.dirname, "../../..");
  const directory = await mkdtemp(path.join(tmpdir(), "bugspray-catalog-api-"));
  const port = await availablePort();
  const base = `http://127.0.0.1:${port}`;
  const server = startTestServer(root, { PORT: String(port), HOST: "127.0.0.1", NODE_ENV: "development", QA_SUITE_API_ONLY: ui ? "0" : "1", QA_SUITE_DATA_DIR: directory, QA_SUITE_PUBLIC_URL: base, QA_SUITE_TOKEN: authenticated ? "catalog-test-bootstrap-token-32-characters" : "", BUGSPRAY_ADMIN_PASSWORD: authenticated ? "catalog-test-only-password" : "", BUGSPRAY_ENABLE_REPRO_EXECUTION: "0" });
  try { await waitForServer(server.child, base, server.output); await check(base, directory); }
  finally { server.child.kill("SIGTERM"); await new Promise<void>(resolve => server.child.exitCode !== null ? resolve() : server.child.once("exit", () => resolve())); await rm(directory, { recursive: true, force: true }); }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const database = new DatabaseSync(":memory:");
  database.exec("PRAGMA foreign_keys = ON; CREATE TABLE artifacts(id TEXT PRIMARY KEY,finding_id TEXT,repro_run_id TEXT,kind TEXT,filename TEXT,mime_type TEXT,size_bytes INTEGER,storage_path TEXT,created_at TEXT)");
  initializeCatalog(database);
  const app = express();
  app.use(express.json());
  const access = createAccessControl({ enabled: true, adminPassword: "", apiToken: "", publicOrigin: "", secureCookie: false,
    // Authentication is supplied at its verifier seam; the real middleware and role policy run below.
    accessJwtVerifier: async assertion => {
      if (!["read_only", "reviewer"].includes(assertion)) throw new Error("Unknown test identity");
      return { id: assertion, email: `${assertion}@example.com`, name: assertion, role: assertion as "read_only" | "reviewer" };
    }, authorizeIdentity: (identity, req) => tenantRoleAllowsRequest(identity.role!, req.method, new URL(req.originalUrl, "http://test").pathname) });
  app.use("/api", access.requireApiAccess);
  registerCatalogRoutes(app, createSqliteCatalogStore(database), "https://catalog.example", { downloadKey: "synthetic-api-video-signing-key", videoStorage: { column: "storage_path", async put() {}, async delete() {} } });
  const listener = app.listen(0, "127.0.0.1");
  await once(listener, "listening");
  try {
    const address = listener.address(); assert.ok(address && typeof address === "object");
    const url = `http://127.0.0.1:${address.port}/api/products`;
    const request = (role: string, method = "GET", body?: unknown, target = url) => fetch(target, { method, headers: { "Content-Type": "application/json", "cf-access-jwt-assertion": role, Origin: new URL(url).origin }, ...(body ? { body: JSON.stringify(body) } : {}) });
    assert.equal((await request("unknown")).status, 401);
    assert.equal((await request("read_only", "POST", { requestId: "denied", name: "Denied" })).status, 403);
    const created = await request("reviewer", "POST", { requestId: "allowed", name: "Allowed" });
    assert.equal(created.status, 201);
    const list = await (await request("read_only")).json() as { items: Array<{ author: string }>; capabilities: { canCreateProduct: boolean } };
    assert.equal(list.capabilities.canCreateProduct, false);
    assert.equal(list.items[0].author, "user:reviewer");
    const productId = (await created.json() as { result: { id: string } }).result.id;
    const areaUrl = `${url}/${productId}/areas`;
    assert.equal((await request("unknown", "GET", undefined, areaUrl)).status, 401);
    assert.equal((await request("read_only", "POST", { requestId: "denied-area", name: "Denied" }, areaUrl)).status, 403);
    const areaResponse = await request("reviewer", "POST", { requestId: "allowed-area", name: "Allowed area" }, areaUrl);
    assert.equal(areaResponse.status, 201);
    const areaId = (await areaResponse.json() as { result: { id: string } }).result.id;
    const detailUrl = `${url.replace(/products$/, "product-areas")}/${areaId}`;
    assert.equal((await request("read_only", "PATCH", { requestId: "denied-area-edit", expectedVersion: 1, name: "Denied" }, detailUrl)).status, 403);
    const workflowUrl = `${detailUrl}/workflows`;
    const workflowInput = { requestId: "allowed-workflow", name: "Read account", behavior: "Open account", expectedResult: "Account visible" };
    assert.equal((await request("unknown", "POST", workflowInput, workflowUrl)).status, 401);
    assert.equal((await request("read_only", "POST", workflowInput, workflowUrl)).status, 403);
    const workflowCreated = await request("reviewer", "POST", workflowInput, workflowUrl);
    assert.equal(workflowCreated.status, 201);
    const workflowId = (await workflowCreated.json() as { result: { id: string } }).result.id;
    for (const route of ["resolve-current", "resolve-definitions"]) {
      const body = route === "resolve-current" ? { productId, workflowIds: [workflowId] } : { productId, references: [{ workflowId, definitionId: crypto.randomUUID() }] };
      const target = `${url.replace(/products$/, "product-workflows")}/${route}`;
      assert.equal((await request("unknown", "POST", body, target)).status, 401);
      assert.equal((await request("read_only", "POST", body, target)).status, 200);
      assert.equal((await request("read_only", "GET", undefined, target)).status, 405);
    }
    for (const [suffix, method] of [["/videos/unknown", "PATCH"], ["/videos/unknown", "DELETE"], ["/videos/unknown/replace", "POST"]]) {
      const target = `${url.replace(/products$/, "product-workflows")}/${workflowId}${suffix}`;
      const body = { requestId: "denied-video-change", expectedVersion: 1 };
      assert.equal((await request("unknown", method, body, target)).status, 401);
      assert.equal((await request("read_only", method, body, target)).status, 403);
    }
    const workflowDetail = `${url.replace(/products$/, "product-workflows")}/${workflowId}`;
    const videoWorkflowResponse = await request("reviewer", "POST", { ...workflowInput, requestId: "video-auth-workflow", name: "Video authorization", behavior: "Watch the synthetic reference" }, workflowUrl);
    const videoWorkflowId = (await videoWorkflowResponse.json() as { result: { id: string } }).result.id;
    const videoRoute = `${url.replace(/products$/, "product-workflows")}/${videoWorkflowId}/videos`;
    const videoBody = { requestId: "video-auth-attach", expectedVersion: 1, title: "Authorized clip", video: await videoFixture() };
    assert.equal((await request("unknown", "POST", videoBody, videoRoute)).status, 401);
    assert.equal((await request("read_only", "POST", videoBody, videoRoute)).status, 403);
    assert.equal((await request("reviewer", "POST", videoBody, videoRoute)).status, 200);
    const videos = await (await request("read_only", "GET", undefined, videoRoute)).json() as { items: { artifactId: string }[] };
    assert.equal(videos.items.length, 1);
    const downloadRoute = `${videoRoute}/${videos.items[0].artifactId}/download`;
    assert.equal((await request("unknown", "POST", {}, downloadRoute)).status, 401);
    const authorizedDownload = await request("read_only", "POST", {}, downloadRoute);
    assert.equal(authorizedDownload.status, 200);
    assert.match((await authorizedDownload.json() as { downloadUrl: string }).downloadUrl, /signature=/);
    assert.equal((await request("read_only", "POST", {}, `${videoRoute}/wrong/download`)).status, 404);

    assert.equal((await request("read_only", "GET", undefined, workflowDetail)).status, 200);
    const searchUrl = `${url.replace(/products$/, "product-workflows")}?productId=${productId}&query=Open`;
    assert.equal((await request("unknown", "GET", undefined, searchUrl)).status, 401);
    const receiptsBefore = database.prepare("SELECT COUNT(*) AS n FROM catalog_mutations").get();
    const searchResponse = await request("read_only", "GET", undefined, searchUrl);
    assert.equal(searchResponse.status, 200);
    const searchData = await searchResponse.json() as { items: Array<{ capabilities: { canUpdateWorkflow: boolean } }> };
    assert.equal(searchData.items.length, 1); assert.equal(searchData.items[0].capabilities.canUpdateWorkflow, false);
    assert.deepEqual(database.prepare("SELECT COUNT(*) AS n FROM catalog_mutations").get(), receiptsBefore);
    for (const suffix of ["&cursor=", "&cursor=bad", "&areaId=missing", "&limit=101", `&query=${"a".repeat(121)}`]) assert.equal((await request("read_only", "GET", undefined, `${searchUrl}${suffix}`)).status, 400);
    assert.equal((await request("read_only", "GET", undefined, searchUrl.replace(productId, "missing"))).status, 404);

    assert.equal((await request("unknown", "GET", undefined, workflowDetail)).status, 401);
    assert.equal((await request("reviewer", "POST", workflowInput, workflowUrl)).status, 200);
    assert.equal((await request("reviewer", "POST", { ...workflowInput, requestId: "duplicate-workflow" }, workflowUrl)).status, 409);
    assert.equal((await request("reviewer", "POST", { ...workflowInput, requestId: "invalid-workflow", expectedResult: " " }, workflowUrl)).status, 400);
    const edit = { requestId: "auth-workflow-edit", expectedVersion: 1, expectedResult: "New authorized expectation" };
    assert.equal((await request("unknown", "PATCH", edit, workflowDetail)).status, 401);
    assert.equal((await request("read_only", "PATCH", edit, workflowDetail)).status, 403);
    const savedEdit = await request("reviewer", "PATCH", edit, workflowDetail);
    assert.equal(savedEdit.status, 200);
    const editId = (await savedEdit.json() as { result: { definitionId: string } }).result.definitionId;
    const historyUrl = `${workflowDetail}/definitions`;
    assert.equal((await request("unknown", "GET", undefined, historyUrl)).status, 401);
    assert.equal((await request("read_only", "GET", undefined, historyUrl)).status, 200);
    assert.equal((await request("unknown", "GET", undefined, `${historyUrl}/${editId}`)).status, 401);
    assert.equal((await request("read_only", "GET", undefined, `${historyUrl}/${editId}`)).status, 200);
    assert.equal((await request("read_only", "PATCH", edit, workflowDetail)).status, 403, "replays require current authorization");
    assert.equal((await request("reviewer", "DELETE", undefined, `${historyUrl}/${editId}`)).status, 403);
    assert.equal((await request("reviewer", "PATCH", { ...edit, requestId: "auth-stale" }, workflowDetail)).status, 409);
    for (const action of ["move", "archive", "restore"]) {
      const body = { requestId: `auth-${action}`, expectedVersion: 2, ...(action === "move" ? { areaId } : {}) };
      assert.equal((await request("unknown", "POST", body, `${workflowDetail}/${action}`)).status, 401);
      assert.equal((await request("read_only", "POST", body, `${workflowDetail}/${action}`)).status, 403);
    }
    const otherProduct = await (await request("reviewer", "POST", { requestId: "auth-other-product", name: "Other lifecycle product" })).json() as { result: { id: string } };
    const otherArea = await (await request("reviewer", "POST", { requestId: "auth-other-area", name: "Other lifecycle area" }, `${url}/${otherProduct.result.id}/areas`)).json() as { result: { id: string } };
    const invalidMove = await request("reviewer", "POST", { requestId: "auth-cross-product", expectedVersion: 2, areaId: otherArea.result.id }, `${workflowDetail}/move`);
    assert.equal(invalidMove.status, 400); assert.equal((await invalidMove.json() as { code: string }).code, "invalid_parent");
    assert.equal((await request("reviewer", "POST", { requestId: "auth-same-area", expectedVersion: 2, areaId }, `${workflowDetail}/move`)).status, 200);
    const archive = { requestId: "auth-archive", expectedVersion: 2 };
    assert.equal((await request("reviewer", "POST", archive, `${workflowDetail}/archive`)).status, 200);
    assert.equal((await request("read_only", "POST", archive, `${workflowDetail}/archive`)).status, 403);
    assert.equal((await request("read_only", "GET", undefined, `${historyUrl}/${editId}`)).status, 200);
    assert.equal((await request("reviewer", "POST", { requestId: "auth-restore", expectedVersion: 3 }, `${workflowDetail}/restore`)).status, 200);
    assert.equal((await request("reviewer", "GET", undefined, `${workflowDetail}/move`)).headers.get("allow"), "POST");
    for (const path of [detailUrl, `${url}/${productId}`]) for (const action of ["archive", "restore"]) {
      const body = { requestId: `auth-ancestor-${action}`, expectedVersion: 1 };
      assert.equal((await request("unknown", "POST", body, `${path}/${action}`)).status, 401);
      assert.equal((await request("read_only", "POST", body, `${path}/${action}`)).status, 403);
    }
    const areaDetail = await (await request("read_only", "GET", undefined, detailUrl)).json() as { author: string; capabilities: { canUpdateArea: boolean } };
    assert.equal(areaDetail.author, "user:reviewer"); assert.equal(areaDetail.capabilities.canUpdateArea, false);
    assert.equal((await request("reviewer", "POST", { requestId: "auth-area-archive", expectedVersion: 1 }, `${detailUrl}/archive`)).status, 200);
    assert.equal((await request("reviewer", "POST", { requestId: "auth-product-archive", expectedVersion: 1 }, `${url}/${productId}/archive`)).status, 200);
    for (const path of [`${url}/${productId}`, detailUrl, workflowDetail, `${historyUrl}/${editId}`]) assert.equal((await request("read_only", "GET", undefined, path)).status, 200, "archival retains authorized direct reads");
    const inheritedRestore = await request("reviewer", "POST", { requestId: "auth-area-parent-denied", expectedVersion: 2 }, `${detailUrl}/restore`);
    assert.equal(inheritedRestore.status, 409); assert.equal((await inheritedRestore.json() as { code: string }).code, "parent_archived");
    assert.equal((await request("reviewer", "POST", { requestId: "auth-product-restore", expectedVersion: 2 }, `${url}/${productId}/restore`)).status, 200);
    assert.equal((await request("reviewer", "POST", { requestId: "auth-area-restore", expectedVersion: 2 }, `${detailUrl}/restore`)).status, 200);

  } finally { listener.close(); await once(listener, "close"); database.close(); }
  await withCatalogServer(async base => {
    await checkRetrievalAdapter(async (path, init) => { const response = await fetch(`${base}/api${path}`, init); const body = await response.json(); if (!response.ok) throw Object.assign(new Error(JSON.stringify(body)), { status: response.status }); return body; });
    await checkWorkflowAdapter(async (path, init) => { const response = await fetch(`${base}/api${path}`, init); const body = await response.json(); if (!response.ok) throw Object.assign(new Error(JSON.stringify(body)), { status: response.status }); return body; });
    await checkAncestorAdapter(async (path, init) => { const response = await fetch(`${base}/api${path}`, init); const body = await response.json(); if (!response.ok) throw Object.assign(new Error(JSON.stringify(body)), { status: response.status }); return body; });
    await checkAreaAdapter(async (path, init) => { const response = await fetch(`${base}/api${path}`, init); const body = await response.json(); if (!response.ok) throw Object.assign(new Error(JSON.stringify(body)), { status: response.status }); return body; });
    const request = (method: string, body: unknown, id = "") => fetch(`${base}/api/products${id ? `/${id}` : ""}`, jsonRequest(method, body));
    assert.equal((await fetch(`${base}/api/settings`)).status, 200);
    const first = await request("POST", { requestId: "create", name: "API Product", description: "Shared with MCP" });
    assert.equal(first.status, 201);
    const { result } = await first.json() as { result: { id: string } };
    assert.equal((await request("POST", { requestId: "create", name: "API Product", description: "Shared with MCP" })).status, 200);
    assert.equal((await request("POST", { requestId: "dup", name: "api   product" })).status, 409);
    assert.equal((await request("POST", { requestId: "bad", name: "", actor: "spoof" })).status, 400);
    assert.equal((await request("PATCH", { requestId: "edit", expectedVersion: 1, description: null }, result.id)).status, 200);
    const stale = await request("PATCH", { requestId: "stale", expectedVersion: 1, name: "Stale" }, result.id);
    assert.equal(stale.status, 409);
    assert.equal((await stale.json() as { conflict: { currentVersion: number } }).conflict.currentVersion, 2);
    assert.equal((await fetch(`${base}/api/products/${result.id}`)).status, 200);
    assert.equal((await fetch(`${base}/api/products?limit=101`)).status, 400);
    assert.equal((await fetch(`${base}/api/findings`)).status, 200);
  });
  await withCatalogServer(async base => {
    assert.equal((await fetch(`${base}/api/products`)).status, 401);
    const response = await fetch(`${base}/api/products`, { ...jsonRequest("POST", { requestId: "auth", name: "Bootstrap product" }), headers: { "Content-Type": "application/json", Authorization: "Bearer catalog-test-bootstrap-token-32-characters" } });
    assert.equal(response.status, 201, await response.text());
    await checkWorkflowAdapter(async (path, init) => {
      const response = await fetch(`${base}/api${path}`, { ...init, headers: { ...init?.headers, Authorization: "Bearer catalog-test-bootstrap-token-32-characters" } });
      const body = await response.json(); if (!response.ok) throw Object.assign(new Error(JSON.stringify(body)), { status: response.status }); return body;
    });

  }, true);
  console.log("Catalog HTTP persistence, validation, status codes, auth and existing findings passed");
}
