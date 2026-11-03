import assert from "node:assert/strict";
import { expect, type Page } from "@playwright/test";
import type { CatalogMutation, WorkflowDetail } from "../../shared/catalog.js";

export async function checkAncestorBrowser(page: Page, base: string, screenshots: string) {
  async function post(path: string, body: object) { const r = await fetch(`${base}/api${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }); assert.ok(r.ok, await r.clone().text()); return await r.json() as CatalogMutation; }
  const p = (await post("/products", { requestId: "browser-an-p", name: "Lifecycle review" })).result.id;
  const a = (await post(`/products/${p}/areas`, { requestId: "browser-an-a", name: "Review section" })).result.id;
  const w = await post(`/product-areas/${a}/workflows`, { requestId: "browser-an-w", name: "Active expectation", behavior: "Open", expectedResult: "Visible" });
  const r = await post(`/product-areas/${a}/workflows`, { requestId: "browser-an-r", name: "Retired expectation", behavior: "Old", expectedResult: "Retained" });
  await post(`/product-workflows/${r.result.id}/archive`, { requestId: "browser-an-retire", expectedVersion: 1 });
  const productUrl = `${base}/products/${p}`, areaUrl = `${productUrl}/areas/${a}`, workflowUrl = `${productUrl}/workflows/${w.result.id}`;
  for (const entity of ["area", "product"] as const) {
    const url = entity === "area" ? areaUrl : productUrl;
    await page.goto(url);
    await page.getByRole("button", { name: entity === "area" ? "Actions for Review section" : "Actions for Lifecycle review", exact: true }).click();
    await page.getByRole("option", { name: `Archive ${entity}`, exact: true }).click();
    await expect(page.getByRole("dialog")).toContainText(/independently archived records stay archived/i);
    await page.screenshot({ animations: "disabled", path: `${screenshots}/${entity}-archive-impact.png` });
    await page.getByRole("dialog").getByRole("button", { name: `Archive ${entity}`, exact: true }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.getByRole("status").filter({ hasText: "individually archived" })).toBeVisible();
    await expect(page.getByRole("button", { name: entity === "area" ? "New workflow" : "New area", exact: true })).toHaveCount(0);
    await page.goto(workflowUrl);
    await expect(page.getByRole("status").filter({ hasText: "Hidden by archived" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Edit workflow", exact: true })).toHaveCount(0);
    await page.goto(`${workflowUrl}?definitionId=${w.result.definitionId}`);
    await expect(page.getByText("Visible", { exact: true })).toBeVisible();
    await page.screenshot({ animations: "disabled", path: `${screenshots}/${entity}-inherited-history.png` });
    if (entity === "product") {
      await page.goto(areaUrl);
      await expect(page.getByRole("status").filter({ hasText: "Hidden by archived product" })).toBeVisible();
      await expect(page.getByRole("button", { name: "Restore area", exact: true })).toHaveCount(0);
    }
    await page.goto(entity === "area" ? productUrl : `${base}/products`);
    await expect(page.getByRole("link", { name: entity === "area" ? "Review section" : "Lifecycle review", exact: true })).toHaveCount(0);
    await page.getByRole("checkbox", { name: "Include archived records", exact: true }).click();
    await expect(page.getByRole("checkbox", { name: "Include archived records", exact: true })).toBeChecked();
    await (entity === "area" ? page.getByRole("region", { name: "Product areas", exact: true }) : page).getByRole("link", { name: entity === "area" ? "Review section" : "Lifecycle review", exact: true }).click();
    // Create a controlled sibling collision, then retain the user's entered name.
    if (entity === "area") await post(`/products/${p}/areas`, { requestId: "browser-an-area-collision", name: "Restore draft" });
    else await post("/products", { requestId: "browser-an-product-collision", name: "Restore draft" });
    await page.getByRole("button", { name: `Restore ${entity}`, exact: true }).click();
    await page.getByRole("textbox", { name: "Restore name", exact: true }).fill("Restore draft");
    await page.getByRole("dialog").getByRole("button", { name: `Restore ${entity}`, exact: true }).click();
    await expect(page.getByRole("alert").filter({ hasText: "already uses this name" })).toBeVisible();
    await expect(page.getByRole("textbox", { name: "Restore name", exact: true })).toHaveValue("Restore draft");
    await expect(page.getByRole("textbox", { name: "Restore name", exact: true })).toBeFocused();
    await page.screenshot({ animations: "disabled", path: `${screenshots}/${entity}-restore-conflict.png` });
    await page.getByRole("textbox", { name: "Restore name", exact: true }).fill(entity === "area" ? "Review section restored" : "Lifecycle review restored");
    await page.getByRole("dialog").getByRole("button", { name: `Restore ${entity}`, exact: true }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await page.goto(areaUrl);
    await expect(page.getByRole("heading", { name: "Workflows", exact: true })).toBeVisible();
    await expect(page.locator(".catalog-area-context")).toContainText("1 active workflow");
    await expect(page.getByRole("link", { name: "Active expectation", exact: true })).toBeVisible();
    await expect(page.getByRole("link", { name: "Retired expectation", exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: "Search workflows", exact: true }).click();
    await page.getByRole("checkbox", { name: "Include archived workflows", exact: true }).click();
    await expect(page.getByRole("checkbox", { name: "Include archived workflows", exact: true })).toBeChecked();
    await page.getByRole("link", { name: "Retired expectation", exact: true }).click();
    await expect(page.getByRole("status").filter({ hasText: "This workflow is archived" })).toBeVisible();
    const retired = await fetch(`${base}/api/product-workflows/${r.result.id}`).then(res => res.json()) as WorkflowDetail;
    assert.ok(retired.ownArchivedAt); assert.equal(retired.version, 2);
  }
  // Presentation seam complements actual role enforcement in API/D1 checks.
  await page.route("**/api/products/**", async route => { const response = await route.fetch(), data = await response.json(); if (data.capabilities) for (const key of Object.keys(data.capabilities)) data.capabilities[key] = false; await route.fulfill({ response, json: data }); });
  await page.goto(productUrl);
  await expect(page.getByRole("heading", { name: "Lifecycle review restored", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: /Archive product|Restore product|Edit product|New area/ })).toHaveCount(0);
  await page.unroute("**/api/products/**");
}
