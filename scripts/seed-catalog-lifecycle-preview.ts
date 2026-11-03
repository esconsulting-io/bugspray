import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createBugsprayMcpServer } from "../apps/server/src/mcp.js";
import type { CatalogMutation, WorkflowDefinitionDetail } from "../apps/shared/catalog.js";

// Only use a fresh isolated review instance; all content here is synthetic.
const base = process.argv[2];
if (!base || !["127.0.0.1", "localhost"].includes(new URL(base).hostname)) throw new Error("Supply the isolated localhost preview URL.");
const server = createBugsprayMcpServer({ apiBaseUrl: base, apiToken: "", authenticatedDiscovery: false });
const client = new Client({ name: "lifecycle-preview-seed", version: "1.0" });
const [a, b] = InMemoryTransport.createLinkedPair();
await server.connect(b); await client.connect(a);
const ids: Record<string, string> = {};
try {
  async function tool(name: string, input: Record<string, unknown>) {
    const response = await client.callTool({ name, arguments: input });
    assert.ok(!response.isError, JSON.stringify(response));
    return response.structuredContent as CatalogMutation;
  }
  ids.product = (await tool("create_product", { requestId: "preview-product", name: "Lifecycle review — synthetic", description: "SYN-1325 review fixtures. Intended behavior examples only; no QA results or real user data." })).result.id;
  for (const [key, name] of [["records", "Records"], ["settings", "Workspace settings"]]) ids[key] = (await tool("create_product_area", { productId: ids.product, requestId: `preview-${key}`, name })).result.id;
  ids.otherProduct = (await tool("create_product", { requestId: "preview-other-product", name: "Separate product — synthetic" })).result.id;
  ids.otherArea = (await tool("create_product_area", { productId: ids.otherProduct, requestId: "preview-other-area", name: "Other product area" })).result.id;
  const create = (areaId: string, requestId: string, name: string) => tool("create_product_workflow", { areaId, requestId, name, behavior: "A user saves filters as a named view and reopens it after reload.", expectedResult: "The saved filters reappear." });
  const moved = await create(ids.records, "preview-moved", "Save and reopen a filtered view");
  ids.moved = moved.result.id; ids.firstDefinition = moved.result.definitionId!;
  await tool("update_product_workflow", { workflowId: ids.moved, requestId: "preview-edit", expectedVersion: 1, expectedResult: "The saved filters and sort order reappear." });
  await tool("move_product_workflow", { workflowId: ids.moved, requestId: "preview-move", expectedVersion: 2, areaId: ids.settings });
  await tool("archive_product_workflow", { workflowId: ids.moved, requestId: "preview-archive-moved", expectedVersion: 3 });
  await tool("restore_product_workflow", { workflowId: ids.moved, requestId: "preview-restore-moved", expectedVersion: 4 });
  const archived = await create(ids.settings, "preview-retired", "Retired filter shortcut");
  ids.archived = archived.result.id;
  await tool("archive_product_workflow", { workflowId: ids.archived, requestId: "preview-archive-retired", expectedVersion: 1 });
  ids.collision = (await create(ids.settings, "preview-collision", "Retired filter shortcut")).result.id;
  ids.videoLess = (await create(ids.records, "preview-minimal", "Minimal workflow without video")).result.id;
  const historical = await client.callTool({ name: "get_workflow_definition", arguments: { workflowId: ids.moved, definitionId: ids.firstDefinition } });
  assert.equal((historical.structuredContent as WorkflowDefinitionDetail).expectedResult, "The saved filters reappear.");
  const link = (id: string) => `${base}/products/${ids.product}/workflows/${id}`;
  console.log(JSON.stringify({ ids, productUrl: `${base}/products/${ids.product}`, copiedBeforeMoveUrl: link(ids.moved), historicalUrl: `${link(ids.moved)}?definitionId=${ids.firstDefinition}`, restoreConflictUrl: link(ids.archived), videoLessUrl: link(ids.videoLess), note: "The moved workflow has two saved versions and was moved, archived and restored using MCP. The archived workflow collides with a distinct active sibling; restore with a replacement name." }, null, 2));
} finally { await client.close(); await server.close(); }
