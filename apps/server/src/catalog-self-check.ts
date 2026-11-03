import { checkSearch } from "./catalog-search-self-check.js";
import { checkWorkflows } from "./catalog-workflow-self-check.js";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createCatalog, CatalogError } from "./catalog.js";
import { createSqliteCatalogStore, initializeCatalog } from "./catalog-sqlite.js";

export async function checkProducts(store: Parameters<typeof createCatalog>[0]) {
  const owner = createCatalog(store, { principal: "user:owner", canWrite: true, baseUrl: "https://qa.example" });
  const created = await owner.create({ requestId: "create", name: "  Bugspray  " });
  assert.equal(created.replayed, false);
  assert.equal((await owner.get(created.result.id)).name, "Bugspray");
  assert.deepEqual(await owner.create({ requestId: "create", name: "Bugspray" }), { ...created, replayed: true });
  await assert.rejects(owner.create({ requestId: "create", name: "Changed" }), (e: unknown) => e instanceof CatalogError && e.status === 409);
  await assert.rejects(owner.create({ requestId: "duplicate", name: "ＢＵＧＳＰＲＡＹ" }), (e: unknown) => e instanceof CatalogError && e.status === 409);
  await assert.rejects(owner.create({ requestId: "invalid", name: " " }));
  await assert.rejects(owner.create({ requestId: "spoof", name: "Spoof", actor: "owner" }));
  await assert.rejects(owner.update(created.result.id, { requestId: "empty", expectedVersion: 1 }));
  const attempts = await Promise.allSettled(["a", "b"].map(requestId => owner.update(created.result.id, { requestId, expectedVersion: 1, name: `Updated ${requestId}` })));
  assert.equal(attempts.filter(r => r.status === "fulfilled").length, 1);
  assert.equal((await owner.get(created.result.id)).version, 2);
  const edit = { requestId: "edit-description", expectedVersion: 2, description: "Saved description" };
  const edited = await owner.update(created.result.id, edit);
  await owner.update(created.result.id, { requestId: "edit-again", expectedVersion: 3, description: "Newer description" });
  assert.deepEqual(await owner.update(created.result.id, edit), { ...edited, replayed: true }, "a retry returns the original mutation even after a later edit");
  assert.equal((await owner.get(created.result.id)).description, "Newer description");
  const other = createCatalog(store, { principal: "user:other", canWrite: true, baseUrl: "https://qa.example" });
  assert.equal((await other.create({ requestId: "create", name: "Other principal" })).replayed, false);
  await assert.rejects(owner.update(created.result.id, { requestId: "stale", expectedVersion: 1, description: "stale" }));
  const same = await Promise.all([owner.create({ requestId: "same", name: "Same request" }), owner.create({ requestId: "same", name: "Same request" })]);
  assert.equal(same[0].result.id, same[1].result.id);
  assert.equal(same.filter(r => !r.replayed).length, 1);
  const page = await owner.list({ limit: "1" });
  assert.equal(page.items.length, 1);
  assert.ok(page.nextCursor);
  const next = await owner.list({ limit: "1", cursor: page.nextCursor });
  assert.notEqual(page.items[0].id, next.items[0].id);
  const unicode = await owner.create({ requestId: "unicode", name: "\ufdfa".repeat(200) });
  await owner.create({ requestId: "unicode-tail", name: "\uffff" });
  const visited = new Set<string>();
  let cursor: string | null = null;
  do {
    const result = await owner.list({ limit: 1, ...(cursor ? { cursor } : {}) });
    assert.ok(!visited.has(result.items[0].id));
    visited.add(result.items[0].id); cursor = result.nextCursor;
    assert.ok(visited.size <= 5, "pagination must terminate without duplicates");
  } while (cursor);
  assert.ok(visited.has(unicode.result.id), "normalization expansion must not produce an unusable Unicode cursor");
  await assert.rejects(owner.list({ cursor: "invalid" }));
  await assert.rejects(owner.list({ limit: "101" }));
  const reader = createCatalog(store, { principal: "user:reader", canWrite: false, baseUrl: "https://qa.example" });
  assert.equal((await reader.get(created.result.id)).capabilities.canUpdateProduct, false);
  await assert.rejects(reader.create({ requestId: "denied", name: "Denied" }), (e: unknown) => e instanceof CatalogError && e.status === 403);
  await assert.rejects(owner.get("unknown"), (e: unknown) => e instanceof CatalogError && e.status === 404);
}

export async function checkAreas(store: Parameters<typeof createCatalog>[0]) {
  const owner = createCatalog(store, { principal: "user:areas", canWrite: true, baseUrl: "https://qa.example" });
  const p = (await owner.create({ requestId: "parent", name: "Area parent" })).result.id;
  const other = (await owner.create({ requestId: "other-parent", name: "Other area parent" })).result.id;
  const input = { requestId: "area-create", name: "  Settings  ", description: null };
  const attempts = await Promise.all([owner.createArea(p, input), owner.createArea(p, input)]);
  const saved = attempts[0], id = saved.result.id;
  assert.equal(attempts[1].result.id, id);
  assert.equal(attempts.filter(a => !a.replayed).length, 1);
  const area = await owner.getArea(id, p);
  assert.equal(area.productId, p); assert.equal(area.name, "Settings"); assert.equal(area.author, "user:areas");
  assert.equal(area.url, `https://qa.example/products/${p}/areas/${id}`);
  const rejects = (promise: Promise<unknown>, code: string, status = 409) => assert.rejects(promise, (e: unknown) => e instanceof CatalogError && e.code === code && e.status === status);
  await rejects(owner.getArea(id, other), "not_found", 404);
  await rejects(owner.createArea(p, { requestId: "duplicate-area", name: "ＳＥＴＴＩＮＧＳ" }), "name_conflict");
  assert.equal((await store.all("SELECT * FROM catalog_mutations WHERE request_id = ?", ["duplicate-area"])).length, 0);
  await owner.createArea(other, { requestId: "repeat-name", name: "Settings" });
  await rejects(owner.createArea(other, input), "request_conflict");
  await rejects(owner.createArea("unknown", { requestId: "unknown-parent", name: "Unknown" }), "not_found", 404);
  await rejects(owner.updateArea(id, { requestId: "move", expectedVersion: 1, productId: other, name: "Moved" }), "validation", 400);
  const changes = await Promise.allSettled(["one", "two"].map(requestId => owner.updateArea(id, { requestId, expectedVersion: 1, description: requestId })));
  assert.equal(changes.filter(c => c.status === "fulfilled").length, 1);
  await rejects(owner.updateArea(id, { requestId: "stale-area", expectedVersion: 1, name: "Stale" }), "version_conflict");
  const edit = { requestId: "rename-area", expectedVersion: 2, name: "Preferences" };
  const renamed = await owner.updateArea(id, edit);
  await owner.updateArea(id, { requestId: "newer-area", expectedVersion: 3, description: "Newer" });
  assert.deepEqual(await owner.updateArea(id, edit), { ...renamed, replayed: true });
  assert.equal((await owner.getArea(id)).productId, p);
  await owner.createArea(p, { requestId: "second-area", name: "Second" });
  await rejects(owner.updateArea(id, { requestId: "rename-conflict", expectedVersion: 4, name: "Second" }), "name_conflict");
  assert.equal((await owner.getArea(id)).version, 4);
  assert.equal((await owner.get(p)).areaCount, 2);
  // Existing workflow rows establish real counts without adding workflow authoring to this slice.
  await store.batch([{
    sql: "INSERT INTO product_workflows (id,product_id,area_id,name,name_key,archived_at,version,author,created_at,updated_at) VALUES (?,?,?,?,?,?,1,'fixture','now','now')",
    values: ["count-active", p, id, "Active", "active", null]
  }, {
    sql: "INSERT INTO product_workflows (id,product_id,area_id,name,name_key,archived_at,version,author,created_at,updated_at) VALUES (?,?,?,?,?,?,1,'fixture','now','now')",
    values: ["count-archived", p, id, "Archived", "archived", "now"]
  }]);
  assert.equal((await owner.get(p)).workflowCount, 1);
  assert.equal((await owner.getArea(id)).workflowCount, 1);
  const page = await owner.listAreas(p, { limit: 1 }); assert.ok(page.nextCursor);
  assert.notEqual((await owner.listAreas(p, { limit: 1, cursor: page.nextCursor })).items[0].id, page.items[0].id);
  await rejects(owner.listAreas(other, { cursor: page.nextCursor }), "invalid_cursor", 400);
  const reader = createCatalog(store, { principal: "user:areas", canWrite: false, baseUrl: "https://qa.example" });
  assert.equal((await reader.getArea(id)).capabilities.canUpdateArea, false);
  await rejects(reader.createArea(p, input), "forbidden", 403);
  await rejects(reader.updateArea(id, edit), "forbidden", 403);
  await store.batch([{ sql: "UPDATE product_areas SET archived_at = 'archived' WHERE id = ?", values: [id] }]);
  assert.equal((await owner.listAreas(p)).items.length, 1);
  assert.equal((await owner.getArea(id)).effectiveArchived, true);
  assert.equal((await owner.get(p)).workflowCount, 0);
  await rejects(owner.updateArea(id, { requestId: "own-archived-edit", expectedVersion: 4, name: "Blocked" }), "version_conflict");
  await store.batch([{ sql: "UPDATE product_areas SET archived_at = NULL WHERE id = ?", values: [id] }]);
  // Inject an ancestor state change immediately before the transaction, after service entry.
  const racing = createCatalog({ ...store, async batch(commands) {
    await store.batch([{ sql: "UPDATE products SET archived_at = 'archived' WHERE id = ?", values: [p] }]);
    await store.batch(commands);
  } }, { principal: "user:areas", canWrite: true, baseUrl: "https://qa.example" });
  await rejects(racing.createArea(p, { requestId: "racing-parent", name: "Must not exist" }), "parent_archived");
  await rejects(owner.updateArea(id, { requestId: "archived-parent-edit", expectedVersion: 4, name: "Blocked" }), "parent_archived");
  assert.equal((await owner.getArea(id)).effectiveArchived, true);
  assert.equal((await owner.getArea(id)).capabilities.canUpdateArea, false);
  assert.equal((await owner.get(p)).areaCount, 0);
  assert.equal((await owner.listAreas(p)).items.length, 0);
  assert.equal((await owner.listAreas(p)).capabilities.canCreateArea, false);
  assert.equal((await store.all("SELECT * FROM catalog_mutations WHERE request_id IN ('racing-parent','archived-parent-edit','stale-area','rename-conflict')", [])).length, 0);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON; CREATE TABLE artifacts (id TEXT PRIMARY KEY,finding_id TEXT,repro_run_id TEXT,kind TEXT,filename TEXT,mime_type TEXT,size_bytes INTEGER,storage_path TEXT,created_at TEXT)");
  initializeCatalog(db);
  await checkProducts(createSqliteCatalogStore(db));
  await checkAreas(createSqliteCatalogStore(db));
  await checkWorkflows(createSqliteCatalogStore(db));
  await checkSearch(createSqliteCatalogStore(db));
  db.close();
  console.log("Catalog SQLite validation, concurrency, replay, pagination and roles passed");
}
