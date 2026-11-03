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

if (import.meta.url === `file://${process.argv[1]}`) {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON; CREATE TABLE artifacts (id TEXT PRIMARY KEY)");
  initializeCatalog(db);
  await checkProducts(createSqliteCatalogStore(db));
  db.close();
  console.log("Catalog SQLite validation, concurrency, replay, pagination and roles passed");
}
