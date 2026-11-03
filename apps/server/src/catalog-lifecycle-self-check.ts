import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createCatalog, CatalogError } from "./catalog.js";
import { createSqliteCatalogStore, initializeCatalog } from "./catalog-sqlite.js";
import type { CatalogStore } from "./catalog-store.js";
import type { CatalogMutation, WorkflowDetail, WorkflowList, WorkflowDefinitionList } from "../../shared/catalog.js";

export async function checkLifecycle(store: CatalogStore) {
  const context = { principal: "user:lifecycle", canWrite: true, baseUrl: "https://qa.example" }, owner = createCatalog(store, context);
  const p = (await owner.create({ requestId: "lc-product", name: "Lifecycle product" })).result.id;
  const a = (await owner.createArea(p, { requestId: "lc-a", name: "Source" })).result.id;
  const b = (await owner.createArea(p, { requestId: "lc-b", name: "Destination" })).result.id;
  const q = (await owner.create({ requestId: "lc-other", name: "Other lifecycle product" })).result.id;
  const c = (await owner.createArea(q, { requestId: "lc-c", name: "Other product area" })).result.id;
  const w = (await owner.createWorkflow(a, { requestId: "lc-workflow", name: "Minimal lifecycle", behavior: "Open", expectedResult: "Visible" })).result.id;
  await owner.updateWorkflow(w, { requestId: "lc-edit", expectedVersion: 1, expectedResult: "Visible after reload" });
  const old = await owner.getWorkflow(w);
  const rows = () => store.all("SELECT * FROM workflow_definitions WHERE workflow_id = ? ORDER BY sequence", [w]);
  const originals = await rows();
  const rejects = (operation: Promise<unknown>, code: string, status = 409) => assert.rejects(operation, (e: unknown) => e instanceof CatalogError && e.code === code && e.status === status);
  const input = { requestId: "lc-move", expectedVersion: 2, areaId: b };
  const moved = await owner.moveWorkflow(w, input);
  assert.equal(moved.result.version, 3); assert.equal(moved.result.definitionId, old.definitionId);
  const current = await owner.getWorkflow(w); assert.equal(current.areaId, b); assert.equal(current.url, old.url); assert.equal(current.id, w);
  assert.deepEqual(await rows(), originals);
  assert.deepEqual((await owner.moveWorkflow(w, input)).result, moved.result);
  assert.equal((await owner.moveWorkflow(w, input)).replayed, true);
  await rejects(owner.moveWorkflow(w, { ...input, areaId: a }), "request_conflict");
  await rejects(owner.moveWorkflow(w, { requestId: "lc-cross", expectedVersion: 3, areaId: c }), "invalid_parent", 400);
  await rejects(owner.moveWorkflow(w, { requestId: "lc-missing", expectedVersion: 3, areaId: "missing" }), "not_found", 404);
  const noopInput = { requestId: "lc-noop", expectedVersion: 3, areaId: b };
  assert.equal((await owner.moveWorkflow(w, noopInput)).result.version, 3); assert.deepEqual(await owner.getWorkflow(w), current);
  assert.equal((await owner.moveWorkflow(w, noopInput)).replayed, true);
  await rejects(owner.moveWorkflow(w, { ...noopInput, requestId: "lc-stale", expectedVersion: 2 }), "version_conflict");
  await owner.createWorkflow(a, { requestId: "lc-collision", name: old.name, behavior: "Unrelated", expectedResult: "Unrelated" });
  await rejects(owner.moveWorkflow(w, { requestId: "lc-name", expectedVersion: 3, areaId: a }), "name_conflict");
  assert.deepEqual(await owner.getWorkflow(w), current);
  // Change source/destination ancestry immediately before admission to prove no preliminary read admits a write.
  for (const [table, target, areaId] of [["products", p, b], ["product_areas", b, a], ["product_areas", a, a]] as const) {
    const requestId = `lc-race-${target}`;
    const race = createCatalog({ ...store, async batch(commands) { await store.batch([{ sql: `UPDATE ${table} SET archived_at = 'fixture' WHERE id = ?`, values: [target] }]); return store.batch(commands); } }, context);
    await rejects(race.moveWorkflow(w, { requestId, expectedVersion: 3, areaId }), "parent_archived");
    assert.equal((await owner.getWorkflow(w)).areaId, b); assert.deepEqual(await rows(), originals);
    await store.batch([{ sql: `UPDATE ${table} SET archived_at = NULL WHERE id = ?`, values: [target] }]);
  }
  const writers = await Promise.allSettled(["a", "b"].map(s => owner.archiveWorkflow(w, { requestId: `lc-archive-${s}`, expectedVersion: 3 })));
  assert.equal(writers.filter(r => r.status === "fulfilled").length, 1);
  const archived = await owner.getWorkflow(w); assert.equal(archived.version, 4); assert.ok(archived.ownArchivedAt);
  assert.ok(!(await owner.listWorkflows({ productId: p })).items.some(item => item.id === w));
  assert.deepEqual(await rows(), originals); assert.equal((await owner.getWorkflowDefinition(w, String(originals[0].id))).expectedResult, "Visible");
  const archiveWinner = writers.findIndex(r => r.status === "fulfilled");
  assert.equal((await owner.archiveWorkflow(w, { requestId: `lc-archive-${archiveWinner === 0 ? "a" : "b"}`, expectedVersion: 3 })).replayed, true);
  await owner.createWorkflow(b, { requestId: "lc-restore-collision", name: old.name, behavior: "Other", expectedResult: "Other" });
  await rejects(owner.restoreWorkflow(w, { requestId: "lc-restore-name", expectedVersion: 4 }), "name_conflict");
  assert.deepEqual(await owner.getWorkflow(w), archived); assert.deepEqual(await rows(), originals);
  for (const [table, target] of [["products", p], ["product_areas", b]] as const) {
    const race = createCatalog({ ...store, async batch(commands) { await store.batch([{ sql: `UPDATE ${table} SET archived_at = 'fixture' WHERE id = ?`, values: [target] }]); return store.batch(commands); } }, context);
    await rejects(race.restoreWorkflow(w, { requestId: `lc-restore-race-${target}`, expectedVersion: 4, name: "Restored name" }), "parent_archived");
    assert.deepEqual(await rows(), originals);
    await store.batch([{ sql: `UPDATE ${table} SET archived_at = NULL WHERE id = ?`, values: [target] }]);
  }
  // Inject a failing definition insert: identity rename, lifecycle, and receipt must all roll back.
  const broken = createCatalog({ ...store, batch: commands => store.batch(commands.map(command => command.sql.includes("INSERT INTO workflow_definitions(") ? { ...command, values: command.values.map((v, i) => i === 2 ? 0 : v) } : command)) }, context);
  await assert.rejects(broken.restoreWorkflow(w, { requestId: "lc-broken", expectedVersion: 4, name: "Restored name" }));
  assert.deepEqual(await owner.getWorkflow(w), archived); assert.deepEqual(await rows(), originals);
  const restoreInput = { requestId: "lc-restore", expectedVersion: 4, name: " Restored name " };
  const restored = await owner.restoreWorkflow(w, restoreInput);
  assert.equal(restored.result.version, 5); assert.notEqual(restored.result.definitionId, old.definitionId);
  assert.equal((await owner.getWorkflow(w)).name, "Restored name"); assert.equal((await owner.getWorkflow(w)).definition.name, "Restored name");
  assert.deepEqual((await rows()).slice(0, 2), originals); assert.equal((await rows()).length, 3);
  assert.equal((await owner.restoreWorkflow(w, restoreInput)).replayed, true);
  const reader = createCatalog(store, { ...context, canWrite: false });
  for (const action of ["moveWorkflow", "archiveWorkflow", "restoreWorkflow"] as const) await rejects(reader[action](w, input), "forbidden", 403);
  for (const action of ["moveWorkflow", "archiveWorkflow", "restoreWorkflow"] as const) await rejects(owner[action](w, { requestId: "lc-invalid", expectedVersion: 5, productId: q }), "validation", 400);
  await owner.archiveWorkflow(w, { requestId: "lc-archive-again", expectedVersion: 5 });
  await owner.restoreWorkflow(w, { requestId: "lc-restore-unchanged", expectedVersion: 6 });
  assert.equal((await rows()).length, 3); assert.equal((await owner.getWorkflow(w)).version, 7);
  assert.equal((await owner.moveWorkflow(w, input)).result.version, 3, "replay retains original result after later lifecycle changes");
  for (const id of ["lc-cross", "lc-missing", "lc-stale", "lc-name", "lc-restore-name", "lc-broken"]) assert.equal((await store.all("SELECT * FROM catalog_mutations WHERE request_id = ?", [id])).length, 0);
  // Same request ID is independent across authenticated principals.
  const other = createCatalog(store, { ...context, principal: "user:other-lifecycle" });
  assert.equal((await other.moveWorkflow(w, { requestId: "lc-noop", expectedVersion: 7, areaId: b })).replayed, false);
  // Future media snapshot extension: lifecycle never deletes associations, and restore-renaming
  // copies the descriptors without changing their illustrated saved version or metadata.
  const media = await owner.createWorkflow(b, { requestId: "lc-media", name: "Media snapshot", behavior: "Explain", expectedResult: "Understood" });
  const artifactId = "lc-artifact";
  const artifactColumns = await store.all("PRAGMA table_info(artifacts)", []);
  const artifactSql = artifactColumns.length > 1
    ? "INSERT INTO artifacts(id,kind,filename,mime_type,size_bytes,storage_path,created_at) VALUES (?,'video','reference.mp4','video/mp4',1,'synthetic-not-a-real-file','fixture')"
    : "INSERT INTO artifacts(id) VALUES (?)";
  await store.batch([{ sql: artifactSql, values: [artifactId] }, {
    sql: "INSERT INTO workflow_definition_videos(definition_id,artifact_id,illustrated_definition_id,title,note,captured_at,capture_context,author,created_at,display_order) VALUES (?,?,?,'Reference','Original note','2026-01-01','Synthetic context','fixture','fixture',0)",
    values: [media.result.definitionId!, artifactId, media.result.definitionId!]
  }]);
  const originalVideo = (await store.all("SELECT * FROM workflow_definition_videos WHERE definition_id = ?", [media.result.definitionId!]))[0];
  await owner.moveWorkflow(media.result.id, { requestId: "lc-media-move", expectedVersion: 1, areaId: a });
  await owner.archiveWorkflow(media.result.id, { requestId: "lc-media-archive", expectedVersion: 2 });
  const mediaRestore = await owner.restoreWorkflow(media.result.id, { requestId: "lc-media-restore", expectedVersion: 3, name: "Renamed media snapshot" });
  const copiedVideo = (await store.all("SELECT * FROM workflow_definition_videos WHERE definition_id = ?", [mediaRestore.result.definitionId!]))[0];
  assert.deepEqual({ ...copiedVideo }, { ...originalVideo, definition_id: mediaRestore.result.definitionId });
  assert.deepEqual((await store.all("SELECT * FROM workflow_definition_videos WHERE definition_id = ?", [media.result.definitionId!]))[0], originalVideo);

}

export async function checkLifecycleAdapter(api: (path: string, init?: RequestInit) => Promise<unknown>) {
  const prefix = `lc-adapter-${crypto.randomUUID()}`;
  const post = (path: string, body: object) => api(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }) as Promise<CatalogMutation>;
  const p = (await post("/products", { requestId: prefix, name: prefix })).result.id;
  const a = (await post(`/products/${p}/areas`, { requestId: `${prefix}-a`, name: "Source" })).result.id;
  const b = (await post(`/products/${p}/areas`, { requestId: `${prefix}-b`, name: "Destination" })).result.id;
  const created = await post(`/product-areas/${a}/workflows`, { requestId: `${prefix}-w`, name: "Adapter lifecycle", behavior: "Open", expectedResult: "Visible" });
  const w = created.result.id, path = `/product-workflows/${w}`;
  const before = await api(path) as WorkflowDetail;
  const input = { requestId: `${prefix}-move`, expectedVersion: 1, areaId: b };
  const moved = await post(`${path}/move`, input); assert.equal(moved.result.version, 2); assert.equal(moved.result.url, before.url);
  assert.equal((await post(`${path}/move`, input)).replayed, true);
  await post(`${path}/archive`, { requestId: `${prefix}-archive`, expectedVersion: 2 });
  assert.equal((await api(path) as WorkflowDetail).effectiveArchived, true);
  assert.equal((await api(`/product-workflows?productId=${p}`) as WorkflowList).items.length, 0);
  assert.equal((await api(`${path}/definitions/${before.definitionId}`) as { id: string }).id, before.definitionId);
  await post(`/product-areas/${b}/workflows`, { requestId: `${prefix}-collision`, name: before.name, behavior: "Other", expectedResult: "Other" });
  await assert.rejects(post(`${path}/restore`, { requestId: `${prefix}-blocked`, expectedVersion: 3 }));
  await post(`${path}/restore`, { requestId: `${prefix}-restore`, expectedVersion: 3, name: "Restored adapter" });
  const after = await api(path) as WorkflowDetail; assert.equal(after.name, "Restored adapter"); assert.equal(after.areaId, b); assert.equal(after.id, before.id);
  assert.equal((await api(`${path}/definitions`) as WorkflowDefinitionList).items.length, 2);
}

export async function checkLifecycleTools(client: import("@modelcontextprotocol/sdk/client/index.js").Client, productId: string, areaId: string) {
  const suffix = crypto.randomUUID();
  async function tool(name: string, input: object) { const response = await client.callTool({ name, arguments: input as Record<string, unknown> }); assert.ok(!response.isError, JSON.stringify(response)); return response.structuredContent as CatalogMutation; }
  const b = (await tool("create_product_area", { productId, requestId: `${suffix}-area`, name: `Lifecycle ${suffix}` })).result.id;
  const w = (await tool("create_product_workflow", { areaId, requestId: `${suffix}-workflow`, name: `Lifecycle ${suffix}`, behavior: "Open", expectedResult: "Visible" })).result.id;
  const input = { workflowId: w, requestId: `${suffix}-move`, expectedVersion: 1, areaId: b };
  const move = await tool("move_product_workflow", input); assert.equal(move.result.version, 2);
  assert.equal((await tool("move_product_workflow", input)).replayed, true);
  const conflict = await client.callTool({ name: "move_product_workflow", arguments: { ...input, areaId } }); assert.equal((conflict.structuredContent as { code: string }).code, "request_conflict");
  await tool("archive_product_workflow", { workflowId: w, requestId: `${suffix}-archive`, expectedVersion: 2 });
  const archived = await client.callTool({ name: "get_product_workflow", arguments: { workflowId: w } }); assert.equal((archived.structuredContent as WorkflowDetail).effectiveArchived, true);
  await tool("restore_product_workflow", { workflowId: w, requestId: `${suffix}-restore`, expectedVersion: 3 });
  const history = await client.callTool({ name: "list_workflow_definitions", arguments: { workflowId: w } }); assert.equal((history.structuredContent as WorkflowDefinitionList).items.length, 1);
  const strict = await client.callTool({ name: "archive_product_workflow", arguments: { workflowId: w, requestId: "invalid", expectedVersion: 4, productId } }); assert.ok(strict.isError);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const db = new DatabaseSync(":memory:"); db.exec("PRAGMA foreign_keys = ON; CREATE TABLE artifacts(id TEXT PRIMARY KEY,finding_id TEXT,repro_run_id TEXT,kind TEXT,filename TEXT,mime_type TEXT,size_bytes INTEGER,storage_path TEXT,created_at TEXT)"); initializeCatalog(db);
  try { await checkLifecycle(createSqliteCatalogStore(db)); } finally { db.close(); }
  console.log("Workflow lifecycle SQLite identity, admission, receipts, rollback, contention and history checks passed");
}
