import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createCatalog, CatalogError } from "./catalog.js";
import { createSqliteCatalogStore, initializeCatalog } from "./catalog-sqlite.js";
import type { CatalogStore } from "./catalog-store.js";
import type { CatalogMutation, Product, ProductArea, WorkflowDetail, WorkflowList, WorkflowDefinitionList } from "../../shared/catalog.js";

export async function checkAncestors(store: CatalogStore) {
  const ctx = { principal: "ancestor-check", canWrite: true, baseUrl: "https://qa.example" }, c = createCatalog(store, ctx);
  const p = (await c.create({ requestId: "an-p", name: "Ancestor product" })).result.id;
  const a = (await c.createArea(p, { requestId: "an-a", name: "Ancestor area" })).result.id;
  const b = (await c.createArea(p, { requestId: "an-b", name: "Retired area" })).result.id;
  const hiddenInRetiredArea = (await c.createWorkflow(b, { requestId: "an-hidden-in-retired-area", name: "Reserved workflow", behavior: "Open", expectedResult: "Visible" })).result.id;
  const w = (await c.createWorkflow(a, { requestId: "an-w", name: "Active child", behavior: "Open", expectedResult: "Visible" })).result.id;
  const retired = (await c.createWorkflow(a, { requestId: "an-r", name: "Retired child", behavior: "Old", expectedResult: "Retained" })).result.id;
  await c.updateWorkflow(w, { requestId: "an-edit", expectedVersion: 1, expectedResult: "New expectation" });
  await c.archiveWorkflow(retired, { requestId: "an-retire", expectedVersion: 1 });
  await c.archiveArea(b, { requestId: "an-retire-area", expectedVersion: 1 });
  const children = () => store.all("SELECT * FROM product_workflows WHERE product_id = ? ORDER BY id", [p]);
  const definitions = () => store.all("SELECT d.* FROM workflow_definitions d JOIN product_workflows w ON w.id = d.workflow_id WHERE w.product_id = ? ORDER BY d.id", [p]);
  const mediaDefinition = (await c.getWorkflow(w)).definitionId;
  const fullArtifactSchema = (await store.all("PRAGMA table_info(artifacts)", [])).length > 1;
  await store.batch([{ sql: fullArtifactSchema ? "INSERT INTO artifacts(id,kind,filename,mime_type,size_bytes,storage_path,created_at) VALUES ('an-media','video','synthetic.mp4','video/mp4',1,'synthetic-only','fixture')" : "INSERT INTO artifacts(id) VALUES ('an-media')", values: [] }, {
    sql: "INSERT INTO workflow_definition_videos(definition_id,artifact_id,illustrated_definition_id,title,author,created_at,display_order) VALUES (?,'an-media',?,'Retained reference','fixture','fixture',0)", values: [mediaDefinition, mediaDefinition]
  }]);
  const videos = () => store.all("SELECT * FROM workflow_definition_videos WHERE artifact_id = 'an-media'", []);
  const savedVideos = await videos();
  const saved = await children(), history = await definitions();
  const rejects = (op: Promise<unknown>, code: string, status = 409) => assert.rejects(op, (e: unknown) => e instanceof CatalogError && e.code === code && e.status === status);
  for (const target of ["area", "product"] as const) {
    const id = target === "area" ? a : p;
    const read = () => target === "area" ? c.getArea(id) : c.get(id);
    const archive = (input: unknown) => target === "area" ? c.archiveArea(id, input) : c.archive(id, input);
    const restore = (input: unknown) => target === "area" ? c.restoreArea(id, input) : c.restore(id, input);
    const before = await read();
    const input = { requestId: `an-${target}-archive`, expectedVersion: before.version };
    await archive(input); assert.equal((await archive(input)).replayed, true);
    await rejects(archive({ ...input, expectedVersion: 99 }), "request_conflict");
    assert.deepEqual(await children(), saved); assert.deepEqual(await definitions(), history); assert.deepEqual(await videos(), savedVideos);
    assert.equal((await c.get(p)).workflowCount, 0); assert.equal((await c.getArea(a)).workflowCount, 0);
    const hidden = await c.getWorkflow(w); assert.equal(hidden.ownArchivedAt, null); assert.equal(hidden.effectiveArchived, true); assert.ok(hidden.archivedAncestors.some(x => x.id === id));
    assert.equal((await c.listWorkflows({ productId: p })).items.length, 0);
    assert.equal((await c.listWorkflows({ productId: p, includeArchived: "true" })).items.length, 3);
    assert.equal((await c.getWorkflowDefinition(w, String(history.find(d => d.workflow_id === w && d.sequence === 1)!.id))).expectedResult, "Visible");
    await rejects(c.createWorkflow(a, { requestId: `an-${target}-create`, name: "Denied", behavior: "B", expectedResult: "E" }), "parent_archived");
    await rejects(c.updateWorkflow(w, { requestId: `an-${target}-edit`, expectedVersion: 2, expectedResult: "Denied" }), "parent_archived");
    await rejects(c.restoreWorkflow(retired, { requestId: `an-${target}-restore-child`, expectedVersion: 2 }), "parent_archived");
    if (target === "product") {
      await rejects(c.createArea(p, { requestId: "an-denied-area", name: "Denied" }), "parent_archived");
      await rejects(c.updateArea(a, { requestId: "an-denied-area-edit", expectedVersion: 3, name: "Denied" }), "parent_archived");
      await rejects(c.restoreArea(b, { requestId: "an-denied-area-restore", expectedVersion: 2 }), "parent_archived");
      assert.equal((await c.listAreas(p)).items.length, 0); assert.equal((await c.listAreas(p, { includeArchived: "true" })).items.length, 3);
    }
    await rejects(restore({ requestId: `an-${target}-stale`, expectedVersion: before.version }), "version_conflict");
    const collision = target === "area" ? await c.createArea(p, { requestId: "an-area-collision", name: before.name }) : await c.create({ requestId: "an-product-collision", name: before.name });
    const snapshot = await read();
    await rejects(restore({ requestId: `an-${target}-conflict`, expectedVersion: snapshot.version }), "name_conflict");
    assert.deepEqual(await read(), snapshot); assert.deepEqual(await children(), saved); assert.deepEqual(await definitions(), history); assert.deepEqual(await videos(), savedVideos);
    assert.equal((await store.all("SELECT * FROM catalog_mutations WHERE request_id = ?", [`an-${target}-conflict`])).length, 0);
    const replacement = { requestId: `an-${target}-restore`, expectedVersion: snapshot.version, name: `${before.name} restored` };
    await restore(replacement); assert.equal((await restore(replacement)).replayed, true);
    await rejects(restore({ ...replacement, name: "Different" }), "request_conflict");
    assert.equal((await read()).name, replacement.name); assert.equal((await c.getWorkflow(w)).effectiveArchived, false);
    assert.equal((await c.getWorkflow(hiddenInRetiredArea)).ownArchivedAt, null); assert.equal((await c.getWorkflow(hiddenInRetiredArea)).effectiveArchived, true);
    assert.ok((await c.getWorkflow(retired)).ownArchivedAt); assert.equal((await c.getArea(b)).effectiveArchived, true);
    assert.deepEqual(await children(), saved); assert.deepEqual(await definitions(), history); assert.deepEqual(await videos(), savedVideos);
    assert.equal((await c.get(p)).workflowCount, 1); assert.equal((await c.getArea(a)).workflowCount, 1);
    // Collision record is independent and remains untouched.
    assert.equal((target === "area" ? await c.getArea(collision.result.id) : await c.get(collision.result.id)).version, 1);
  }
  // A failure after an admitted identity update rolls back that update and receipt too.
  const snapshotTables = ["products", "product_areas", "product_workflows", "workflow_definitions", "workflow_definition_videos", "catalog_mutations"];
  const snapshot = () => Promise.all(snapshotTables.map(t => store.all(`SELECT * FROM ${t} ORDER BY rowid`, [])));
  const beforeFailure = await snapshot();
  const broken = createCatalog({ ...store, batch: commands => store.batch([...commands, { sql: "INSERT INTO product_areas(id,product_id,name,name_key,version,author,created_at,updated_at) VALUES ('an-broken','missing','Broken','broken',1,'fixture','now','now')", values: [] }]) }, ctx);
  await assert.rejects(broken.archive(p, { requestId: "an-full-rollback", expectedVersion: 3 }));
  assert.deepEqual(await snapshot(), beforeFailure);
  await c.archive(p, { requestId: "an-hide-reserved", expectedVersion: 3 });
  // Own-active descendants still reserve their names in the unique partial indexes.
  await assert.rejects(store.batch([{ sql: "INSERT INTO product_areas(id,product_id,name,name_key,version,author,created_at,updated_at) SELECT 'an-name-duplicate',product_id,name,name_key,1,'fixture','now','now' FROM product_areas WHERE id = ?", values: [a] }]));
  await assert.rejects(store.batch([{ sql: "INSERT INTO product_workflows(id,product_id,area_id,name,name_key,version,author,created_at,updated_at) SELECT 'an-workflow-name-duplicate',product_id,area_id,name,name_key,1,'fixture','now','now' FROM product_workflows WHERE id = ?", values: [w] }]));
  await c.restore(p, { requestId: "an-unhide-reserved", expectedVersion: 4 });

  const reader = createCatalog(store, { ...ctx, canWrite: false });
  for (const action of ["archive", "restore", "archiveArea", "restoreArea"] as const) {
    await rejects(reader[action](action.endsWith("Area") ? a : p, { requestId: "an-denied", expectedVersion: 3 }), "forbidden", 403);
    await rejects(c[action]("missing", { requestId: "an-missing", expectedVersion: 1 }), "not_found", 404);
    await rejects(c[action](action.endsWith("Area") ? a : p, { requestId: "an-invalid", expectedVersion: 3, actor: "fake" }), "validation", 400);
  }
  const page = await c.listAreas(p, { limit: 1, includeArchived: "true" }); assert.ok(page.nextCursor);
  await rejects(c.listAreas(p, { cursor: page.nextCursor }), "invalid_cursor", 400);
  const workflowPage = await c.listWorkflows({ productId: p, limit: 1, includeArchived: "true" }); assert.ok(workflowPage.nextCursor);
  await rejects(c.listWorkflows({ productId: p, cursor: workflowPage.nextCursor }), "invalid_cursor", 400);
  const archivedArea = await c.getArea(b);
  assert.equal(archivedArea.ownArchivedAt !== null, true);
}

export async function checkAncestorAdapter(api: (path: string, init?: RequestInit) => Promise<unknown>) {
  const prefix = `ancestor-${crypto.randomUUID()}`;
  const post = (path: string, input: object) => api(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) }) as Promise<CatalogMutation>;
  const p = (await post("/products", { requestId: prefix, name: prefix })).result.id;
  const a = (await post(`/products/${p}/areas`, { requestId: `${prefix}-a`, name: "Section" })).result.id;
  const workflow = async (suffix: string) => (await post(`/product-areas/${a}/workflows`, { requestId: `${prefix}-${suffix}`, name: suffix, behavior: "Open", expectedResult: "Visible" })).result.id;
  const w = await workflow("active"), r = await workflow("retired");
  const original = await api(`/product-workflows/${w}`) as WorkflowDetail;
  await post(`/product-workflows/${r}/archive`, { requestId: `${prefix}-retire`, expectedVersion: 1 });
  for (const [route, id] of [["product-areas", a], ["products", p]]) {
    const path = `/${route}/${id}`, before = await api(path) as Product;
    const input = { requestId: `${prefix}-${route}-archive`, expectedVersion: before.version };
    await post(`${path}/archive`, input); assert.equal((await post(`${path}/archive`, input)).replayed, true);
    assert.equal((await api(`/product-workflows?productId=${p}`) as WorkflowList).items.length, 0);
    assert.equal((await api(`/product-workflows/${w}`) as WorkflowDetail).ownArchivedAt, null);
    assert.equal((await api(`/product-workflows/${w}`) as WorkflowDetail).effectiveArchived, true);
    assert.equal((await api(`/product-workflows/${w}/definitions/${original.definitionId}`) as { id: string }).id, original.definitionId);
    await post(`${path}/restore`, { requestId: `${prefix}-${route}-restore`, expectedVersion: before.version + 1 });
    assert.equal((await api(`/product-workflows?productId=${p}`) as WorkflowList).items.length, 1);
    assert.ok((await api(`/product-workflows/${r}`) as WorkflowDetail).ownArchivedAt);
    assert.equal((await api(`/product-workflows/${w}/definitions`) as WorkflowDefinitionList).items.length, 1);
  }
}

export async function checkAncestorTools(client: import("@modelcontextprotocol/sdk/client/index.js").Client) {
  const suffix = crypto.randomUUID();
  async function call(name: string, input: object) { const r = await client.callTool({ name, arguments: input as Record<string, unknown> }); assert.ok(!r.isError, JSON.stringify(r)); return r.structuredContent as CatalogMutation; }
  const p = (await call("create_product", { requestId: suffix, name: suffix })).result.id;
  const a = (await call("create_product_area", { productId: p, requestId: `${suffix}-a`, name: "Section" })).result.id;
  const w = (await call("create_product_workflow", { areaId: a, requestId: `${suffix}-w`, name: "Active", behavior: "Open", expectedResult: "Visible" })).result;
  const retired = (await call("create_product_workflow", { areaId: a, requestId: `${suffix}-r`, name: "Retired", behavior: "Old", expectedResult: "Retained" })).result;
  await call("archive_product_workflow", { workflowId: retired.id, requestId: `${suffix}-retire`, expectedVersion: 1 });
  for (const [entity, key, id] of [["product_area", "areaId", a], ["product", "productId", p]]) {
    const input = { [key]: id, requestId: `${suffix}-${entity}`, expectedVersion: 1 };
    await call(`archive_${entity}`, input); assert.equal((await call(`archive_${entity}`, input)).replayed, true);
    const read = await client.callTool({ name: `get_${entity}`, arguments: { [key]: id } }); assert.equal((read.structuredContent as Product).effectiveArchived, true);
    const hidden = await client.callTool({ name: "get_product_workflow", arguments: { workflowId: w.id } });
    assert.equal((hidden.structuredContent as WorkflowDetail).ownArchivedAt, null); assert.equal((hidden.structuredContent as WorkflowDetail).effectiveArchived, true);
    const list = await client.callTool({ name: "list_product_workflows", arguments: { productId: p } }); assert.equal((list.structuredContent as WorkflowList).items.length, 0);
    const history = await client.callTool({ name: "get_workflow_definition", arguments: { workflowId: w.id, definitionId: w.definitionId! } }); assert.equal((history.structuredContent as { expectedResult: string }).expectedResult, "Visible");
    await call(`restore_${entity}`, { [key]: id, requestId: `${suffix}-${entity}-restore`, expectedVersion: 2 });
    const active = await client.callTool({ name: "list_product_workflows", arguments: { productId: p } }); assert.equal((active.structuredContent as WorkflowList).items.length, 1);
    const retiredRead = await client.callTool({ name: "get_product_workflow", arguments: { workflowId: retired.id } }); assert.ok((retiredRead.structuredContent as WorkflowDetail).ownArchivedAt); assert.equal((retiredRead.structuredContent as WorkflowDetail).version, 2);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const db = new DatabaseSync(":memory:"); db.exec("PRAGMA foreign_keys = ON; CREATE TABLE artifacts(id TEXT PRIMARY KEY,finding_id TEXT,repro_run_id TEXT,kind TEXT,filename TEXT,mime_type TEXT,size_bytes INTEGER,storage_path TEXT,created_at TEXT)"); initializeCatalog(db);
  try { await checkAncestors(createSqliteCatalogStore(db)); } finally { db.close(); }
  console.log("Ancestor lifecycle own flags, effective discovery, counts, immutable history, naming rollback, replay and access passed");
}
