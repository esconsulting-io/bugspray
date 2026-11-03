import { jsonRequest } from "../apps/server/src/self-check-utils.js";
import type { CatalogMutation } from "../apps/shared/catalog.js";

const target = new URL(process.argv[2] ?? "http://invalid");
if (target.protocol !== "http:" || !["localhost", "127.0.0.1"].includes(target.hostname)) throw new Error("Supply an isolated localhost preview URL.");
const base = target.origin;
async function post(route: string, key: string, body: object) {
  const response = await fetch(`${base}/api${route}`, jsonRequest("POST", { requestId: `syn1327-preview-${key}`, ...body }));
  if (!response.ok) throw new Error(`${route}: ${await response.text()}`);
  return (await response.json() as CatalogMutation).result;
}
const product = await post("/products", "p", { name: "Search review · synthetic", description: "47 active workflows across Accounts and Billing, plus independently and inherited archived records. Search café, 50%, underscore or O'Brien; try a no-match query and share its URL. Synthetic expectations only." });
const areas = [];
for (let i = 0; i < 23; i++) areas.push(await post(`/products/${product.id}/areas`, `a${i}`, { name: i === 0 ? "Accounts" : i === 1 ? "Billing" : i === 22 ? "Legacy" : `Section ${String(i).padStart(2, "0")}` }));
for (let i = 0; i < 47; i++) await post(`/product-areas/${areas[i % 2].id}/workflows`, `w${i}`, { name: `Review workflow ${String(Math.floor(i / 2)).padStart(2, "0")}`, behavior: "Open the ＣＡＦÉ  page and save literal 50%_O'Brien.", expectedResult: "The expected page is visible. This synthetic inventory does not record test outcomes." });
const own = await post(`/product-areas/${areas[0].id}/workflows`, "own", { name: "Archived café workflow", behavior: "Retired café 50%_O'Brien behavior", expectedResult: "Historical expectation retained." });
await post(`/product-workflows/${own.id}/archive`, "archive-own", { expectedVersion: 1 });
await post(`/product-areas/${areas[22].id}/workflows`, "inherited", { name: "Legacy café workflow", behavior: "Inherited inactive café behavior", expectedResult: "Retained for reference." });
await post(`/product-areas/${areas[22].id}/archive`, "archive-area", { expectedVersion: 1 });
console.log(JSON.stringify({ product: product.url, search: `${product.url}?query=caf%C3%A9`, area: `${product.url}?query=caf%C3%A9&areaId=${areas[1].id}`, archived: `${product.url}?includeArchived=true`, noMatches: `${product.url}?query=missing-literal`, archivedWorkflow: own.url }, null, 2));
