import assert from "node:assert/strict";
import path from "node:path";
import type { CatalogMutation, WorkflowDetail } from "../apps/shared/catalog.js";
import { videoFixture } from "../apps/server/src/catalog-video-self-check.js";
import { seedVideoFinding } from "../apps/server/src/catalog-video-preview-self-check-fixture.js";

const [base, directory] = process.argv.slice(2);
assert.ok(base && ["localhost", "127.0.0.1"].includes(new URL(base).hostname), "Supply the isolated localhost preview URL.");
assert.equal(path.resolve(directory), path.resolve(import.meta.dirname, "../data/syn-1328-preview"), "Use this task's synthetic preview directory.");
async function api<T>(route: string, method = "GET", body?: unknown): Promise<T> {
  const response = await fetch(`${base}/api${route}`, { method, headers: { "Content-Type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
  assert.ok(response.ok, await response.clone().text()); return response.json() as Promise<T>;
}
const product = await api<CatalogMutation>("/products", "POST", { requestId: "preview-product", name: "Synthetic reference-video review" });
const area = await api<CatalogMutation>(`/products/${product.result.id}/areas`, "POST", { requestId: "preview-area", name: "Walkthrough examples" });
for (const [index, name] of ["Minimal workflow without video", "Workflow with reference clip", "Earlier illustrated expectations"].entries()) {
  const workflow = await api<CatalogMutation>(`/product-areas/${area.result.id}/workflows`, "POST", { requestId: `preview-workflow-${index}`, name, behavior: "Open the synthetic saved view.", expectedResult: "The synthetic view is visible." });
  if (index) {
    const detail = await api<WorkflowDetail>(`/product-workflows/${workflow.result.id}`);
    if (!detail.definition.videos.length) await api(`/product-workflows/${workflow.result.id}/videos`, "POST", { requestId: `preview-video-${index}`, expectedVersion: detail.version, title: index === 1 ? "Synthetic MP4 walkthrough" : "Synthetic WebM walkthrough of earlier expectations", note: "Generated color frames for review. No customer content or test result.", video: await videoFixture(index === 1 ? "mp4" : "webm"), capturedAt: "2026-11-03T09:00:00Z", captureContext: "Synthetic local review fixture" });
    if (index === 2) {
      const current = await api<WorkflowDetail>(`/product-workflows/${workflow.result.id}`);
      await api(`/product-workflows/${workflow.result.id}`, "PATCH", { requestId: "preview-text-edit", expectedVersion: current.version, expectedResult: "The synthetic view restores the chosen sort order. The earlier clip illustrates the original saved expectations." });
    }
  }
  console.log(`${name}: ${workflow.result.url}`);
}
console.log(`Synthetic finding player: ${base}/findings/${await seedVideoFinding(base, directory)}`);
