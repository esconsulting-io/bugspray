import { checkVideoHistoryAdapter, checkVideoHistoryTools } from "./catalog-video-history-adapter-self-check.js";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { withCatalogServer } from "./catalog-api-self-check.js";
import { jsonRequest } from "./self-check-utils.js";
import { videoFixture } from "./catalog-video-self-check.js";
import { createBugsprayMcpServer } from "./mcp.js";
import type { CatalogMutation, WorkflowDetail } from "../../shared/catalog.js";
import type { ExactDefinitionBatch } from "../../shared/catalog-retrieval.js";
import type { WorkflowVideo } from "../../shared/catalog-videos.js";

export async function checkVideoApi(base: string) {
  async function api<T>(path: string, method = "GET", body?: unknown): Promise<T> {
    const response = await fetch(`${base}/api${path}`, body ? jsonRequest(method, body) : { method });
    assert.ok(response.ok, `${response.status} ${await response.clone().text()}`); return response.json() as Promise<T>;
  }
  await checkVideoHistoryAdapter((path, init) => api(path, init?.method, init?.body ? JSON.parse(String(init.body)) : undefined));
  const p = (await api<CatalogMutation>("/products", "POST", { requestId: "video-api-p", name: "Video API" })).result.id;
  const a = (await api<CatalogMutation>(`/products/${p}/areas`, "POST", { requestId: "video-api-a", name: "References" })).result.id;
  const w = (await api<CatalogMutation>(`/product-areas/${a}/workflows`, "POST", { requestId: "video-api-w", name: "Video API workflow", behavior: "Read", expectedResult: "Visible" })).result.id;
  const video = await videoFixture();
  const oversized = await fetch(`${base}/api/product-workflows/${w}/videos`, { method: "POST", headers: { "Content-Type": "application/json" }, body: " ".repeat(40 * 1024 * 1024) + "{}" });
  assert.equal(oversized.status, 413); assert.equal((await oversized.json() as { code: string }).code, "request_too_large");

  // Exercise the route-specific parser above 3 MiB; preserve a valid container at its start.
  const padded = Buffer.concat([Buffer.from(video.dataBase64, "base64"), Buffer.alloc(3 * 1024 * 1024)]).toString("base64");
  const input = { requestId: "video-api-attach", expectedVersion: 1, title: "Large enough for parser exception", video: { ...video, dataBase64: padded } };
  const attached = await api<CatalogMutation>(`/product-workflows/${w}/videos`, "POST", input); assert.equal(attached.result.version, 2);
  assert.equal((await api<CatalogMutation>(`/product-workflows/${w}/videos`, "POST", input)).replayed, true);
  const listed = await api<{ items: WorkflowVideo[] }>(`/product-workflows/${w}/videos`); assert.equal(listed.items.length, 1);
  const artifact = listed.items[0];
  assert.doesNotMatch(JSON.stringify(listed), /storage_key|storagePath|object_key|dataBase64/);
  const url = `${base}${artifact.url}`;
  const full = await fetch(url); assert.equal(full.status, 200); assert.equal((await full.arrayBuffer()).byteLength, Buffer.from(padded, "base64").length);
  const range = await fetch(url, { headers: { Range: "bytes=0-15" } }); assert.equal(range.status, 206); assert.equal((await range.arrayBuffer()).byteLength, 16);
  const head = await fetch(url, { method: "HEAD" }); assert.equal(head.status, 200); assert.equal((await head.arrayBuffer()).byteLength, 0);
  const server = createBugsprayMcpServer({ apiBaseUrl: base, apiToken: "", authenticatedDiscovery: false, artifactMode: "inline" });
  const client = new Client({ name: "video-check", version: "1" }), [one, two] = InMemoryTransport.createLinkedPair();
  await server.connect(two); await client.connect(one);
  try {
    await checkVideoHistoryTools(client);
    const tools = await client.listTools();
    for (const name of ["attach_workflow_video", "list_workflow_videos", "get_workflow_video_download"]) assert.ok(tools.tools.some(t => t.name === name));
    const mcp = await client.callTool({ name: "attach_workflow_video", arguments: { workflowId: w, requestId: "video-api-mcp", expectedVersion: 2, title: "MCP WebM", video: await videoFixture("webm") } });
    assert.ok(!mcp.isError, JSON.stringify(mcp));
    const metadata = await client.callTool({ name: "list_workflow_videos", arguments: { workflowId: w } });
    assert.equal((metadata.structuredContent as { items: WorkflowVideo[] }).items.length, 2);
    const download = await client.callTool({ name: "get_workflow_video_download", arguments: { workflowId: w, artifactId: artifact.artifactId } }); assert.ok(!download.isError, JSON.stringify(download));
    const signed = (download.structuredContent as { downloadUrl: string }).downloadUrl;
    assert.match(signed, /signature=/); assert.equal((await fetch(signed)).status, 200);
    const denied = await client.callTool({ name: "get_workflow_video_download", arguments: { workflowId: w, artifactId: "arbitrary-finding-artifact" } }); assert.equal(denied.isError, true);
  } finally { await client.close(); await server.close(); }
  const exact = await api<ExactDefinitionBatch>("/product-workflows/resolve-definitions", "POST", { productId: p, references: [{ workflowId: w, definitionId: attached.result.definitionId }] });
  assert.ok("definition" in exact.items[0]);
  assert.deepEqual(exact.items[0].definition.videos, [artifact], "HTTP batch returns the earlier one-clip version after MCP adds a later clip");
  assert.equal((await api<WorkflowDetail>(`/product-workflows/${w}`)).definition.videos.length, 2);
  const bad = await fetch(`${base}/api/product-workflows/${w}/videos`, jsonRequest("POST", { ...input, requestId: "invalid", expectedVersion: 3, video: { ...video, mimeType: "text/plain" } })); assert.equal(bad.status, 415);
  const untouched = await api<WorkflowDetail>(`/product-workflows/${w}`); assert.equal(untouched.definition.behavior, "Read");
  return { productId: p, workflowId: w, artifact };
}
if (import.meta.url === `file://${process.argv[1]}`) {
  await withCatalogServer(async base => { await checkVideoApi(base); });
  console.log("Catalog video REST/MCP, parser exception, signed download, range and HEAD passed");
}
