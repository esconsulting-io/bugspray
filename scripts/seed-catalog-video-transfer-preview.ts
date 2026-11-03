import type { CatalogMutation, WorkflowDetail } from "../apps/shared/catalog.js";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { createTransferWorkflow } from "../apps/server/src/catalog-video-transfer-api-self-check.js";
import { largeVideoBytes } from "../apps/server/src/catalog-video-transfer-self-check.js";
import { prepareUpload, uploadStagedFiles } from "../apps/server/src/staged-upload-client.js";

const [base, directory] = process.argv.slice(2);
if (!base || !["localhost", "127.0.0.1"].includes(new URL(base).hostname)) {
  throw new Error("The resumable-video seed requires an isolated localhost preview URL.");
}
assert.equal(path.resolve(directory), path.resolve(import.meta.dirname, "../data/syn-1329-preview"), "Use this task's synthetic preview directory.");
async function api<T>(route: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${base}/api${route}`, init);
  assert.ok(response.ok, await response.clone().text());
  return response.json() as Promise<T>;
}
const json = (body: unknown): RequestInit => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const { workflowId, productId, url } = await createTransferWorkflow(base, "Synthetic resumable-video review");
const area = await api<CatalogMutation>(`/products/${productId}/areas`, json({ requestId: "transfer-preview-empty-area", name: "Optional references" }));
const empty = await api<CatalogMutation>(`/product-areas/${area.result.id}/workflows`, json({ requestId: "transfer-preview-empty", name: "Complete workflow without video", behavior: "Open the synthetic saved view.", expectedResult: "The synthetic view remains visible." }));
await mkdir(directory, { recursive: true });
const filename = path.join(directory, "synthetic-26MiB.mp4");
await writeFile(filename, await largeVideoBytes());
const [uploadId] = await uploadStagedFiles(api, [await prepareUpload("video", filename)], { catalogBasePath: `/product-workflows/${workflowId}/video-uploads`, requestId: "transfer-preview-init" });
const detail = await api<WorkflowDetail>(`/product-workflows/${workflowId}`);
if (!detail.definition.videos.length) await api(`/product-workflows/${workflowId}/videos`, json({ requestId: "transfer-preview-attach", expectedVersion: detail.version, uploadId, title: "Synthetic 26 MiB recording", note: "Generated color frames, transferred in 20 MiB + 6 MiB parts. No customer media or test outcome.", captureContext: "SYN-1329 isolated review" }));
console.log(JSON.stringify({ videoWorkflow: new URL(url, base).href, withoutVideo: new URL(empty.result.url, base).href, selectableFile: filename }, null, 2));
