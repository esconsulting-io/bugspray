import { checkSearchAdapter } from "./catalog-search-self-check.js";
import { checkLifecycle, checkLifecycleAdapter, checkLifecycleTools } from "./catalog-lifecycle-self-check.js";
import { checkHistory, checkHistoryAdapter, checkHistoryTools } from "./catalog-history-self-check.js";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createCatalog, CatalogError } from "./catalog.js";
import { createSqliteCatalogStore, initializeCatalog } from "./catalog-sqlite.js";
import type { CatalogStore } from "./catalog-store.js";
import type { CatalogMutation, WorkflowDetail, WorkflowList } from "../../shared/catalog.js";

export const minimalWorkflow = { name: "Open account", behavior: "  Open account\n literally <text>  ", expectedResult: "Account is visible\n  with settings " };
export const optionalWorkflow = { name: "Save profile", behavior: "Save profile changes", expectedResult: "Changes persist", prerequisites: "  Signed in\nProfile exists  ", steps: ["  Open profile  ", "Enter literal <value>\nthen save", "Reload"] };
export async function checkWorkflowAdapter(api: (path: string, init?: RequestInit) => Promise<unknown>) {
  await checkSearchAdapter(api);
  const save = (path: string, body: unknown) => api(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }) as Promise<CatalogMutation>;
  const p = (await save("/products", { requestId: "workflow-adapter-product", name: "Workflow adapter product" })).result.id;
  const a = (await save(`/products/${p}/areas`, { requestId: "workflow-adapter-area", name: "Account" })).result.id;
  const input = { ...minimalWorkflow, requestId: "workflow-adapter-minimal" };
  const created = await save(`/product-areas/${a}/workflows`, input);
  assert.ok(created.result.definitionId); assert.equal(created.replayed, false);
  assert.equal((await save(`/product-areas/${a}/workflows`, input)).replayed, true);
  const read = await api(`/product-workflows/${created.result.id}?productId=${p}`) as WorkflowDetail;
  assert.equal(read.definition.behavior, input.behavior); assert.equal(read.definition.expectedResult, input.expectedResult);
  assert.deepEqual(read.definition.steps, []); assert.deepEqual(read.definition.videos, []); assert.equal(read.definition.prerequisites, null);
  assert.equal(read.definition.id, created.result.definitionId); assert.equal(read.productId, p); assert.equal(read.areaId, a);
  assert.equal(read.definition.sequence, 1); assert.equal(new URL(read.url).pathname, `/products/${p}/workflows/${read.id}`);
  const second = await save(`/product-areas/${a}/workflows`, { ...optionalWorkflow, requestId: "workflow-adapter-optional" });
  const detail = await api(`/product-workflows/${second.result.id}`) as WorkflowDetail;
  assert.deepEqual(detail.definition.steps, optionalWorkflow.steps); assert.equal(detail.definition.prerequisites, optionalWorkflow.prerequisites);
  const page = await api(`/product-workflows?productId=${p}&areaId=${a}&limit=1`) as WorkflowList;
  assert.equal(page.items.length, 1); assert.ok(page.nextCursor);
  const next = await api(`/product-workflows?productId=${p}&areaId=${a}&limit=1&cursor=${encodeURIComponent(page.nextCursor!)}`) as WorkflowList;
  assert.notEqual(page.items[0].id, next.items[0].id); assert.equal(next.nextCursor, null);
  await assert.rejects(api(`/product-workflows?productId=${p}&cursor=${encodeURIComponent(page.nextCursor!)}`));
  await assert.rejects(api(`/product-workflows/${read.id}?productId=wrong`));
  await assert.rejects(api(`/product-workflows?productId=wrong&areaId=${a}`));
  await assert.rejects(save(`/product-areas/${a}/workflows`, { ...input, requestId: "workflow-adapter-duplicate" }));
  await assert.rejects(save(`/product-areas/${a}/workflows`, { requestId: "workflow-adapter-invalid", name: "Incomplete" }));
  await assert.rejects(save(`/product-areas/missing/workflows`, { ...input, requestId: "workflow-adapter-missing" }));
  assert.equal((await api(`/products/${p}`) as { workflowCount: number }).workflowCount, 2);
  assert.equal((await api(`/product-areas/${a}`) as { workflowCount: number }).workflowCount, 2);
  await checkHistoryAdapter(api, read.id, read.definitionId);
  await checkLifecycleAdapter(api);
  return { productId: p, areaId: a, workflowId: read.id };
}

export async function checkWorkflows(store: CatalogStore) {
  await checkHistory(store);
  await checkLifecycle(store);
  const context = { principal: "user:workflows", canWrite: true, baseUrl: "https://qa.example" };
  const owner = createCatalog(store, context);
  const p = (await owner.create({ requestId: "wf-parent", name: "Workflows" })).result.id;
  const a = (await owner.createArea(p, { requestId: "wf-area", name: "Account" })).result.id;
  const b = (await owner.createArea(p, { requestId: "wf-area-b", name: "Other" })).result.id;
  const input = { ...minimalWorkflow, requestId: "wf-minimal" };
  const concurrent = await Promise.all([owner.createWorkflow(a, input), owner.createWorkflow(a, input)]);
  assert.equal(concurrent[0].result.id, concurrent[1].result.id); assert.equal(concurrent.filter(c => !c.replayed).length, 1);
  const id = concurrent[0].result.id, d = await owner.getWorkflow(id);
  assert.equal(d.definition.behavior, input.behavior); assert.equal(d.definition.expectedResult, input.expectedResult);
  assert.equal(d.definitionId, concurrent[0].result.definitionId); assert.deepEqual(d.definition.steps, []); assert.deepEqual(d.definition.videos, []);
  assert.equal((await owner.createWorkflow(a, { ...input, prerequisites: null, steps: [] })).replayed, true);
  const rejects = (promise: Promise<unknown>, code: string, status = 409) => assert.rejects(promise, (e: unknown) => e instanceof CatalogError && e.code === code && e.status === status);
  await rejects(owner.createWorkflow(b, input), "request_conflict");
  await rejects(owner.createWorkflow(a, { ...input, expectedResult: "Changed" }), "request_conflict");
  await rejects(owner.createWorkflow(a, { ...input, requestId: "wf-duplicate", name: "ＯＰＥＮ  ACCOUNT" }), "name_conflict");
  await owner.createWorkflow(b, { ...input, requestId: "wf-other-area" });
  const other = createCatalog(store, { ...context, principal: "user:other-workflows" });
  assert.equal((await other.createWorkflow(b, { ...input, requestId: "wf-minimal", name: "Other principal" })).replayed, false);
  const competing = await Promise.allSettled(["a", "b"].map(requestId => owner.createWorkflow(a, { ...input, requestId: `wf-compete-${requestId}`, name: "Concurrent name" })));
  assert.equal(competing.filter(r => r.status === "fulfilled").length, 1);
  for (const [key, value] of Object.entries({ name: " ", behavior: "\n ", expectedResult: " ", prerequisites: "x".repeat(8001), steps: [" "] })) {
    await rejects(owner.createWorkflow(a, { ...input, requestId: `wf-invalid-${key}`, [key]: value }), "validation", 400);
  }
  for (const extra of [{ requestId: "" }, { requestId: "x".repeat(129) }, { name: "x".repeat(201) }, { behavior: "x".repeat(16001) }, { expectedResult: "x".repeat(16001) }, { steps: Array(101).fill("x") }, { steps: ["x".repeat(2001)] }, { steps: Array(100).fill("界".repeat(2000)) }, { productId: "spoof" }]) {
    await rejects(owner.createWorkflow(a, { ...input, requestId: "wf-bounds", ...extra }), "validation", 400);
  }
  await rejects(owner.createWorkflow("missing", { ...input, requestId: "wf-missing" }), "not_found", 404);
  await rejects(owner.listWorkflows({ productId: "wrong", areaId: a }), "not_found", 404);
  await rejects(owner.getWorkflow(id, "wrong"), "not_found", 404);
  const reader = createCatalog(store, { ...context, canWrite: false });
  await rejects(reader.createWorkflow(a, input), "forbidden", 403); // includes replay authorization
  const second = await owner.createWorkflow(a, { ...optionalWorkflow, requestId: "wf-optional" });
  assert.deepEqual((await owner.getWorkflow(second.result.id)).definition.steps, optionalWorkflow.steps);
  assert.equal((await owner.getWorkflow(second.result.id)).definition.prerequisites, optionalWorkflow.prerequisites);
  const large = { name: "x".repeat(200), behavior: "b".repeat(16000), expectedResult: "e".repeat(16000), prerequisites: "p".repeat(8000), steps: Array(100).fill("s".repeat(2000)), requestId: "wf-maximum-text" };
  const largeId = (await owner.createWorkflow(b, large)).result.id;
  assert.deepEqual((await owner.getWorkflow(largeId)).definition.steps, large.steps);
  await store.batch([{ sql: "UPDATE product_workflows SET archived_at = 'own-archived' WHERE id = ?", values: [second.result.id] }]);
  assert.equal((await owner.getWorkflow(second.result.id)).effectiveArchived, true);
  assert.ok(!(await owner.listWorkflows({ productId: p, areaId: a })).items.some(w => w.id === second.result.id));
  const page = await owner.listWorkflows({ productId: p, areaId: a, limit: 1 }); assert.ok(page.nextCursor);
  await rejects(owner.listWorkflows({ productId: p, areaId: b, cursor: page.nextCursor }), "invalid_cursor", 400);
  await rejects(owner.listWorkflows({ productId: p, limit: 101 }), "validation", 400);
  // Force a definition constraint failure after receipt admission and identity insertion.
  const counts = async () => Promise.all(["product_workflows", "workflow_definitions", "catalog_mutations"].map(async table => Number((await store.all(`SELECT COUNT(*) AS n FROM ${table}`, []))[0].n)));
  const before = await counts();
  const broken = createCatalog({ ...store, batch: commands => store.batch(commands.map(c => c.sql.includes("INSERT INTO workflow_definitions") ? { ...c, sql: c.sql.replace("SELECT ?,?,1,", "SELECT ?,?,0,") } : c)) }, context);
  await assert.rejects(broken.createWorkflow(a, { ...input, requestId: "wf-rollback", name: "Rollback" }));
  assert.deepEqual(await counts(), before, "definition failure rolls back identity and receipt");
  for (const table of ["product_areas", "products"]) {
    const parent = table === "products" ? p : a;
    const racing = createCatalog({ ...store, async batch(commands) {
      await store.batch([{ sql: `UPDATE ${table} SET archived_at = 'archived' WHERE id = ?`, values: [parent] }]);
      return store.batch(commands);
    } }, context);
    await rejects(racing.createWorkflow(a, { ...input, requestId: `wf-race-${table}`, name: "Must not save" }), "parent_archived");
    assert.equal((await owner.listWorkflows({ productId: p, areaId: a })).items.length, 0);
    assert.equal((await owner.getWorkflow(id)).effectiveArchived, true);
    assert.equal((await owner.getArea(a)).capabilities.canCreateWorkflow, false);
    await store.batch([{ sql: `UPDATE ${table} SET archived_at = NULL WHERE id = ?`, values: [parent] }]);
  }
  assert.equal((await store.all("SELECT * FROM catalog_mutations WHERE request_id IN ('wf-rollback','wf-missing','wf-duplicate','wf-race-products','wf-race-product_areas')", [])).length, 0);
  // Current reads select the highest saved sequence without mutating earlier content.
  await store.batch([{ sql: "INSERT INTO workflow_definitions (id,workflow_id,sequence,name,behavior,expected_result,steps_json,search_text,author,created_at) VALUES ('wf-later',?,2,'Later','Later behavior','Later expectation','[]','later','fixture','now')", values: [id] }]);
  assert.equal((await owner.getWorkflow(id)).definition.id, "wf-later");
  assert.equal((await store.all("SELECT behavior FROM workflow_definitions WHERE id = ?", [d.definition.id]))[0].behavior, input.behavior);
}
if (import.meta.url === `file://${process.argv[1]}`) {
  const db = new DatabaseSync(":memory:"); db.exec("PRAGMA foreign_keys = ON; CREATE TABLE artifacts(id TEXT PRIMARY KEY,finding_id TEXT,repro_run_id TEXT,kind TEXT,filename TEXT,mime_type TEXT,size_bytes INTEGER,storage_path TEXT,created_at TEXT)"); initializeCatalog(db);
  try { await checkWorkflows(createSqliteCatalogStore(db)); } finally { db.close(); }
  console.log("Workflow SQLite text, bounds, hierarchy guards, atomic rollback, concurrency, retries and current definitions passed");
}

export async function checkWorkflowTools(client: import("@modelcontextprotocol/sdk/client/index.js").Client, areaId: string, productId: string) {
  const input = { ...optionalWorkflow, requestId: `workflow-tool-${areaId}`, areaId };
  const created = await client.callTool({ name: "create_product_workflow", arguments: input });
  assert.ok(!created.isError, JSON.stringify(created));
  const saved = created.structuredContent as CatalogMutation;
  const replay = await client.callTool({ name: "create_product_workflow", arguments: input });
  assert.equal((replay.structuredContent as CatalogMutation).replayed, true);
  const read = await client.callTool({ name: "get_product_workflow", arguments: { workflowId: saved.result.id, productId } });
  assert.ok(!read.isError, JSON.stringify(read));
  const d = read.structuredContent as WorkflowDetail;
  assert.equal(d.definition.id, saved.result.definitionId); assert.deepEqual(d.definition.steps, input.steps); assert.equal(d.definition.prerequisites, input.prerequisites);
  const list = await client.callTool({ name: "list_product_workflows", arguments: { productId, areaId, limit: 1 } });
  assert.ok(!list.isError, JSON.stringify(list)); assert.equal((list.structuredContent as WorkflowList).items[0].id, saved.result.id);
  const invalid = await client.callTool({ name: "create_product_workflow", arguments: { ...input, behavior: " " } }); assert.equal(invalid.isError, true);
  const conflict = await client.callTool({ name: "create_product_workflow", arguments: { ...input, requestId: `${input.requestId}-duplicate` } });
  assert.equal((conflict.structuredContent as { code: string }).code, "name_conflict");
  const wrong = await client.callTool({ name: "get_product_workflow", arguments: { workflowId: saved.result.id, productId: "wrong" } });
  assert.equal((wrong.structuredContent as { code: string }).code, "not_found");
  await checkHistoryTools(client, d.id, d.definitionId);
  await checkLifecycleTools(client, productId, areaId);
  return d;
}
