import { checkRetrievalTools } from "./catalog-retrieval-self-check.js";
import { checkSearchTools } from "./catalog-search-self-check.js";
import { checkAncestorTools } from "./catalog-ancestor-self-check.js";
import { checkLifecycleTools } from "./catalog-lifecycle-self-check.js";
import { checkWorkflowTools } from "./catalog-workflow-self-check.js";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createBugsprayMcpServer } from "./mcp.js";
import { withCatalogServer } from "./catalog-api-self-check.js";
import { jsonRequest } from "./self-check-utils.js";

await withCatalogServer(async base => {
  for (const authenticatedDiscovery of [false, true]) {
    const server = createBugsprayMcpServer({ apiBaseUrl: base, apiToken: "", authenticatedDiscovery });
    const client = new Client({ name: "catalog-check", version: "1.0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(b); await client.connect(a);
    try {
      await checkAncestorTools(client);
      await checkSearchTools(client, `search-tools-${authenticatedDiscovery}`);
      const names = (await client.listTools()).tools.map(t => t.name);
      for (const name of ["list_products", "get_product", "create_product", "update_product", "list_product_areas", "get_product_area", "create_product_area", "update_product_area"]) assert.ok(names.includes(name));
      for (const name of ["create_product_workflow", "get_product_workflow", "list_product_workflows", "update_product_workflow", "list_workflow_definitions", "get_workflow_definition"]) assert.ok(names.includes(name));
      const created = await client.callTool({ name: "create_product", arguments: { requestId: `mcp-${authenticatedDiscovery}`, name: `MCP ${authenticatedDiscovery}` } });
      assert.ok(!created.isError, JSON.stringify(created));
      const id = (created.structuredContent as { result: { id: string } }).result.id;
      const ui = await fetch(`${base}/api/products/${id}`).then(r => r.json()) as { id: string; name: string };
      assert.equal(ui.id, id);
      const updated = await fetch(`${base}/api/products/${id}`, jsonRequest("PATCH", { requestId: `ui-${authenticatedDiscovery}`, expectedVersion: 1, description: "Edited via UI API" }));
      assert.equal(updated.status, 200);
      const read = await client.callTool({ name: "get_product", arguments: { productId: id } });
      assert.equal((read.structuredContent as { description: string }).description, "Edited via UI API");
      const stale = await client.callTool({ name: "update_product", arguments: { productId: id, requestId: "stale", expectedVersion: 1, name: "Stale MCP" } });
      assert.equal(stale.isError, true);
      assert.equal((stale.structuredContent as { code: string }).code, "version_conflict");
      const saved = await client.callTool({ name: "update_product", arguments: { productId: id, requestId: `mcp-update-${authenticatedDiscovery}`, expectedVersion: 2, description: "Edited through MCP" } });
      assert.ok(!saved.isError, JSON.stringify(saved));
      assert.equal((await fetch(`${base}/api/products/${id}`).then(r => r.json()) as { description: string }).description, "Edited through MCP");

      const areaInput = { productId: id, requestId: `mcp-area-${authenticatedDiscovery}`, name: "Area from MCP" };
      const areaCreated = await client.callTool({ name: "create_product_area", arguments: areaInput });
      assert.ok(!areaCreated.isError, JSON.stringify(areaCreated));
      const areaId = (areaCreated.structuredContent as { result: { id: string } }).result.id;
      const replay = await client.callTool({ name: "create_product_area", arguments: areaInput });
      assert.equal((replay.structuredContent as { replayed: boolean }).replayed, true);
      assert.equal((await fetch(`${base}/api/product-areas/${areaId}`).then(r => r.json()) as { productId: string }).productId, id);
      await checkWorkflowTools(client, areaId, id);
      const areaEdit = await client.callTool({ name: "update_product_area", arguments: { areaId, requestId: `area-edit-${authenticatedDiscovery}`, expectedVersion: 1, name: "Area renamed through MCP" } });
      assert.ok(!areaEdit.isError, JSON.stringify(areaEdit));
      const areaStale = await client.callTool({ name: "update_product_area", arguments: { areaId, requestId: `area-stale-${authenticatedDiscovery}`, expectedVersion: 1, name: "Stale" } });
      assert.equal((areaStale.structuredContent as { code: string }).code, "version_conflict");
      const wrong = await client.callTool({ name: "get_product_area", arguments: { areaId, productId: "wrong" } });
      assert.equal(wrong.isError, true);
      assert.equal((await client.callTool({ name: "list_product_areas", arguments: { productId: id, limit: 1 } })).isError, undefined);
      assert.equal((await client.callTool({ name: "list_products", arguments: { limit: 1 } })).isError, undefined);
    } finally { await client.close(); await server.close(); }
  }
});
await withCatalogServer(async base => {
  const server = createBugsprayMcpServer({ apiBaseUrl: base, apiToken: "catalog-test-bootstrap-token-32-characters", authenticatedDiscovery: false });
  const client = new Client({ name: "catalog-authenticated-lifecycle", version: "1.0" });
  const [local, remote] = InMemoryTransport.createLinkedPair(); await server.connect(remote); await client.connect(local);
  try {
    const product = await client.callTool({ name: "create_product", arguments: { requestId: "auth-lc-product", name: "Authenticated lifecycle" } });
    assert.ok(!product.isError, JSON.stringify(product));
    const productId = (product.structuredContent as { result: { id: string } }).result.id;
    const area = await client.callTool({ name: "create_product_area", arguments: { productId, requestId: "auth-lc-area", name: "Source" } });
    assert.ok(!area.isError, JSON.stringify(area));
    await checkRetrievalTools(client);
    await checkLifecycleTools(client, productId, (area.structuredContent as { result: { id: string } }).result.id);
  } finally { await client.close(); await server.close(); }
}, true);
console.log("Local and hosted-discovery tool registration, real HTTP UI/MCP parity and structured conflicts passed");
