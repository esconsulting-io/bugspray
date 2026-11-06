import assert from "node:assert/strict";
import { chromium, expect } from "@playwright/test";
import { startGatewayBrowserFixture } from "./mcp-gateway-browser-fixture.js";

const fixture = await startGatewayBrowserFixture();
const browser = await chromium.launch().catch(async error => {
  await fixture.close();
  throw error;
});
try {
  for (const { state, decision } of [
    { state: "redirected", decision: "approve" },
    { state: "direct", decision: "approve" },
    { state: "redirected", decision: "deny" }
  ]) {
    const page = await browser.newPage();
    try {
      const before = fixture.decisions.length;
      await page.goto(`${fixture.baseUrl}/oauth/gateway/authorize?state=${state}`);
      await page.getByRole("button", { name: decision === "approve" ? "Allow" : "Cancel", exact: true }).click();
      await expect(page.getByRole("heading", { name: "Callback completed", exact: true })).toBeVisible({ timeout: 5_000 });
      const callback = new URL(page.url());
      assert.equal(callback.searchParams.get("state"), state);
      assert.equal(callback.searchParams.get(decision === "approve" ? "code" : "error"), decision === "approve" ? "synthetic-code" : "access_denied");
      assert.deepEqual(fixture.decisions.slice(before), [{ state, decision }], "one click makes exactly one consent decision");
      console.log(`gateway browser case passed: ${state} callback, ${decision}`);
    } finally {
      await page.close();
    }
  }
  assert.ok(fixture.callbackRequests.every(request => request.referer === undefined), "callback navigation never sends a Bugspray referrer");
} finally {
  await browser.close();
  await fixture.close();
}
