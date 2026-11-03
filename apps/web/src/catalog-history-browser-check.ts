import assert from "node:assert/strict";
import { expect, type Page } from "@playwright/test";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { CatalogMutation, WorkflowDefinition } from "../../shared/catalog.js";
import { filteredView, sortedExpectation } from "../../server/src/catalog-history-self-check.js";

export async function checkHistoryBrowser(page: Page, client: Client, base: string, productId: string, areaId: string, screenshots: string) {
  // This scenario deliberately edits illustrative expectations, not real Syncly requirements.
  const created = await client.callTool({ name: "create_product_workflow", arguments: { ...filteredView, name: "Illustrative Records filtered view", areaId, requestId: `browser-history-fixture-${areaId}` } });
  assert.ok(!created.isError, JSON.stringify(created));
  const saved = created.structuredContent as CatalogMutation, workflowId = saved.result.id;
  const url = `${base}/products/${productId}/workflows/${workflowId}`;
  const read = async (definitionId: string) => {
    const response = await client.callTool({ name: "get_workflow_definition", arguments: { workflowId, definitionId } });
    assert.ok(!response.isError, JSON.stringify(response)); return response.structuredContent as WorkflowDefinition;
  };
  await page.goto(url);
  await expect(page.getByText(filteredView.expectedResult, { exact: true })).toBeVisible();
  const second = await page.context().newPage();
  try {
    await second.goto(url);
    await second.getByRole("button", { name: "Edit workflow", exact: true }).click();
    await second.getByRole("textbox", { name: "Expected result", exact: true }).fill("My retained stale expectation");
    await page.getByRole("button", { name: "Edit workflow", exact: true }).click();
    await page.getByRole("textbox", { name: "Expected result", exact: true }).fill(sortedExpectation);
    await page.getByRole("textbox", { name: "Step 4", exact: true }).focus();
    await page.getByRole("button", { name: "Move step 4 up", exact: true }).click();
    await page.getByRole("button", { name: "Remove step 2", exact: true }).click();
    let loseResponse = true;
    const requests: string[] = [];
    await page.route(`**/api/product-workflows/${workflowId}`, async route => {
      if (route.request().method() !== "PATCH") return route.continue();
      requests.push(route.request().postDataJSON().requestId);
      if (!loseResponse) return route.continue();
      loseResponse = false; await route.fetch(); await route.fulfill({ status: 503, json: { error: "Synthetic lost edit response" } });
    });
    await page.getByRole("button", { name: "Save changes", exact: true }).click();
    await expect(page.getByRole("alert")).toContainText("Your draft is preserved");
    await expect(page.getByRole("textbox", { name: "Expected result", exact: true })).toHaveValue(sortedExpectation);
    await page.getByRole("button", { name: "Save changes", exact: true }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    assert.deepEqual(requests, [requests[0], requests[0]]);
    await page.unroute(`**/api/product-workflows/${workflowId}`);
    await expect(page.getByText(sortedExpectation, { exact: true })).toBeVisible();
    const current = await client.callTool({ name: "get_product_workflow", arguments: { workflowId } });
    const currentId = (current.structuredContent as { definitionId: string }).definitionId;
    const old = await read(saved.result.definitionId!), updated = await read(currentId);
    assert.equal(old.expectedResult, filteredView.expectedResult); assert.equal(updated.expectedResult, sortedExpectation);
    assert.deepEqual(old.steps, filteredView.steps); assert.deepEqual(updated.steps, [filteredView.steps[0], filteredView.steps[3], filteredView.steps[2]]);
    await page.screenshot({ animations: "disabled", path: `${screenshots}/workflow-current-v2.png`, fullPage: true });
    await page.getByRole("button", { name: `Saved version ${old.sequence}`, exact: true }).click();
    await expect(page.getByText(filteredView.expectedResult, { exact: true })).toBeVisible();
    assert.equal(new URL(page.url()).searchParams.get("definitionId"), old.id);
    await page.reload();
    await expect(page.getByText(filteredView.expectedResult, { exact: true })).toBeVisible();
    await expect(page.getByText("You’re viewing an earlier saved version. These expectations are read-only.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Edit workflow", exact: true })).toHaveCount(0);
    await page.getByText("References", { exact: true }).click();
    await page.getByRole("button", { name: "Copy saved version link", exact: true }).click();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), `${url}?definitionId=${old.id}`);
    await page.screenshot({ animations: "disabled", path: `${screenshots}/workflow-historical-v1.png`, fullPage: true });
    await second.getByRole("button", { name: "Save changes", exact: true }).click();
    await expect(second.getByRole("alert")).toContainText("This workflow changed");
    await expect(second.getByRole("textbox", { name: "Expected result", exact: true })).toHaveValue("My retained stale expectation");
    await expect(second.getByRole("button", { name: "Save changes", exact: true })).toBeDisabled();
    await second.getByRole("button", { name: "Refresh saved workflow", exact: true }).click();
    await expect(second.getByRole("region", { name: "Current saved workflow" })).toContainText(sortedExpectation);
    await expect(second.getByRole("textbox", { name: "Expected result", exact: true })).toHaveValue("My retained stale expectation");
    await second.screenshot({ animations: "disabled", path: `${screenshots}/workflow-stale-reconciliation.png`, fullPage: true });
    await second.getByRole("textbox", { name: "Expected result", exact: true }).fill("Reconciled expectation after reviewing saved version 2");
    await second.getByRole("textbox", { name: "Prerequisites (optional)", exact: true }).fill("");
    for (const n of [4, 3, 2, 1]) await second.getByRole("button", { name: `Remove step ${n}`, exact: true }).click();
    await second.getByRole("button", { name: "Save changes", exact: true }).click();
    await expect(second.getByRole("dialog")).toHaveCount(0);
    await expect(second.getByText("Reconciled expectation after reviewing saved version 2", { exact: true })).toBeVisible();
    await expect(second.getByRole("heading", { name: "Ordered steps", exact: true })).toHaveCount(0);
    await expect(second.getByRole("heading", { name: "Prerequisites", exact: true })).toHaveCount(0);
    assert.equal((await read(old.id)).expectedResult, filteredView.expectedResult);
    assert.equal((await read(updated.id)).expectedResult, sortedExpectation);
    await page.goto(`${url}?definitionId=missing`);
    await expect(page.getByRole("alert")).toContainText("Saved version not found");
    await expect(page.getByText("Reconciled expectation after reviewing saved version 2", { exact: true })).toHaveCount(0);
    await page.goto(`${base}/products/${productId}/workflows/missing?definitionId=${old.id}`);
    await expect(page.getByRole("alert")).toContainText(/not found/i);
    await page.route(`**/api/product-workflows/${workflowId}?*`, async route => {
      const response = await route.fetch(); const data = await response.json(); data.capabilities.canUpdateWorkflow = false; data.capabilities.canMoveWorkflow = false; data.capabilities.canArchiveWorkflow = false; data.capabilities.canRestoreWorkflow = false;
      await route.fulfill({ response, json: data });
    });
    await page.goto(url);
    await expect(page.getByRole("heading", { name: "Illustrative Records filtered view", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Edit workflow", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Actions for Illustrative Records filtered view", exact: true })).toHaveCount(0);
    await page.unroute(`**/api/product-workflows/${workflowId}?*`);
  } finally { await second.close(); }
}
