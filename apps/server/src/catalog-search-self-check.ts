import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createCatalog } from "./catalog.js";
import { createSqliteCatalogStore, initializeCatalog } from "./catalog-sqlite.js";
import { dispatchCatalog } from "./catalog-routes.js";
import type { CatalogStore } from "./catalog-store.js";
import { workflowListSchema, type CatalogMutation, type WorkflowDetail, type WorkflowList } from "../../shared/catalog.js";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";

export async function checkSearchAdapter(api: (path: string, init?: RequestInit) => Promise<unknown>, prefix = "search") {
  const post = (path: string, body: unknown) => api(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }) as Promise<CatalogMutation>;
  const productId = (await post("/products", { name: `${prefix} product`, requestId: `${prefix}-p` })).result.id;
  const otherProduct = (await post("/products", { name: `${prefix} other`, requestId: `${prefix}-p2` })).result.id;
  const areas: string[] = [];
  for (const [i, p] of [productId, productId, otherProduct].entries()) areas.push((await post(`/products/${p}/areas`, { name: `Area ${i}`, requestId: `${prefix}-a${i}` })).result.id);
  const expected: string[] = [];
  for (let i = 0; i < 47; i++) {
    const w = await post(`/product-areas/${areas[i % 2]}/workflows`, { name: `Search ${String(Math.floor(i / 2)).padStart(2, "0")}`, behavior: "Open ＣＡＦÉ\n  page with literal 50%_O'Brien", expectedResult: "Visible", requestId: `${prefix}-w${i}` });
    expected.push(w.result.id);
  }
  const punctuationIds: Record<string, string> = {};
  for (const [key, name, behavior, expectedResult, prerequisites] of [
    ["percent", "Literal percent", "50% discount", "Visible", null],
    ["underscore", "Literal underscore", "file_name", "Visible", null],
    ["quote", "Literal apostrophe", "O'Brien", "Visible", null],
    ["distractor", "50XXYOBrien", "50XXdiscount fileXname OBrien", "hidden needle", "hidden needle"],
    ["name", "ＮＡＭＥ  ONLY", "Different behavior", "Visible", null]
  ] as const) {
    const w = await post(`/product-areas/${areas[0]}/workflows`, { name, behavior, expectedResult, prerequisites, requestId: `${prefix}-${key}` });
    punctuationIds[key] = w.result.id;
  }
  const outside = await post(`/product-areas/${areas[2]}/workflows`, { name: "Outside", behavior: "café page 50%_O'Brien", expectedResult: "Visible", requestId: `${prefix}-outside` });
  const list = (values: Record<string, string | number | undefined> = {}) => api(`/product-workflows?${new URLSearchParams(Object.entries({ productId, ...values }).filter(([,v]) => v !== undefined).map(([k, v]) => [k, String(v)]))}`) as Promise<WorkflowList>;
  const walk = async (values: Record<string, string | number | undefined> = {}) => {
    const ids: string[] = []; let cursor: string | null = null; let pages = 0;
    do { const page = await list({ ...values, ...(cursor ? { cursor } : {}) }); assert.ok(page.items.length <= Number(values.limit ?? 20));
      for (const w of page.items) { assert.ok(!ids.includes(w.id)); assert.equal(w.productId, productId); assert.ok(w.definitionId && w.url && w.version); assert.ok(!("behavior" in w) && !("definition" in w) && !("videos" in w) && !("history" in w)); ids.push(w.id); }
      cursor = page.nextCursor; assert.ok(++pages < 60);
    } while (cursor);
    return ids;
  };
  for (const [query, key] of [["%", "percent"], ["_", "underscore"], ["'", "quote"]]) assert.deepEqual(new Set(await walk({ query })), new Set([...expected, punctuationIds[key]]));
  assert.deepEqual(await walk({ query: " name   only " }), [punctuationIds.name]);
  assert.deepEqual(await walk({ query: "hidden needle" }), [], "expected result and prerequisites are not searched");
  assert.deepEqual(new Set(await walk({ query: "  CAFÉ   PAGE  " })), new Set(expected));
  assert.deepEqual(new Set(await walk({ query: "50%_O'Brien", limit: 7 })), new Set(expected));
  assert.equal((await list({ query: "absent" })).items.length, 0);
  assert.equal((await walk({ areaId: areas[0] })).length, 29);
  assert.ok(!(await walk()).includes(outside.result.id));
  const first = await list({ query: "café page" }); assert.equal(first.items.length, 20); assert.ok(first.nextCursor);
  // Equivalent normalized queries can resume; different scopes must fail explicitly.
  assert.ok((await list({ query: " ＣＡＦÉ  PAGE ", cursor: first.nextCursor! })).items.length);
  for (const values of [{ query: "different" }, { areaId: areas[0], query: "café page" }, { includeArchived: "true", query: "café page" }, { productId: otherProduct, query: "café page" }]) await assert.rejects(list({ ...values, cursor: first.nextCursor! }), { status: 400 });
  for (const values of [{ cursor: "bad" }, { cursor: "" }, { areaId: areas[2] }, { areaId: "missing" }, { query: "a".repeat(121) }, { limit: 101 }, { limit: 0 }, { includeArchived: "yes" }, { unexpected: "x" }]) await assert.rejects(list(values), { status: 400 });
  await assert.rejects(api("/product-workflows"), { status: 400 }); await assert.rejects(list({ productId: "missing" }), { status: 404 });
  const original = await api(`/product-workflows/${expected[0]}`) as WorkflowDetail;
  await api(`/product-workflows/${expected[0]}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ requestId: `${prefix}-edit`, expectedVersion: 1, name: "Renamed", behavior: "New behavior only" }) });
  assert.equal((await walk({ query: "café page" })).length, 46, "search uses current definitions only");
  const history = await api(`/product-workflows/${original.id}/definitions/${original.definitionId}`) as { behavior: string };
  assert.equal(history.behavior, original.definition.behavior);
  await post(`/product-workflows/${expected[1]}/archive`, { requestId: `${prefix}-archive-w`, expectedVersion: 1 });
  await post(`/product-areas/${areas[0]}/archive`, { requestId: `${prefix}-archive-a`, expectedVersion: 1 });
  assert.equal((await walk()).length, 22);
  assert.equal((await walk({ includeArchived: "true" })).length, 52);
  const inactive = await list({ includeArchived: "true", areaId: areas[0] }); assert.ok(inactive.items.every(w => w.effectiveArchived && w.archivedAncestors.some(a => a.id === areas[0])));
  const p = await api(`/products/${productId}`) as { workflowCount: number }; assert.equal(p.workflowCount, 22);
  await post(`/products/${productId}/archive`, { requestId: `${prefix}-archive-p`, expectedVersion: 1 });
  assert.equal((await walk()).length, 0); assert.equal((await walk({ includeArchived: "true" })).length, 52);
  assert.equal((await api(`/product-workflows/${original.id}`) as WorkflowDetail).definition.behavior, "New behavior only");
  return { productId, areas, original, list };
}

export async function checkSearch(store: CatalogStore) {
  for (const limit of [true, false, null, [], [1], {}, "", "1.5"]) assert.equal(workflowListSchema.safeParse({ productId: "p", limit }).success, false);
  const catalog = createCatalog(store, { principal: "search-check", canWrite: true, baseUrl: "https://catalog.example" });
  await checkSearchAdapter((path, init) => { const url = new URL(`/api${path}`, "https://catalog.example"); return dispatchCatalog(catalog, init?.method ?? "GET", url.pathname, Object.fromEntries(url.searchParams), init?.body ? JSON.parse(String(init.body)) : undefined); }, "store-search");
}

export async function checkSearchTools(client: Client, prefix = "search-tools") {
  const call = async (name: string, args: Record<string, unknown>) => { const response = await client.callTool({ name, arguments: args }); assert.ok(!response.isError, JSON.stringify(response)); return response.structuredContent as Record<string, any>; };
  const p = await call("create_product", { name: prefix, requestId: `${prefix}-p` });
  const a = await call("create_product_area", { productId: p.result.id, name: "Search area", requestId: `${prefix}-a` });
  const ids = new Set<string>();
  for (let i = 0; i < 7; i++) { const w = await call("create_product_workflow", { areaId: a.result.id, name: `Workflow ${i}`, behavior: "ＣＡＦÉ 50%_O'Brien", expectedResult: "Visible", requestId: `${prefix}-w${i}` }); ids.add(w.result.id); }
  let cursor: string | null = null; const found = new Set<string>();
  do { const page = await call("list_product_workflows", { productId: p.result.id, areaId: a.result.id, query: "café 50%_O'Brien", limit: 2, includeArchived: false, ...(cursor ? { cursor } : {}) });
    for (const w of page.items) { assert.ok(!found.has(w.id)); found.add(w.id); } cursor = page.nextCursor;
  } while (cursor);
  assert.deepEqual(found, ids);
  const retiredId = [...ids][0];
  await call("archive_product_workflow", { workflowId: retiredId, expectedVersion: 1, requestId: `${prefix}-retire` });
  assert.equal((await call("list_product_workflows", { productId: p.result.id, query: "café" })).items.length, 6);
  assert.equal((await call("list_product_workflows", { productId: p.result.id, query: "café", includeArchived: true })).items.length, 7);
  const first = await call("list_product_workflows", { productId: p.result.id, limit: 2, query: "café" });
  for (const args of [{ query: "other", cursor: first.nextCursor }, { cursor: "invalid" }, { areaId: "wrong" }, { query: "a".repeat(121) }, { limit: true }, { cursor: "" }]) assert.equal((await client.callTool({ name: "list_product_workflows", arguments: { productId: p.result.id, ...args } })).isError, true);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const db = new DatabaseSync(":memory:"); db.exec("PRAGMA foreign_keys = ON; CREATE TABLE artifacts(id TEXT PRIMARY KEY,finding_id TEXT,repro_run_id TEXT,kind TEXT,filename TEXT,mime_type TEXT,size_bytes INTEGER,storage_path TEXT,created_at TEXT)"); initializeCatalog(db);
  try { await checkSearch(createSqliteCatalogStore(db)); } finally { db.close(); }
  console.log("Catalog search SQLite literal matching, complete paging, scopes, archival and unchanged history passed");
}
