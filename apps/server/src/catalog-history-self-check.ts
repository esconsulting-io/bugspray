import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createCatalog, CatalogError } from "./catalog.js";
import { createSqliteCatalogStore, initializeCatalog } from "./catalog-sqlite.js";
import type { CatalogStore } from "./catalog-store.js";
import type { CatalogMutation, WorkflowDefinition, WorkflowDefinitionList } from "../../shared/catalog.js";

// Illustrative Records fixtures, not verified current Syncly requirements.
export const filteredView = { name: "Save and reopen a filtered records view", behavior: "  Save filters as a named view.\nReload and reopen it.  ", expectedResult: "Reopening restores saved filters.", prerequisites: "  Synthetic records\nSigned-in author  ", steps: [" Apply filters ", "Save view", "Reload", "Reopen"] };
export const sortedExpectation = "Reopening restores saved filters and saved sort order.";

export async function checkHistory(store: CatalogStore) {
  const context = { principal: "user:history", canWrite: true, baseUrl: "https://qa.example" }, owner = createCatalog(store, context);
  const p = (await owner.create({ requestId: "history-product", name: "Illustrative Records history" })).result.id;
  const a = (await owner.createArea(p, { requestId: "history-area", name: "Records" })).result.id;
  const w = (await owner.createWorkflow(a, { ...filteredView, requestId: "history-create" })).result.id;
  const other = await owner.createWorkflow(a, { ...filteredView, name: "Other workflow", requestId: "history-other" });
  const old = await owner.getWorkflow(w);
  const rejects = (promise: Promise<unknown>, code: string, status = 409) => assert.rejects(promise, (e: unknown) => e instanceof CatalogError && e.code === code && e.status === status);
  const snapshot = () => store.all("SELECT * FROM workflow_definitions WHERE workflow_id = ? ORDER BY sequence", [w]);
  const originalRows = await snapshot();
  const inputs = ["a", "b"].map(s => ({ requestId: `history-writer-${s}`, expectedVersion: 1, expectedResult: sortedExpectation + s }));
  const writers = await Promise.allSettled(inputs.map(input => owner.updateWorkflow(w, input)));
  assert.equal(writers.filter(r => r.status === "fulfilled").length, 1);
  const winnerIndex = writers.findIndex(r => r.status === "fulfilled"), winner = writers[winnerIndex];
  assert.ok(winner.status === "fulfilled");
  const loser = writers[1 - winnerIndex]; assert.ok(loser.status === "rejected");
  assert.equal(loser.reason.code, "version_conflict"); assert.equal(loser.reason.conflict.currentVersion, 2);
  await rejects(owner.updateWorkflow(w, { requestId: "history-stale-noop", expectedVersion: 1, name: filteredView.name }), "version_conflict");
  assert.equal((await snapshot()).length, 2); assert.deepEqual((await snapshot())[0], originalRows[0]);
  assert.equal((await owner.getWorkflowDefinition(w, old.definitionId)).expectedResult, filteredView.expectedResult);
  assert.deepEqual((await owner.updateWorkflow(w, inputs[winnerIndex])).result, winner.value.result);
  assert.equal((await owner.updateWorkflow(w, inputs[winnerIndex])).replayed, true);
  await rejects(owner.updateWorkflow(w, { ...inputs[winnerIndex], behavior: "Changed retry" }), "request_conflict");
  await rejects(owner.getWorkflowDefinition(w, other.result.definitionId!), "not_found", 404);
  await rejects(owner.getWorkflowDefinition("missing", old.definitionId), "not_found", 404);
  await rejects(owner.getWorkflowDefinition(w, "missing"), "not_found", 404);
  const before = await owner.getWorkflow(w), beforeRows = await snapshot();
  const { name, behavior, expectedResult, prerequisites, steps } = before.definition;
  const unchanged = { requestId: "history-noop", expectedVersion: 2, name, behavior, expectedResult, prerequisites, steps };
  const nooped = await owner.updateWorkflow(w, unchanged);
  assert.equal(nooped.result.version, 2); assert.equal(nooped.result.definitionId, before.definitionId);
  assert.deepEqual(await owner.getWorkflow(w), before); assert.deepEqual(await snapshot(), beforeRows);
  assert.equal((await owner.updateWorkflow(w, unchanged)).replayed, true);
  const empty = await owner.updateWorkflow(w, { requestId: "history-empty-patch", expectedVersion: 2 });
  assert.equal(empty.result.definitionId, before.definitionId);
  await rejects(owner.updateWorkflow(w, { requestId: "history-name-conflict", expectedVersion: 2, name: "ＯＴＨＥＲ  WORKFLOW" }), "name_conflict");
  assert.deepEqual(await owner.getWorkflow(w), before); assert.deepEqual(await snapshot(), beforeRows);
  assert.equal((await store.all("SELECT * FROM catalog_mutations WHERE request_id = 'history-name-conflict'", [])).length, 0);
  const broken = createCatalog({ ...store, batch: commands => store.batch(commands.map(c => c.sql.includes("INSERT INTO workflow_definitions(") ? { ...c, values: c.values.map((v, i) => i === 2 ? 0 : v) } : c)) }, context);
  await assert.rejects(broken.updateWorkflow(w, { requestId: "history-broken", expectedVersion: 2, name: "Must roll back" }));
  assert.deepEqual(await owner.getWorkflow(w), before); assert.deepEqual(await snapshot(), beforeRows);
  assert.equal((await store.all("SELECT * FROM catalog_mutations WHERE request_id = 'history-broken'", [])).length, 0);
  // Model a later placement/lifecycle row-version change without inventing a definition.
  await store.batch([{ sql: "UPDATE product_workflows SET version = 8 WHERE id = ?", values: [w] }]);
  const cleared = await owner.updateWorkflow(w, { requestId: "history-clear", expectedVersion: 8, prerequisites: null, steps: [] });
  assert.equal(cleared.result.version, 9);
  const current = await owner.getWorkflow(w);
  assert.equal(current.sequence, 3); assert.equal(current.definition.prerequisites, null); assert.deepEqual(current.definition.steps, []);
  assert.equal(current.definition.behavior, filteredView.behavior);
  assert.deepEqual((await snapshot())[0], originalRows[0]);
  assert.deepEqual((await owner.getWorkflowDefinition(w, before.definitionId)).steps, filteredView.steps);
  const ordered = await owner.updateWorkflow(w, { requestId: "history-order", expectedVersion: 9, steps: [" Last ", " First "] });
  assert.deepEqual((await owner.getWorkflow(w)).definition.steps, [" Last ", " First "]);
  assert.equal((await owner.updateWorkflow(w, unchanged)).result.definitionId, before.definitionId, "replay keeps original identifiers after later edits");
  const page = await owner.listWorkflowDefinitions(w, { limit: 1 }); assert.ok(page.nextCursor); assert.equal(page.items[0].id, ordered.result.definitionId);
  const second = await owner.listWorkflowDefinitions(w, { limit: 1, cursor: page.nextCursor }); assert.equal(second.items[0].id, cleared.result.definitionId);
  await rejects(owner.listWorkflowDefinitions(other.result.id, { cursor: page.nextCursor }), "invalid_cursor", 400);
  await rejects(owner.listWorkflowDefinitions(w, { limit: 101 }), "validation", 400);
  await rejects(owner.listWorkflowDefinitions("missing"), "not_found", 404);
  await rejects(owner.updateWorkflow(w, { requestId: "history-invalid", expectedVersion: 10, steps: [" "] }), "validation", 400);
  await rejects(owner.updateWorkflow(w, { requestId: "history-invalid", expectedVersion: 10, steps: Array(100).fill("界".repeat(2000)) }), "validation", 400);
  const reader = createCatalog(store, { ...context, canWrite: false });
  await rejects(reader.updateWorkflow(w, unchanged), "forbidden", 403);
  assert.equal((await reader.getWorkflowDefinition(w, old.definitionId)).id, old.definitionId);
  for (const [table, id] of [["products", p], ["product_areas", a], ["product_workflows", w]]) {
    const race = createCatalog({ ...store, async batch(commands) { await store.batch([{ sql: `UPDATE ${table} SET archived_at = 'fixture' WHERE id = ?`, values: [id] }]); return store.batch(commands); } }, context);
    await rejects(race.updateWorkflow(w, { requestId: `history-archive-${table}`, expectedVersion: 10, name: "Must not save" }), "parent_archived");
    assert.equal((await snapshot()).length, 4);
    assert.equal((await owner.getWorkflowDefinition(w, old.definitionId)).expectedResult, filteredView.expectedResult);
    await store.batch([{ sql: `UPDATE ${table} SET archived_at = NULL WHERE id = ?`, values: [id] }]);
  }
}

export async function checkHistoryAdapter(api: (path: string, init?: RequestInit) => Promise<unknown>, workflowId: string, originalId: string) {
  const path = `/product-workflows/${workflowId}`, input = { requestId: `history-adapter-${workflowId}`, expectedVersion: 1, expectedResult: sortedExpectation, prerequisites: null, steps: [] };
  const patch = (body: unknown) => api(path, { method: "PATCH", body: JSON.stringify(body), headers: { "Content-Type": "application/json" } }) as Promise<CatalogMutation>;
  const saved = await patch(input); assert.equal(saved.result.version, 2); assert.notEqual(saved.result.definitionId, originalId);
  assert.equal((await patch(input)).replayed, true);
  await assert.rejects(patch({ ...input, expectedResult: "Unsafe retry" }));
  await assert.rejects(patch({ ...input, requestId: `${input.requestId}-stale` }));
  const old = await api(`${path}/definitions/${originalId}`) as WorkflowDefinition;
  const current = await api(`${path}/definitions/${saved.result.definitionId}`) as WorkflowDefinition;
  assert.notEqual(old.expectedResult, current.expectedResult); assert.equal(current.expectedResult, sortedExpectation);
  const history = await api(`${path}/definitions?limit=1`) as WorkflowDefinitionList; assert.equal(history.items[0].id, current.id); assert.ok(history.nextCursor);
  const writers = ["a", "b"].map(s => ({ requestId: `${input.requestId}-writer-${s}`, expectedVersion: 2, steps: [` Literal ${s} `, "Next"] }));
  const raced = await Promise.allSettled(writers.map(patch));
  assert.equal(raced.filter(r => r.status === "fulfilled").length, 1);
  const winnerIndex = raced.findIndex(r => r.status === "fulfilled"), winner = raced[winnerIndex]; assert.ok(winner.status === "fulfilled");
  assert.equal(winner.value.result.version, 3);
  assert.deepEqual((await patch(writers[winnerIndex])).result, winner.value.result);
  const noop = await patch({ ...writers[winnerIndex], requestId: `${input.requestId}-noop`, expectedVersion: 3 });
  assert.equal(noop.result.definitionId, winner.value.result.definitionId); assert.equal(noop.result.version, 3);
  assert.equal((await api(`${path}/definitions?limit=100`) as WorkflowDefinitionList).items.length, 3);
  assert.equal((await api(`${path}/definitions/${originalId}`) as WorkflowDefinition).expectedResult, old.expectedResult);
  await assert.rejects(api(`/product-workflows/missing/definitions/${current.id}`));
  await assert.rejects(api(`${path}/definitions/missing`));
}

export async function checkHistoryTools(client: import("@modelcontextprotocol/sdk/client/index.js").Client, workflowId: string, definitionId: string) {
  const input = { workflowId, requestId: `history-tool-${workflowId}`, expectedVersion: 1, expectedResult: sortedExpectation, prerequisites: null, steps: [] };
  const updated = await client.callTool({ name: "update_product_workflow", arguments: input }); assert.ok(!updated.isError, JSON.stringify(updated));
  const saved = updated.structuredContent as CatalogMutation; assert.equal(saved.result.version, 2);
  const replay = await client.callTool({ name: "update_product_workflow", arguments: input }); assert.equal((replay.structuredContent as CatalogMutation).replayed, true);
  const stale = await client.callTool({ name: "update_product_workflow", arguments: { ...input, requestId: `${input.requestId}-stale` } }); assert.equal((stale.structuredContent as { code: string }).code, "version_conflict");
  const old = await client.callTool({ name: "get_workflow_definition", arguments: { workflowId, definitionId } }); assert.ok(!old.isError); assert.notEqual((old.structuredContent as WorkflowDefinition).expectedResult, sortedExpectation);
  const current = await client.callTool({ name: "get_workflow_definition", arguments: { workflowId, definitionId: saved.result.definitionId } }); assert.equal((current.structuredContent as WorkflowDefinition).expectedResult, sortedExpectation);
  const history = await client.callTool({ name: "list_workflow_definitions", arguments: { workflowId, limit: 1 } }); assert.ok((history.structuredContent as WorkflowDefinitionList).nextCursor);
  const writers = ["a", "b"].map(s => ({ workflowId, requestId: `${input.requestId}-writer-${s}`, expectedVersion: 2, steps: [` Ordered ${s} `, "Then"] }));
  const raced = await Promise.all(writers.map(arguments_ => client.callTool({ name: "update_product_workflow", arguments: arguments_ })));
  assert.equal(raced.filter(r => !r.isError).length, 1);
  const losing = raced.find(r => r.isError)!.structuredContent as { code: string; conflict: { currentVersion: number } };
  assert.equal(losing.code, "version_conflict"); assert.equal(losing.conflict.currentVersion, 3);
  const winnerIndex = raced.findIndex(r => !r.isError), winning = raced[winnerIndex].structuredContent as CatalogMutation;
  const retry = await client.callTool({ name: "update_product_workflow", arguments: writers[winnerIndex] }); assert.deepEqual((retry.structuredContent as CatalogMutation).result, winning.result);
  const noop = await client.callTool({ name: "update_product_workflow", arguments: { ...writers[winnerIndex], requestId: `${input.requestId}-noop`, expectedVersion: 3 } }); assert.equal((noop.structuredContent as CatalogMutation).result.definitionId, winning.result.definitionId);
  const changed = await client.callTool({ name: "update_product_workflow", arguments: { ...writers[winnerIndex], name: "Changed retry" } }); assert.equal((changed.structuredContent as { code: string }).code, "request_conflict");
  const wrong = await client.callTool({ name: "get_workflow_definition", arguments: { workflowId: "wrong", definitionId } }); assert.equal((wrong.structuredContent as { code: string }).code, "not_found");
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const db = new DatabaseSync(":memory:"); db.exec("PRAGMA foreign_keys = ON; CREATE TABLE artifacts(id TEXT PRIMARY KEY,finding_id TEXT,repro_run_id TEXT,kind TEXT,filename TEXT,mime_type TEXT,size_bytes INTEGER,storage_path TEXT,created_at TEXT)"); initializeCatalog(db);
  try { await checkHistory(createSqliteCatalogStore(db)); } finally { db.close(); }
  console.log("Workflow history SQLite concurrency, immutable references, no-op receipts, rollback and distinct versions passed");
}
