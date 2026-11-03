import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { chromium, expect } from "@playwright/test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createBugsprayMcpServer } from "../../server/src/mcp.js";
import { checkHistoryBrowser } from "./catalog-history-browser-check.js";

const base = process.env.CATALOG_PREVIEW_URL ?? "http://127.0.0.1:3761";
assert.equal(new URL(base).hostname, "127.0.0.1", "Only run this check against the isolated local preview.");
const output = process.env.CATALOG_QA_OUTPUT ?? "/tmp/bugspray-catalog-workflow-qa";
await mkdir(output, { recursive: true });
for (const path of ["/api/settings", "/api/findings", "/products"]) assert.equal((await fetch(`${base}${path}`)).status, 200);
async function mutate(path: string, body: unknown, method = "POST") {
  const r = await fetch(`${base}/api${path}`, { method, headers: { "Content-Type": "application/json", Origin: base }, body: JSON.stringify(body) });
  assert.ok(r.ok, await r.clone().text()); return (await r.json() as { result: { id: string; definitionId: string; version: number } }).result;
}
const stamp = Date.now();
const product = await mutate("/products", { requestId: `visual-product-${stamp}`, name: `Illustrative Records ${stamp}`, description: "Synthetic review data. No customer data." });
const area = await mutate(`/products/${product.id}/areas`, { requestId: `visual-area-${stamp}`, name: "Records" });
const content = { name: "Restore a saved view", behavior: "When someone opens a saved view, Records restores the filters and sort order that were saved with that view.", expectedResult: "The record list matches the saved filters and sort order. The selected view remains active after a page refresh.", prerequisites: "A signed-in team member with access to Records and an existing saved view.", steps: ["Open Records and select an existing saved view.", "Change to another view, then reopen the original.", "Refresh the page and verify the filters and sort order."] };
const saved = await mutate(`/product-areas/${area.id}/workflows`, { ...content, behavior: "When someone opens a saved view, Records restores the filters that were saved with that view.", requestId: `visual-workflow-${stamp}` });
let current = saved;
for (let n = 2; n <= 3; n++) current = await mutate(`/product-workflows/${saved.id}`, { ...content, ...(n === 2 ? { expectedResult: "The record list matches the saved filters." } : {}), expectedVersion: current.version, requestId: `visual-update-${stamp}-${n}` }, "PATCH");
const url = `${base}/products/${product.id}/workflows/${saved.id}`;
const browser = await chromium.launch();
const server = createBugsprayMcpServer({ apiBaseUrl: base, apiToken: "", authenticatedDiscovery: false });
const client = new Client({ name: "workflow-visual-review", version: "1.0" });
const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
await server.connect(serverTransport); await client.connect(clientTransport);
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, permissions: ["clipboard-read", "clipboard-write"] });
  const page = await context.newPage();
  await page.goto(url);
  await expect(page.getByRole("heading", { name: content.name, exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Saved version 3 · Current", exact: true })).toBeVisible();
  const measured = await page.evaluate(() => Object.fromEntries([".catalog-sidebar", ".catalog-topbar", ".workflow-heading", ".workflow-behavior", ".workflow-expected", ".workflow-prerequisites", ".workflow-steps", ".workflow-history-rail", ".workflow-references"].map(selector => { const el = document.querySelector(selector)!; const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return [selector, { x: r.x, y: r.y, width: r.width, height: r.height, fontFamily: s.fontFamily, fontSize: s.fontSize, lineHeight: s.lineHeight }]; })));
  await writeFile(`${output}/measurements.json`, JSON.stringify(measured, null, 2));
  assert.equal(measured[".catalog-sidebar"].width, 224); assert.equal(measured[".catalog-topbar"].height, 72);
  assert.equal(measured[".workflow-behavior"].x, 272); assert.equal(measured[".workflow-behavior"].width, 744);
  assert.equal(measured[".workflow-history-rail"].x, 1080); assert.equal(measured[".workflow-history-rail"].width, 312);
  // Paper source: 04 computed styles for header, reading sections and right rail.
  for (const [selector, y] of Object.entries({ ".workflow-heading": 116, ".workflow-behavior": 292, ".workflow-expected": 420, ".workflow-prerequisites": 558, ".workflow-steps": 655, ".workflow-history-rail": 292, ".workflow-references": 704 })) assert.equal(measured[selector].y, y, selector);
  await page.screenshot({ path: `${output}/04-current.png`, animations: "disabled" });
  await page.getByRole("button", { name: "Edit workflow", exact: true }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  const dialogMeasured = await page.getByRole("dialog").evaluate(el => Object.fromEntries(["", "input", ".workflow-textarea textarea", ".workflow-prerequisite-input textarea", ".workflow-form-step textarea", ".afui-modal__footer"].map(selector => { const r = (selector ? el.querySelector(selector)! : el).getBoundingClientRect(); return [selector || "dialog", { x: r.x, y: r.y, width: r.width, height: r.height }]; })));
  await writeFile(`${output}/dialog-measurements.json`, JSON.stringify(dialogMeasured, null, 2));
  assert.deepEqual(dialogMeasured.dialog, { x: 290, y: 60, width: 860, height: 780 });
  assert.equal(dialogMeasured.input.height, 42); assert.equal(dialogMeasured[".workflow-textarea textarea"].height, 122);
  assert.equal(dialogMeasured[".workflow-prerequisite-input textarea"].height, 64); assert.equal(dialogMeasured[".workflow-form-step textarea"].height, 38);
  await page.screenshot({ path: `${output}/09-edit.png`, animations: "disabled" });
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  const historyPath = `**/api/product-workflows/${saved.id}/definitions?*`;
  const definitions = await fetch(`${base}/api/product-workflows/${saved.id}/definitions`).then(r => r.json()) as { items: Array<{ id: string; sequence: number }>; nextCursor: string | null };
  await page.route(historyPath, async route => {
    const older = new URL(route.request().url()).searchParams.get("cursor") === "visual-page-two";
    await route.fulfill({ json: { ...definitions, items: definitions.items.filter(d => older ? d.sequence === 1 : d.sequence > 1), nextCursor: older ? null : "visual-page-two" } });
  });
  await page.goto(`${url}?context=review`);
  await page.getByRole("button", { name: "Older saved versions", exact: true }).click();
  await page.getByRole("button", { name: "Saved version 1", exact: true }).click();
  assert.equal(new URL(page.url()).searchParams.get("context"), "review");
  await page.unroute(historyPath);
  await expect(page.getByText("Read-only saved version. Earlier expectations stay unchanged.")).toBeVisible();
  await page.screenshot({ path: `${output}/05-historical.png`, animations: "disabled" });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: `${output}/workflow-narrow.png`, animations: "disabled", fullPage: true });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  await page.setViewportSize({ width: 1440, height: 900 });
  await checkHistoryBrowser(page, client, base, product.id, area.id, output);
  await writeFile(`${output}/preview.json`, JSON.stringify({ url, productId: product.id, areaId: area.id, workflowId: saved.id, currentDefinitionId: current.definitionId, firstDefinitionId: saved.definitionId }, null, 2));
  console.log(JSON.stringify({ url, output, measured }, null, 2));
} finally { await client.close(); await server.close(); await browser.close(); }
