import assert from "node:assert/strict";
import { chromium, expect } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { withCatalogServer } from "../../server/src/catalog-api-self-check.js";
import { jsonRequest } from "../../server/src/self-check-utils.js";

// Setup: pnpm exec playwright install chromium
// This isolated regression harness creates only synthetic products and removes its own database.
const screenshots = process.env.CATALOG_QA_OUTPUT || path.join(tmpdir(), "bugspray-catalog-browser-qa");
await mkdir(screenshots, { recursive: true });
await withCatalogServer(async base => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await page.goto(`${base}/products`);
    await expect(page.getByText(/No products yet/)).toBeVisible();
    await page.screenshot({ animations: "disabled", path: path.join(screenshots, "products-empty.png") });
    await page.getByRole("button", { name: "New product", exact: true }).click();
    await page.getByRole("button", { name: "Save product", exact: true }).click();
    await expect(page.getByRole("textbox", { name: "Name", exact: true })).toBeFocused();
    await expect(page.getByText("Enter a name.", { exact: true })).toBeVisible();
    await page.screenshot({ animations: "disabled", path: path.join(screenshots, "products-validation.png") });
    await page.getByRole("textbox", { name: "Name", exact: true }).fill("Browser product");
    await page.getByRole("button", { name: "Save product", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Browser product", exact: true })).toBeVisible();
    const url = page.url(), id = new URL(url).pathname.split("/").at(-1)!;
    await page.reload();
    await expect(page.getByRole("heading", { name: "Browser product", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Edit product", exact: true }).click();
    await page.getByRole("textbox", { name: "Name", exact: true }).fill("My preserved draft");
    const concurrent = await fetch(`${base}/api/products/${id}`, jsonRequest("PATCH", { requestId: "concurrent-edit", expectedVersion: 1, name: "Concurrent edit" }));
    assert.equal(concurrent.status, 200);
    await page.getByRole("button", { name: "Save product", exact: true }).click();
    await expect(page.getByRole("alert")).toContainText("This product changed");
    await expect(page.getByRole("textbox", { name: "Name", exact: true })).toHaveValue("My preserved draft");
    await page.screenshot({ animations: "disabled", path: path.join(screenshots, "products-conflict.png") });
    await page.getByRole("button", { name: "Refresh saved product" }).click();
    await expect(page.getByText("Concurrent edit", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Save product", exact: true }).click();
    await expect(page.getByRole("heading", { name: "My preserved draft", exact: true })).toBeVisible();
    await page.screenshot({ animations: "disabled", path: path.join(screenshots, "products-detail.png") });
    await page.getByRole("link", { name: "Products", exact: true }).first().click();
    await expect(page.getByRole("heading", { name: "My preserved draft", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "New product", exact: true }).click();
    await page.getByRole("textbox", { name: "Name", exact: true }).fill("MY PRESERVED DRAFT");
    await page.getByRole("button", { name: "Save product", exact: true }).click();
    await expect(page.getByRole("alert").filter({ hasText: "already uses this name" })).toBeVisible();
    await expect(page.getByRole("textbox", { name: "Name", exact: true })).toHaveValue("MY PRESERVED DRAFT");
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    let interrupted = false;
    const requestIds: string[] = [];
    await page.route("**/api/products", async route => {
      if (route.request().method() !== "POST") return route.continue();
      requestIds.push(route.request().postDataJSON().requestId);
      if (interrupted) return route.continue();
      interrupted = true;
      await route.fetch(); // Persist the operation, but interrupt delivery of its successful response.
      await route.fulfill({ status: 503, json: { error: "Synthetic lost response" } });
    });
    await page.getByRole("button", { name: "New product", exact: true }).click();
    await page.getByRole("textbox", { name: "Name", exact: true }).fill("Retry product");
    await page.getByRole("button", { name: "Save product", exact: true }).click();
    await expect(page.getByRole("alert")).toContainText("Your draft is preserved");
    await page.screenshot({ animations: "disabled", path: path.join(screenshots, "products-save-error.png") });
    await page.getByRole("button", { name: "Save product", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Retry product", exact: true })).toBeVisible();
    assert.equal(requestIds.length, 2);
    assert.equal(requestIds[0], requestIds[1], "an ambiguous save retry reuses its request ID");
    await page.unroute("**/api/products");
    await page.getByRole("link", { name: "Products", exact: true }).first().click();
    // Capability rendering is a presentation seam; real role enforcement is checked by server tests.
    await page.route("**/api/products*", async route => {
      const response = await route.fetch();
      const data = await response.json();
      data.capabilities = { canCreateProduct: false, canUpdateProduct: false };
      await route.fulfill({ response, json: data });
    });
    await page.reload();
    await expect(page.getByText(/Your current access does not allow editing/)).toBeVisible();
    await expect(page.getByRole("button", { name: "New product", exact: true })).toHaveCount(0);
    await page.screenshot({ animations: "disabled", path: path.join(screenshots, "products-read-only.png") });
    await page.unroute("**/api/products*");
    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload();
    await expect(page.getByRole("heading", { name: "My preserved draft", exact: true })).toBeVisible();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    await page.screenshot({ animations: "disabled", path: path.join(screenshots, "products-narrow.png") });
    await page.goto(`${base}/products/missing`);
    await expect(page.getByRole("alert")).toContainText("Product not found");
    await page.getByRole("button", { name: "Retry", exact: true }).click();
    await expect(page.getByRole("alert")).toContainText("Product not found");
    await page.screenshot({ animations: "disabled", path: path.join(screenshots, "products-error.png") });
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    await page.route("**/api/products", async route => { await pending; await route.continue(); });
    await page.goto(`${base}/products`);
    await expect(page.getByRole("status", { name: "Loading products" })).toBeVisible();
    await page.screenshot({ animations: "disabled", path: path.join(screenshots, "products-loading.png") });
    release();
    await expect(page.getByRole("heading", { name: "Retry product", exact: true })).toBeVisible();
    await page.unroute("**/api/products");
  } finally { await browser.close(); }
}, false, true);
console.log("Catalog browser create/edit, conflict recovery, duplicate draft retention, read-only presentation, reload and narrow layout passed");
