import assert from "node:assert/strict";
import type { Page } from "@playwright/test";

// These fixtures exercise permission rendering; API/D1 checks cover authorization.
// Capture once before navigation instead of proxying cancellable browser reads.
export async function mockReadOnlyCatalogResponse(page: Page, url: string) {
  const target = new URL(url).href;
  const response = await fetch(target);
  assert.ok(response.ok, `Could not capture catalog fixture: HTTP ${response.status}`);
  const snapshot = await response.json() as { capabilities?: Record<string, boolean> };
  assert.ok(snapshot.capabilities && typeof snapshot.capabilities === "object" && !Array.isArray(snapshot.capabilities), "Catalog fixture must declare capabilities");
  for (const key of Object.keys(snapshot.capabilities)) snapshot.capabilities[key] = false;
  await page.route(candidate => candidate.href === target, route => route.request().method() === "GET"
    ? route.fulfill({ json: snapshot })
    : route.continue());
}
