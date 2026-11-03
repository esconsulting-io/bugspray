import { jsonRequest } from "../apps/server/src/self-check-utils.js";
import assert from "node:assert/strict";
import path from "node:path";
import { readFile, writeFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { videoFixture } from "../apps/server/src/catalog-video-self-check.js";
import { seedVideoFinding } from "../apps/server/src/catalog-video-preview-self-check-fixture.js";
import { createCandidateInventoryImports } from "../apps/server/src/suite-inventory-import.js";
import { createSqliteSuiteRegistryStore } from "../apps/server/src/suite-registry-sqlite.js";
import type * as Catalog from "../apps/shared/catalog.js";

const base = process.argv[2] || "http://127.0.0.1:3784";
assert.ok(["localhost", "127.0.0.1"].includes(new URL(base).hostname));
const directory = path.resolve(import.meta.dirname, "../data/syn-1330-preview");
async function api<T>(route: string, method = "GET", body?: unknown): Promise<T> {
  const response = await fetch(`${base}/api${route}`, body === undefined ? { method } : jsonRequest(method, body));
  if (!response.ok) throw new Error(`${method} ${route}: ${response.status} ${await response.text()}`);
  return await response.json() as T;
}
const p = (await api<Catalog.CatalogMutation>("/products", "POST", { name: "Synthetic video history review", requestId: "vh-preview-p" })).result.id;
const a = (await api<Catalog.CatalogMutation>(`/products/${p}/areas`, "POST", { name: "Saved views", requestId: "vh-preview-a" })).result.id;
const workflows: string[] = [], reviews: Record<string, string> = {};
for (const [i, name] of ["Versioned reference walkthrough", "Detached reference example"].entries()) {
  const w = (await api<Catalog.CatalogMutation>(`/product-areas/${a}/workflows`, "POST", { name, behavior: "Save and reopen a synthetic filtered records view.", expectedResult: "The saved filters are restored.", requestId: `vh-preview-w${i}` })).result.id;
  workflows.push(w);
  const attached = await api<Catalog.CatalogMutation>(`/product-workflows/${w}/videos`, "POST", { requestId: `vh-preview-attach${i}`, expectedVersion: 1, title: "Original synthetic MP4", note: "Original metadata retained with this saved version. Generated color frames only; no execution claim.", capturedAt: "2026-11-03T10:00:00Z", captureContext: "Synthetic local preview v1", video: await videoFixture() });
  const historical = await api<Catalog.WorkflowDefinitionDetail>(`/product-workflows/${w}/definitions/${attached.result.definitionId}`);
  const artifact = historical.videos[0].artifactId;
  if (i === 0) {
    await api(`/product-workflows/${w}`, "PATCH", { requestId: "vh-preview-text", expectedVersion: 2, expectedResult: "The saved filters and sort order are restored. The earlier clip illustrates the previous expectations." });
    await api(`/product-workflows/${w}/videos/${artifact}`, "PATCH", { requestId: "vh-preview-metadata", expectedVersion: 3, title: "Revised synthetic metadata", note: "New metadata saved separately. The original notes remain in saved version 2." });
    await api(`/product-workflows/${w}/videos/${artifact}/replace`, "POST", { requestId: "vh-preview-replace", expectedVersion: 4, title: "Current synthetic WebM replacement", note: "Replaced only the current association; earlier MP4 and notes remain available.", video: await videoFixture("webm") });
    reviews.current = `${base}/products/${p}/workflows/${w}`;
    reviews.original = `${reviews.current}?definitionId=${attached.result.definitionId}`;
  } else {
    await api(`/product-workflows/${w}/videos/${artifact}`, "DELETE", { requestId: "vh-preview-detach", expectedVersion: 2 });
    reviews.detached = `${base}/products/${p}/workflows/${w}`;
    reviews.detachedHistory = `${reviews.detached}?definitionId=${attached.result.definitionId}`;
  }
}
const db = new DatabaseSync(path.join(directory, "qa.sqlite"));
try {
  db.exec("UPDATE settings SET github_installation_id=123,github_repository_id=456,github_repository='example/synthetic-app' WHERE id=1");
  const manifest = JSON.parse(await readFile(new URL("../docs/examples/suite-manifest.v1.json", import.meta.url), "utf8"));
  manifest.productId = p; manifest.suites.forEach((s: { workflowIds: string[] }) => { s.workflowIds = workflows; });
  const candidate = "a".repeat(40);
  const imports = createCandidateInventoryImports({ store: createSqliteSuiteRegistryStore(db), config: { workspaceId: "synthetic-video-history", productId: p }, provider: async () => ({ getPullRequestHead: async () => ({ headSha: candidate }), readManifest: async () => ({ status: "found", text: JSON.stringify(manifest) }) }) });
  await imports.onEvent({ action: "opened", installationId: 123, repositoryId: 456, repository: manifest.repository, pullRequestNumber: 17, pullRequestUrl: "https://github.com/example/synthetic-app/pull/17", headSha: candidate, trigger: "ignored", reason: null, triggerSource: null, triggeredBy: null }, "pull_request");
  reviews.suites = `${base}/suite-inventory?candidate=${candidate}&pr=17`;
} finally { db.close(); }
reviews.finding = `${base}/findings/${await seedVideoFinding(base, directory)}`;
await writeFile(path.join(directory, "review.json"), JSON.stringify({ productId: p, workflows, ...reviews }, null, 2));
console.log(JSON.stringify({ productId: p, ...reviews }, null, 2));
console.log("Restart this isolated preview with BUGSPRAY_TENANT_ID=synthetic-video-history and BUGSPRAY_SUITE_PRODUCT_ID above. Synthetic records only; no CI or workflow execution.");
