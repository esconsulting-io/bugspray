import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createCatalog } from "./catalog.js";
import { createCandidateInventoryImports } from "./suite-inventory-import.js";
import type { SuiteRegistryStore } from "./suite-registry-store.js";

export async function checkWorkflowSuiteLinks(store: SuiteRegistryStore) {
  const catalog = createCatalog(store, { principal: "link-contract", canWrite: true, baseUrl: "https://catalog.example" });
  const p = (await catalog.create({ name: "Synthetic link contract", requestId: "link-p" })).result.id;
  const a = (await catalog.createArea(p, { name: "Original", requestId: "link-a" })).result.id;
  const b = (await catalog.createArea(p, { name: "Moved", requestId: "link-b" })).result.id;
  const w = (await catalog.createWorkflow(a, { name: "Save view", behavior: "Save", expectedResult: "Original", requestId: "link-w" })).result;
  const template = JSON.parse(await readFile(new URL("../../../docs/examples/suite-manifest.v1.json", import.meta.url), "utf8"));
  template.productId = p;
  template.suites.forEach((s: { workflowIds: string[] }) => { s.workflowIds = [w.id]; });
  const manifest = JSON.stringify(template);
  let candidate = "a".repeat(40);
  const config = { workspaceId: "link-contract", productId: p };
  const imports = createCandidateInventoryImports({ store, config, provider: async () => ({ getPullRequestHead: async () => ({ headSha: candidate }), readManifest: async () => ({ status: "found", text: manifest }) }) });
  for (let i = 0; i < 7; i++) {
    candidate = String(i + 1).repeat(40);
    const imported = await imports.onEvent({ action: "opened", installationId: 123, repositoryId: 456, repository: template.repository, pullRequestNumber: 17, pullRequestUrl: "https://github.com/example/synthetic-app/pull/17", headSha: candidate, trigger: "ignored", reason: null, triggerSource: null, triggeredBy: null }, "pull_request");
    assert.equal(imported.status, "ready");
  }
  const query = { productId: p, workflowId: w.id };
  const first = await imports.workflowLinks(query); assert.equal(first.status, "available"); assert.equal(first.items.length, 5); assert.ok(first.nextCursor);
  const second = await imports.workflowLinks({ ...query, cursor: first.nextCursor }); assert.equal(second.items.length, 2); assert.equal(second.nextCursor, null);
  assert.equal(new Set([...first.items, ...second.items].map(i => i.inventoryId)).size, 7);
  assert.deepEqual(first.items[0].suites.map(s => s.id), ["saved-view-roundtrip", "navigation"]);
  assert.ok(first.items.every(i => i.repository === template.repository && i.pullRequestNumber === 17 && i.manifestDigest && i.url.includes(i.candidateCommit)));
  assert.deepEqual((await imports.workflowLinks({ ...query, workflowId: crypto.randomUUID() })).items, []);
  assert.equal((await imports.workflowLinks({ ...query, productId: crypto.randomUUID() })).status, "unavailable");
  const outsider = createCandidateInventoryImports({ store, config: { ...config, workspaceId: "other" }, provider: async () => null });
  assert.deepEqual((await outsider.workflowLinks(query)).items, []);
  await assert.rejects(imports.workflowLinks({ ...query, cursor: "invalid" }));
  await catalog.updateWorkflow(w.id, { name: "Renamed", expectedResult: "Changed", expectedVersion: 1, requestId: "link-edit" });
  await catalog.moveWorkflow(w.id, { areaId: b, expectedVersion: 2, requestId: "link-move" });
  await catalog.archiveWorkflow(w.id, { expectedVersion: 3, requestId: "link-archive" });
  assert.deepEqual(await imports.workflowLinks(query), first);
  const exact = await catalog.resolveWorkflowDefinitions({ productId: p, references: [{ workflowId: w.id, definitionId: w.definitionId }] });
  assert.equal(exact.items[0].status, "archived"); assert.ok("definition" in exact.items[0]); assert.equal(exact.items[0].definition.expectedResult, "Original");
  await catalog.restoreWorkflow(w.id, { expectedVersion: 4, requestId: "link-restore" });
  await catalog.archive(p, { expectedVersion: 1, requestId: "link-product-archive" });
  assert.deepEqual(await imports.workflowLinks(query), first, "archived product retains derived historical declarations");
  await catalog.restore(p, { expectedVersion: 2, requestId: "link-product-restore" });
  assert.deepEqual(await imports.workflowLinks(query), first);
  const replacement = (await catalog.createWorkflow(b, { name: "Replacement", behavior: "Other", expectedResult: "Other", requestId: "link-replacement" })).result;
  assert.deepEqual((await imports.workflowLinks({ ...query, workflowId: replacement.id })).items, [], "replacement does not inherit repository declarations");
}
