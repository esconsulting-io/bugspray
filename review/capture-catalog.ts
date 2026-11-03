import { chromium, expect } from "@playwright/test";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

// Evidence capture only. Seed scripts create real records; this script never submits mutations.
const base = process.argv[2] || "http://127.0.0.1:3764";
if (!["127.0.0.1", "localhost"].includes(new URL(base).hostname)) throw new Error("Local preview only");
const out = process.argv[3] || "/Users/tobi/Documents/Code/syncly/survey-output/catalog-redesign-qa/integrated";
const seed = JSON.parse(await readFile("/tmp/catalog-redesign-seed-lifecycle.json", "utf8"));
const workflowFixture = (url: URL) => url.pathname === `/api/product-workflows/${seed.ids.moved}`;
await mkdir(out, { recursive: true });
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, reducedMotion: "reduce" });
const evidence: object[] = [];
const local = (url: string) => `${base}${new URL(url).pathname}${new URL(url).search}`;
async function shot(name: string) {
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: path.join(out, `${name}.png`), animations: "disabled" });
  const boxes = await page.evaluate(() => Object.fromEntries([".catalog-sidebar", ".catalog-nav-item", ".catalog-topbar", ".catalog-page-heading", ".catalog-products-table", ".catalog-row-header", ".workflow-heading", ".workflow-grid", ".workflow-history-rail", ".suite-binding", ".suite-snapshot-columns", ".suite-declared-row", "[role=dialog]"].flatMap(selector => {
    const el = document.querySelector(selector); if (!el) return [];
    const s = getComputedStyle(el); return [[selector, { ...el.getBoundingClientRect().toJSON(), fontFamily: s.fontFamily, fontSize: s.fontSize, lineHeight: s.lineHeight, background: s.backgroundColor }]];
  })));
  evidence.push({ name, url: page.url(), boxes });
}
async function go(url: string) { await page.goto(url); await page.waitForLoadState("networkidle"); }
async function close() { await page.getByRole("button", { name: "Cancel", exact: true }).click(); await expect(page.getByRole("dialog")).toHaveCount(0); }
try {
  await go(`${base}/products`); await shot("01-products-real");
  // Equivalent illustrative content for Paper comparison, confined to this read-only browser.
  await page.route("**/api/products", async route => {
    const response = await route.fetch(); const data = await response.json();
    const rows = [
      ["Syncly", "Customer intelligence, connected across your team.", 8, 34, "2026-11-03"],
      ["Bugspray", "The quality workspace for products that keep improving.", 5, 18, "2026-11-02"],
      ["Agentflow", "Build, configure, and run conversational agents.", 4, 12, "2026-10-30"]
    ];
    await route.fulfill({ response, json: { ...data, items: rows.map(([name, description, areaCount, workflowCount, date], i) => ({ ...data.items[i], name, description, areaCount, workflowCount, updatedAt: `${date}T12:00:00Z` })), nextCursor: null } });
  });
  await page.reload(); await page.waitForLoadState("networkidle"); await shot("01-products-equivalent");
  await page.getByRole("button", { name: "New product", exact: true }).click(); await shot("06-new-product"); await close();
  await page.getByRole("button", { name: "New product", exact: true }).click();
  await page.getByRole("textbox", { name: "Product name", exact: true }).fill("Syncly Mobile");
  await page.getByRole("textbox", { name: /^Description/ }).fill("Customer intelligence for teams on the move.");
  await page.getByRole("textbox", { name: "Product name", exact: true }).focus();
  await shot("06-new-product-equivalent"); await close(); await page.unroute("**/api/products");
  await go(local(seed.productUrl)); await shot("02-product-areas");
  await page.getByRole("button", { name: "New area", exact: true }).click(); await shot("07-new-area"); await close();
  await page.getByRole("button", { name: "Edit product", exact: true }).click(); await shot("edit-product"); await close();
  await go(`${base}/products/${seed.ids.product}/areas/${seed.ids.records}`); await shot("03-area-workflows");
  await page.getByRole("button", { name: "New workflow", exact: true }).click(); await shot("08-new-workflow"); await close();
  await go(local(seed.copiedBeforeMoveUrl)); await shot("04-workflow-current");
  await page.getByRole("button", { name: "Edit workflow", exact: true }).click(); await shot("09-edit-workflow"); await close();
  for (const [label, name] of [["Move workflow", "13-move-workflow"], ["Archive workflow", "archive-workflow"]]) {
    await page.getByRole("button", { name: /^Actions for / }).click(); await page.getByRole("option", { name: label, exact: true }).click(); await shot(name); await close();
  }
  await page.route(workflowFixture, async route => {
    const response = await route.fetch(); const data = await response.json();
    await route.fulfill({ response, json: { ...data, name: "Restore a saved view", productName: "Syncly", areaName: "Records", areaId: seed.ids.records, definition: { ...data.definition, name: "Restore a saved view" } } });
  });
  await page.route(`**/api/products/${seed.ids.product}/areas*`, async route => {
    const response = await route.fetch(); const data = await response.json();
    await route.fulfill({ response, json: { ...data, items: data.items.map((item: { id: string }) => ({ ...item, name: item.id === seed.ids.records ? "Records" : "Journeys" })) } });
  });
  await go(local(seed.copiedBeforeMoveUrl));
  await page.getByRole("button", { name: "Actions for Restore a saved view", exact: true }).click();
  await page.getByRole("option", { name: "Move workflow", exact: true }).click();
  await page.getByRole("button", { name: "Destination area", exact: true }).click();
  await page.getByRole("option", { name: "Journeys", exact: true }).click();
  await shot("13-move-equivalent"); await close();
  await page.unroute(workflowFixture); await page.unroute(`**/api/products/${seed.ids.product}/areas*`);
  await go(local(seed.historicalUrl)); await shot("05-workflow-historical");
  await go(local(seed.restoreConflictUrl)); await page.getByRole("button", { name: /^Actions for / }).click(); await page.getByRole("option", { name: "Restore workflow", exact: true }).click(); await shot("restore-workflow"); await close();
  await go(`${base}/products/${seed.ids.product}?query=missing-literal`); await shot("16-filtered-empty");
  await go(`${base}/products?includeArchived=true`); await shot("15-include-archived");
  await go(`${base}/suite-inventory`); await shot("17-snapshots");
  await page.getByRole("button", { name: "How test suites connect" }).click(); await shot("25-suite-explainer"); await page.keyboard.press("Escape");
  await go(`${base}/suite-inventory?candidate=${"b".repeat(40)}&pr=7&repository=example%2Fsynthetic-app`); await shot("18-candidate");
  await page.locator(".suite-declared-row").first().click(); await shot("19-declaration"); await page.keyboard.press("Escape");
  for (const [route, name] of [["/findings", "legacy-findings"], ["/pr-runs/missing-synthetic-review", "legacy-pr-missing"], ["/sessions", "legacy-sessions"], ["/settings", "legacy-settings"]]) { await go(`${base}${route}`); await shot(name); }
  await page.setViewportSize({ width: 390, height: 844 });
  for (const [url, name] of [[`${base}/products`, "narrow-products"], [local(seed.copiedBeforeMoveUrl), "narrow-workflow"], [`${base}/suite-inventory`, "narrow-suites"]]) {
    await go(url); await shot(name); if (!(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))) throw new Error(`${name} overflows`);
  }
} finally { await writeFile(path.join(out, "measurements.json"), JSON.stringify(evidence, null, 2)); await browser.close(); }
