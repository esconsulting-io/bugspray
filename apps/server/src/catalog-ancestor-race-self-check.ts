import assert from "node:assert/strict";
import { createCatalog, CatalogError } from "./catalog.js";
import type { CatalogStore } from "./catalog-store.js";

// Exercise actual local Wrangler D1 with both serial admission orders and
// concurrently submitted mutations. The store executes every batch atomically.
export async function checkAncestorRaces(store: CatalogStore) {
  for (const parent of ["product", "area"] as const) for (const action of ["createArea", "editArea", "create", "edit", "move", "moveSource"] as const) {
    if (parent === "area" && action.endsWith("Area")) continue;
    for (const order of ["parent-first", "child-first", "concurrent"] as const) {
      const prefix = `race-${parent}-${action}-${order}`, ctx = { principal: prefix, canWrite: true, baseUrl: "https://qa.example" }, c = createCatalog(store, ctx);
      const p = (await c.create({ requestId: "p", name: prefix })).result.id;
      const a = (await c.createArea(p, { requestId: "a", name: "Source" })).result.id;
      const b = (await c.createArea(p, { requestId: "b", name: "Destination" })).result.id;
      const w = (await c.createWorkflow(a, { requestId: "w", name: "Workflow", behavior: "Open", expectedResult: "Visible" })).result.id;
      const beforeHistory = await c.listWorkflowDefinitions(w);
      const archive = () => parent === "product" ? c.archive(p, { requestId: "archive", expectedVersion: 1 }) : c.archiveArea(b, { requestId: "archive", expectedVersion: 1 });
      const child = () => action === "createArea" ? c.createArea(p, { requestId: "child", name: "New area" })
        : action === "editArea" ? c.updateArea(b, { requestId: "child", expectedVersion: 1, name: "Renamed area" })
        : action === "create" ? c.createWorkflow(b, { requestId: "child", name: "New workflow", behavior: "Open", expectedResult: "Visible" })
        : action === "edit" ? c.updateWorkflow(w, { requestId: "child", expectedVersion: 1, expectedResult: "New" })
        : c.moveWorkflow(w, { requestId: "child", expectedVersion: 1, areaId: b });
      // For edit, archive its actual source ancestry.
      const archiveTarget = (action === "edit" || action === "moveSource") && parent === "area" ? () => c.archiveArea(a, { requestId: "archive", expectedVersion: 1 }) : archive;
      let result: PromiseSettledResult<Awaited<ReturnType<typeof child>>>;
      if (order === "parent-first") { await archiveTarget(); [result] = await Promise.allSettled([child()]); }
      else if (order === "child-first") { [result] = await Promise.allSettled([child()]); await archiveTarget(); }
      else { const all = await Promise.allSettled([archiveTarget(), child()]); assert.equal(all[0].status, "fulfilled"); result = all[1]; }
      const receipt = await store.all("SELECT * FROM catalog_mutations WHERE principal = ? AND request_id = 'child'", [prefix]);
      if (result.status === "fulfilled") {
        assert.notEqual(order, "parent-first"); assert.equal(receipt.length, 1);
        if (action.endsWith("Area")) {
          const area = await c.getArea(result.value.result.id); assert.equal(area.ownArchivedAt, null); assert.equal(area.effectiveArchived, true);
        } else {
          const workflow = await c.getWorkflow(result.value.result.id); assert.equal(workflow.ownArchivedAt, null); assert.equal(workflow.effectiveArchived, !(action === "moveSource" && parent === "area"));
          assert.equal(workflow.definition.expectedResult, action === "edit" ? "New" : "Visible");
        }
      } else {
        assert.notEqual(order, "child-first"); assert.ok(result.reason instanceof CatalogError); assert.equal(result.reason.code, "parent_archived"); assert.equal(receipt.length, 0);
        assert.deepEqual((await c.listWorkflowDefinitions(w)).items, beforeHistory.items);
        assert.equal((await c.getWorkflow(w)).areaId, a);
      }
      const active = await c.listWorkflows({ productId: p });
      if (parent === "product") assert.equal(active.items.length, 0);
      else assert.ok(active.items.every(x => x.areaId !== (action === "edit" || action === "moveSource" ? a : b)));
      assert.equal((await store.all("SELECT d.id FROM workflow_definitions d LEFT JOIN product_workflows w ON w.id = d.workflow_id WHERE w.id IS NULL", [])).length, 0);
      assert.equal((await store.all("SELECT m.result_id FROM catalog_mutations m LEFT JOIN products p ON p.id = m.result_id LEFT JOIN product_areas a ON a.id = m.result_id LEFT JOIN product_workflows w ON w.id = m.result_id WHERE p.id IS NULL AND a.id IS NULL AND w.id IS NULL", [])).length, 0);
    }
  }
  console.log("Ancestor archive vs child create/edit/move: both admitted orders and concurrent batches consistent; no orphan definitions or receipts");
}
