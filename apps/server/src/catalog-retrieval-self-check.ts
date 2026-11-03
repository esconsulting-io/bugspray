import { videoFixture } from "./catalog-video-self-check.js";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createCatalog } from "./catalog.js";
import { createSqliteCatalogStore, initializeCatalog } from "./catalog-sqlite.js";
import { dispatchCatalog } from "./catalog-routes.js";
import { tenantRoleAllowsRequest } from "./tenant-authorization.js";
import { requiredServiceTokenScope } from "./service-tokens.js";
import type { CatalogStore } from "./catalog-store.js";
import type { CatalogMutation, WorkflowDetail } from "../../shared/catalog.js";
import type { CurrentWorkflowBatch, ExactDefinitionBatch } from "../../shared/catalog-retrieval.js";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";

export async function checkRetrievalAdapter(api: (path: string, init?: RequestInit) => Promise<unknown>, prefix = "batch") {
  const post = (path: string, body: unknown) => api(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const create = async (path: string, body: object) => (await post(path, body) as CatalogMutation).result;
  const p = await create("/products", { requestId: `${prefix}-p`, name: `${prefix} product` });
  const a = await create(`/products/${p.id}/areas`, { requestId: `${prefix}-a`, name: "Original" });
  const b = await create(`/products/${p.id}/areas`, { requestId: `${prefix}-b`, name: "Destination" });
  const w = await create(`/product-areas/${a.id}/workflows`, { requestId: `${prefix}-w`, name: "Original", behavior: "Original behavior", expectedResult: "Earlier expectation" });
  const other = await create("/products", { requestId: `${prefix}-other`, name: `${prefix} other` });
  const missing = crypto.randomUUID();
  const current = (workflowIds = [w.id]) => post("/product-workflows/resolve-current", { productId: p.id, workflowIds }) as Promise<CurrentWorkflowBatch>;
  const exact = (definitionId = w.definitionId!) => post("/product-workflows/resolve-definitions", { productId: p.id, references: [{ workflowId: w.id, definitionId }] }) as Promise<ExactDefinitionBatch>;
  const first = await current([w.id, missing, "bad id", w.id]);
  assert.deepEqual(first.items.map(i => i.status), ["resolved", "unavailable", "invalid", "resolved"]);
  assert.ok("workflow" in first.items[0] && !("definition" in first.items[0].workflow));
  const absent = await post("/product-workflows/resolve-current", { productId: other.id, workflowIds: [w.id] }) as CurrentWorkflowBatch;
  assert.deepEqual(absent.items, [{ workflowId: w.id, status: "unavailable" }]);
  const hidden = await post("/product-workflows/resolve-definitions", { productId: other.id, references: [{ workflowId: w.id, definitionId: w.definitionId }] }) as ExactDefinitionBatch;
  assert.deepEqual(hidden.items, [{ workflowId: w.id, definitionId: w.definitionId, status: "unavailable" }]);
  for (const size of [0, 51]) await assert.rejects(current(Array(size).fill(w.id)), { status: 400 });
  for (const size of [0, 6]) await assert.rejects(post("/product-workflows/resolve-definitions", { productId: p.id, references: Array(size).fill({ workflowId: w.id, definitionId: w.definitionId }) }), { status: 400 });
  assert.equal((await current(Array(50).fill(w.id))).items.length, 50);
  for (const body of [{ productId: p.id, workflowIds: [null] }, { productId: p.id, workflowIds: ["x".repeat(201)] }, { productId: p.id, workflowIds: [w.id], extra: true }]) await assert.rejects(post("/product-workflows/resolve-current", body), { status: 400 });
  await assert.rejects(post("/product-workflows/resolve-current?extra=true", { productId: p.id, workflowIds: [w.id] }), { status: 400 });
  assert.equal((await exact(missing)).items[0].status, "unavailable");
  assert.equal((await exact("bad")).items[0].status, "invalid");
  await api(`/product-workflows/${w.id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ requestId: `${prefix}-edit`, expectedVersion: 1, name: "Renamed", expectedResult: "New expectation" }) });
  await post(`/product-workflows/${w.id}/move`, { requestId: `${prefix}-move`, expectedVersion: 2, areaId: b.id });
  const moved = (await current()).items[0]; assert.ok("workflow" in moved); assert.equal(moved.workflow.areaId, b.id); assert.equal(moved.workflow.id, w.id); assert.notEqual(moved.workflow.definitionId, w.definitionId);
  await post(`/product-workflows/${w.id}/archive`, { requestId: `${prefix}-archive`, expectedVersion: 3 });
  const saved = (await exact()).items[0]; assert.equal(saved.status, "archived"); assert.ok("definition" in saved); assert.equal(saved.definition.expectedResult, "Earlier expectation"); assert.equal(saved.definition.id, w.definitionId); assert.equal(saved.workflow.name, "Renamed");
  await post(`/product-workflows/${w.id}/restore`, { requestId: `${prefix}-restore`, expectedVersion: 4 });
  assert.equal((await current()).items[0].status, "resolved");
  await post(`/product-areas/${b.id}/archive`, { requestId: `${prefix}-area-archive`, expectedVersion: 1 });
  assert.equal((await exact()).items[0].status, "archived");
  await post(`/product-areas/${b.id}/restore`, { requestId: `${prefix}-area-restore`, expectedVersion: 2 });
  assert.equal((await exact()).items[0].status, "resolved");
  const replacement = await create(`/product-areas/${b.id}/workflows`, { requestId: `${prefix}-replacement`, name: "Explicit replacement", behavior: "Other", expectedResult: "Other" });
  assert.notEqual(replacement.id, w.id); assert.equal((await exact(replacement.definitionId)).items[0].status, "unavailable");
  const detail = await api(`/product-workflows/${w.id}`) as WorkflowDetail; assert.equal(detail.url, w.url);
  return { productId: p.id, workflowId: w.id, definitionId: w.definitionId! };
}
export async function checkRetrieval(store: CatalogStore) {
  const catalog = createCatalog(store, { principal: "retrieval-check", canWrite: true, baseUrl: "https://catalog.example" });
  await checkRetrievalAdapter((path, init) => { const url = new URL(`/api${path}`, "https://catalog.example"); return dispatchCatalog(catalog, init?.method ?? "GET", url.pathname, Object.fromEntries(url.searchParams), init?.body ? JSON.parse(String(init.body)) : undefined); });
}
export async function checkRetrievalTools(client: Client) {
  const call = async (name: string, args: object) => { const r = await client.callTool({ name, arguments: args as Record<string, unknown> }); assert.ok(!r.isError, JSON.stringify(r)); return r.structuredContent as any; };
  const p = await call("create_product", { requestId: "batch-tool-p", name: "Batch tool product" });
  const a = await call("create_product_area", { requestId: "batch-tool-a", productId: p.result.id, name: "Batch area" });
  const w = await call("create_product_workflow", { requestId: "batch-tool-w", areaId: a.result.id, name: "Batch workflow", behavior: "Before", expectedResult: "Before" });
  const args = { productId: p.result.id, workflowIds: [w.result.id, "invalid", crypto.randomUUID()] };
  assert.deepEqual((await call("resolve_current_workflows", args)).items.map((i: any) => i.status), ["resolved", "invalid", "unavailable"]);
  const attached = await call("attach_workflow_video", { workflowId: w.result.id, requestId: "batch-tool-video", expectedVersion: 1, title: "Earlier clip", video: await videoFixture() });
  const edited = await call("update_product_workflow", { workflowId: w.result.id, requestId: "batch-tool-edit", expectedVersion: 2, expectedResult: "After" });
  await call("attach_workflow_video", { workflowId: w.result.id, requestId: "batch-tool-later-video", expectedVersion: 3, title: "Later clip", video: await videoFixture("webm") });
  await call("archive_product_workflow", { workflowId: w.result.id, requestId: "batch-tool-archive", expectedVersion: 4 });
  const versions = await call("resolve_workflow_definitions", { productId: p.result.id, references: [w.result.definitionId, attached.result.definitionId, edited.result.definitionId].map(definitionId => ({ workflowId: w.result.id, definitionId })) });
  assert.deepEqual(versions.items.map((item: any) => item.status), ["archived", "archived", "archived"]);
  assert.deepEqual(versions.items.map((item: any) => item.definition.videos.length), [0, 1, 1]);
  assert.deepEqual(versions.items[1].definition.videos, versions.items[2].definition.videos);
  assert.equal((await call("get_product_workflow", { workflowId: w.result.id })).definition.videos.length, 2);
  const exact = await call("resolve_workflow_definitions", { productId: p.result.id, references: [{ workflowId: w.result.id, definitionId: w.result.definitionId }] });
  assert.equal(exact.items[0].status, "archived"); assert.equal(exact.items[0].definition.expectedResult, "Before");
  assert.equal((await client.callTool({ name: "resolve_current_workflows", arguments: { ...args, workflowIds: Array(51).fill(w.result.id) } })).isError, true);
}
if (import.meta.url === `file://${process.argv[1]}`) {
  for (const path of ["/api/product-workflows/resolve-current", "/api/product-workflows/resolve-definitions"]) {
    assert.equal(tenantRoleAllowsRequest("read_only", "POST", path), true); assert.equal(requiredServiceTokenScope("POST", path), "read");
  }
  const db = new DatabaseSync(":memory:"); db.exec("PRAGMA foreign_keys=ON; CREATE TABLE artifacts(id TEXT PRIMARY KEY,filename TEXT,mime_type TEXT,size_bytes INTEGER)"); initializeCatalog(db);
  try { await checkRetrieval(createSqliteCatalogStore(db)); } finally { db.close(); }
  console.log("Bounded catalog batch retrieval, product isolation, exact history and lifecycle passed");
}
