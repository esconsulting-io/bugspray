import assert from "node:assert/strict";
import type { CatalogMutation } from "../apps/shared/catalog.js";

// Additive, deterministic synthetic fixtures through the public catalog API only.
const base = process.argv[2];
assert.ok(base, "Supply the isolated localhost preview URL.");
assert.ok(["127.0.0.1", "localhost"].includes(new URL(base).hostname), "Seed only a local review preview.");
async function post(path: string, requestId: string, content: object) {
  const response = await fetch(`${base}/api${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ requestId: `syn1326-preview-${requestId}`, ...content }) });
  assert.ok(response.ok, `${path}: ${await response.clone().text()}`);
  return (await response.json() as CatalogMutation).result;
}
const p = await post("/products", "product", { name: "Lifecycle review · synthetic", description: "Archive and restore this product or Accounts. Independently retired workflows and areas must remain archived. Synthetic expectations only." });
const a = await post(`/products/${p.id}/areas`, "accounts", { name: "Accounts", description: "Two active workflows and one independently retired workflow. Archive then restore to see only the active workflows return." });
const w = await post(`/product-areas/${a.id}/workflows`, "view", { name: "Save and reopen a view", behavior: "Save the current record filters as a named view and reopen it.", expectedResult: "Reopening restores the saved filters." });
await fetch(`${base}/api/product-workflows/${w.id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ requestId: "syn1326-preview-view-edit", expectedVersion: 1, expectedResult: "Reopening restores the saved filters and sort order." }) }).then(async r => { assert.ok(r.ok, await r.clone().text()); });
await post(`/product-areas/${a.id}/workflows`, "open", { name: "Open account details", behavior: "Open an account from the list.", expectedResult: "The selected account details appear." });
const retired = await post(`/product-areas/${a.id}/workflows`, "retired", { name: "Retired invitation flow", behavior: "Legacy invitation flow.", expectedResult: "Saved for historical reference." });
await post(`/product-workflows/${retired.id}/archive`, "retire-workflow", { expectedVersion: 1 });
const oldArea = await post(`/products/${p.id}/areas`, "old-area", { name: "Legacy accounts", description: "Independently archived section; restore needs a replacement name because an active sibling reserves this name." });
await post(`/product-areas/${oldArea.id}/workflows`, "old-area-active", { name: "Legacy active expectation", behavior: "Open the legacy account.", expectedResult: "The old account appears." });
const oldRetired = await post(`/product-areas/${oldArea.id}/workflows`, "old-area-retired", { name: "Legacy retired expectation", behavior: "Old retired behavior.", expectedResult: "Retained history." });
await post(`/product-workflows/${oldRetired.id}/archive`, "old-area-retire-child", { expectedVersion: 1 });
await post(`/product-areas/${oldArea.id}/archive`, "archive-old-area", { expectedVersion: 1 });
await post(`/products/${p.id}/areas`, "area-collision", { name: "Legacy accounts", description: "Active replacement; do not overwrite on restore." });
const oldProduct = await post("/products", "old-product", { name: "Legacy application", description: "Archived product with a controlled name collision. Restore with a replacement name." });
const oldProductArea = await post(`/products/${oldProduct.id}/areas`, "old-product-area", { name: "Overview" });
await post(`/product-areas/${oldProductArea.id}/workflows`, "old-product-active", { name: "Legacy overview", behavior: "Open overview.", expectedResult: "Overview appears." });
const oldProductRetired = await post(`/product-areas/${oldProductArea.id}/workflows`, "old-product-retired", { name: "Retired overview", behavior: "Old overview.", expectedResult: "Retained history." });
await post(`/product-workflows/${oldProductRetired.id}/archive`, "old-product-retire-child", { expectedVersion: 1 });
await post(`/products/${oldProduct.id}/archive`, "archive-old-product", { expectedVersion: 1 });
await post("/products", "product-collision", { name: "Legacy application", description: "Active replacement; original remains separately archived." });
console.log(JSON.stringify({ product: p.url, area: a.url, workflow: w.url, historicalDefinition: `${w.url}?definitionId=${w.definitionId}`, retiredWorkflow: retired.url, areaRestoreConflict: oldArea.url, productRestoreConflict: oldProduct.url }, null, 2));
