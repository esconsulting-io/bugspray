import assert from "node:assert/strict";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { videoFixture } from "./catalog-video-self-check.js";
import type { CatalogMutation, WorkflowDetail, WorkflowDefinitionDetail } from "../../shared/catalog.js";

export async function checkVideoHistoryAdapter(api: (path: string, init?: RequestInit) => Promise<unknown>, prefix = "vh-api") {
  const write = (path: string, method: string, body: unknown) => api(path, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }) as Promise<CatalogMutation>;
  const p = (await write("/products", "POST", { requestId: `${prefix}-p`, name: prefix })).result.id;
  const a = (await write(`/products/${p}/areas`, "POST", { requestId: `${prefix}-a`, name: "Records" })).result.id;
  const w = (await write(`/product-areas/${a}/workflows`, "POST", { requestId: `${prefix}-w`, name: "Reference history", behavior: "Read", expectedResult: "Visible" })).result.id;
  const route = `/product-workflows/${w}/videos`;
  const attached = await write(route, "POST", { requestId: `${prefix}-attach`, expectedVersion: 1, title: "Original", note: "Original note", video: await videoFixture() });
  const current = await api(`/product-workflows/${w}`) as WorkflowDetail, artifact = current.definition.videos[0].artifactId;
  const metadata = { requestId: `${prefix}-metadata`, expectedVersion: 2, title: "Edited", illustratedDefinitionId: attached.result.definitionId };
  await write(`${route}/${artifact}`, "PATCH", metadata);
  assert.equal((await write(`${route}/${artifact}`, "PATCH", metadata)).replayed, true);
  const webm = await videoFixture("webm");
  const replacement = { requestId: `${prefix}-replace`, expectedVersion: 3, title: "Replacement", video: { ...webm, dataBase64: Buffer.concat([Buffer.from(webm.dataBase64, "base64"), Buffer.alloc(3 * 1024 * 1024)]).toString("base64") } };
  const replaced = await write(`${route}/${artifact}/replace`, "POST", replacement);
  assert.equal((await write(`${route}/${artifact}/replace`, "POST", replacement)).replayed, true);
  const next = (await api(`/product-workflows/${w}`) as WorkflowDetail).definition.videos[0];
  const detach = { requestId: `${prefix}-detach`, expectedVersion: 4 };
  await write(`${route}/${next.artifactId}`, "DELETE", detach);
  assert.equal((await write(`${route}/${next.artifactId}`, "DELETE", detach)).replayed, true);
  assert.deepEqual((await api(`/product-workflows/${w}`) as WorkflowDetail).definition.videos, []);
  const old = await api(`/product-workflows/${w}/definitions/${attached.result.definitionId}`) as WorkflowDefinitionDetail;
  assert.equal(old.videos[0].artifactId, artifact); assert.equal(old.videos[0].title, "Original"); assert.equal(old.videos[0].note, "Original note");
  await api(`${route}/${artifact}/download`, { method: "POST", body: JSON.stringify({ definitionId: old.id }) });
  await api(`${route}/${next.artifactId}/download`, { method: "POST", body: JSON.stringify({ definitionId: replaced.result.definitionId }) });
  return { productId: p, workflowId: w, artifact, definitionId: old.id };
}
export async function checkVideoHistoryTools(client: Client) {
  const call = async (name: string, args: Record<string, unknown>) => { const r = await client.callTool({ name, arguments: args }); assert.ok(!r.isError, JSON.stringify(r)); return r.structuredContent as Record<string, any>; };
  const p = await call("create_product", { requestId: "vh-tool-p", name: "Video history tools" });
  const a = await call("create_product_area", { requestId: "vh-tool-a", productId: p.result.id, name: "Records" });
  const w = await call("create_product_workflow", { requestId: "vh-tool-w", areaId: a.result.id, name: "Media", behavior: "Read", expectedResult: "Visible" });
  const workflowId = w.result.id;
  const attached = await call("attach_workflow_video", { workflowId, requestId: "vh-tool-attach", expectedVersion: 1, title: "Before", video: await videoFixture() });
  const artifactId = (await call("list_workflow_videos", { workflowId })).items[0].artifactId;
  await call("update_workflow_video", { workflowId, artifactId, requestId: "vh-tool-edit", expectedVersion: 2, title: "Edited", note: "Changed" });
  const replaced = await call("replace_workflow_video", { workflowId, artifactId, requestId: "vh-tool-replace", expectedVersion: 3, title: "After", video: await videoFixture("webm") });
  const next = (await call("list_workflow_videos", { workflowId })).items[0].artifactId;
  const detach = { workflowId, artifactId: next, requestId: "vh-tool-detach", expectedVersion: 4 };
  await call("detach_workflow_video", detach); assert.equal((await call("detach_workflow_video", detach)).replayed, true);
  assert.deepEqual((await call("list_workflow_videos", { workflowId })).items, []);
  assert.equal((await call("list_workflow_videos", { workflowId, definitionId: attached.result.definitionId })).items[0].title, "Before");
  assert.equal((await call("list_workflow_videos", { workflowId, definitionId: replaced.result.definitionId })).items[0].title, "After");
}
