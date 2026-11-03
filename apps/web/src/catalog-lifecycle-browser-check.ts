import assert from "node:assert/strict";
import { expect, type Page } from "@playwright/test";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { CatalogMutation, WorkflowDetail, WorkflowDefinitionList } from "../../shared/catalog.js";

export async function checkLifecycleBrowser(page: Page, client: Client, base: string, productId: string, areaId: string, screenshots: string) {
  async function tool(name: string, input: Record<string, unknown>) { const response = await client.callTool({ name, arguments: input }); assert.ok(!response.isError, JSON.stringify(response)); return response.structuredContent as CatalogMutation; }
  const destination = await tool("create_product_area", { productId, requestId: "browser-lc-area", name: "Lifecycle destination" });
  const b = destination.result.id;
  const created = await tool("create_product_workflow", { areaId, requestId: "browser-lc-workflow", name: "Lifecycle browser workflow", behavior: "Open a saved view", expectedResult: "Saved filters appear" });
  const w = created.result.id, copied = `${base}/products/${productId}/workflows/${w}`;
  await tool("update_product_workflow", { workflowId: w, requestId: "browser-lc-edit", expectedVersion: 1, expectedResult: "Saved filters and sort appear" });
  await page.goto(copied);
  await page.getByText("References", { exact: true }).click();
  await page.getByRole("button", { name: "Copy workflow link", exact: true }).click();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), copied);
  const actions = () => page.getByRole("button", { name: "Actions for Lifecycle browser workflow", exact: true });
  await actions().click(); await page.getByRole("option", { name: "Move workflow", exact: true }).click();
  await page.getByRole("button", { name: "Destination area", exact: true }).click();
  await page.getByRole("option", { name: "Lifecycle destination", exact: true }).click();
  await expect(page.getByRole("dialog")).toContainText("Destination:");
  await page.screenshot({ animations: "disabled", path: `${screenshots}/workflow-move-selection.png` });
  await page.getByRole("button", { name: "Move workflow", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.goto(copied); // A link copied before the move still resolves and shows the new area.
  await expect(page.getByRole("navigation", { name: "Catalog breadcrumb" })).toContainText("Lifecycle destination");
  await actions().click(); await page.getByRole("option", { name: "Archive workflow", exact: true }).click();
  await expect(page.getByRole("dialog")).toContainText("hidden from active browsing");
  await page.screenshot({ animations: "disabled", path: `${screenshots}/workflow-archive-confirmation.png` });
  await page.getByRole("button", { name: "Archive workflow", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByRole("status").filter({ hasText: "This workflow is archived" })).toBeVisible();
  await page.screenshot({ animations: "disabled", path: `${screenshots}/workflow-archived.png` });
  await tool("create_product_workflow", { areaId: b, requestId: "browser-lc-collision", name: "Lifecycle browser workflow", behavior: "Other", expectedResult: "Other" });
  await tool("create_product_workflow", { areaId: b, requestId: "browser-lc-replacement-collision", name: "Retained restore draft", behavior: "Other", expectedResult: "Other" });
  await actions().click(); await page.getByRole("option", { name: "Restore workflow", exact: true }).click();
  await page.getByRole("textbox", { name: "Restore name", exact: true }).fill("Retained restore draft");
  await page.getByRole("button", { name: "Restore workflow", exact: true }).click();
  await expect(page.getByRole("alert").filter({ hasText: "already uses this name" })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Restore name", exact: true })).toHaveValue("Retained restore draft");
  await expect(page.getByRole("textbox", { name: "Restore name", exact: true })).toBeFocused();
  await expect(page.getByRole("textbox", { name: "Restore name", exact: true })).toHaveAttribute("aria-invalid", "true");
  await page.screenshot({ animations: "disabled", path: `${screenshots}/workflow-restore-conflict.png` });
  await page.getByRole("textbox", { name: "Restore name", exact: true }).fill("Restored browser workflow");
  await page.getByRole("button", { name: "Restore workflow", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Restored browser workflow", exact: true })).toBeVisible();
  const current = await client.callTool({ name: "get_product_workflow", arguments: { workflowId: w } });
  const d = current.structuredContent as WorkflowDetail; assert.equal(d.version, 5); assert.equal(d.areaId, b); assert.equal(d.effectiveArchived, false);
  await tool("archive_product_workflow", { workflowId: w, requestId: "browser-lc-mcp-archive", expectedVersion: 5 });
  await tool("restore_product_workflow", { workflowId: w, requestId: "browser-lc-mcp-restore", expectedVersion: 6 });
  await page.goto(`${copied}?definitionId=${created.result.definitionId}`);
  await expect(page.getByText("Saved filters appear", { exact: true })).toBeVisible();
  const history = await client.callTool({ name: "list_workflow_definitions", arguments: { workflowId: w } });
  assert.equal((history.structuredContent as WorkflowDefinitionList).items.length, 3);
  await page.screenshot({ animations: "disabled", path: `${screenshots}/workflow-lifecycle-historical.png` });
  // Area rows expose the same shared action controls.
  await page.goto(`${base}/products/${productId}/areas/${b}`);
  await page.getByRole("button", { name: "Actions for Restored browser workflow", exact: true }).click();
  await page.getByRole("option", { name: "Archive workflow", exact: true }).click();
  await page.getByRole("button", { name: "Archive workflow", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Workflows", exact: true })).toBeVisible();
  await expect(page.locator(".catalog-area-context")).toContainText("2 active workflows");
}
