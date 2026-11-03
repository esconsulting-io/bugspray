import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { chromium, expect } from "@playwright/test";
import type { SuiteDiscoverySettings } from "../../shared/suite-discovery.js";
import { withCatalogServer } from "../../server/src/catalog-api-self-check.js";

const productId = "11111111-1111-4111-8111-111111111111";
const otherProductId = "22222222-2222-4222-8222-222222222222";
const output = process.env.SUITE_DISCOVERY_QA_OUTPUT || path.join(tmpdir(), "bugspray-discovery-qa");
await mkdir(output, { recursive: true });
await withCatalogServer(async base => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
    let settings: SuiteDiscoverySettings = {
      enabled: false, source: "default", version: 0, productId: null,
      manifestPath: ".bugspray/suites.json", repository: { id: 123, fullName: "example/synthetic-app" },
      boundRepository: null, canManage: true, connectionReady: true, providerReady: true, webhookReady: true,
      status: "disabled"
    };
    let readFailure = false, writeFailure = false;
    let readGate: Promise<void> | null = null;
    const writes: Record<string, unknown>[] = [];
    const productPages: string[] = [];
    await page.route("**/api/suite-inventories", route => route.fulfill({ json: { status: "disabled", candidates: [] } }));
    await page.route("**/api/products?*", route => {
      const cursor = new URL(route.request().url()).searchParams.get("cursor");
      productPages.push(cursor || "first");
      return route.fulfill({ json: cursor ? { items: [{ id: otherProductId, name: "Another product" }], nextCursor: null } : { items: [{ id: productId, name: "Synthetic product" }], nextCursor: "second" } });
    });
    await page.route("**/api/products", route => {
      productPages.push("first");
      return route.fulfill({ json: { items: [{ id: productId, name: "Synthetic product" }], nextCursor: "second" } });
    });
    await page.route("**/api/suite-discovery", async route => {
      if (route.request().method() === "PATCH") {
        const body = route.request().postDataJSON() as Record<string, unknown>;
        writes.push(body);
        if (writeFailure) return route.fulfill({ status: 409, json: { error: "Discovery settings changed. Reload before saving." } });
        settings = { ...settings, source: "workspace", enabled: body.enabled as boolean, version: settings.version + 1,
          ...(body.enabled ? { productId: body.productId as string, manifestPath: body.manifestPath as string, boundRepository: settings.repository } : {}) };
        return route.fulfill({ json: settings });
      }
      if (readGate) await readGate;
      return readFailure ? route.fulfill({ status: 503, json: { error: "Discovery settings temporarily unavailable." } }) : route.fulfill({ json: settings });
    });
    const dialog = page.getByRole("dialog", { name: "Set up discovery" });
    const product = dialog.getByLabel("Product", { exact: true });
    const manifest = dialog.getByLabel("Manifest path", { exact: true });
    const automatic = dialog.getByRole("checkbox", { name: /Automatic discovery/ });
    const save = dialog.getByRole("button", { name: "Save discovery", exact: true });
    async function open() {
      await page.goto(`${base}/suite-inventory`);
      await page.getByRole("button", { name: "Set up discovery", exact: true }).click();
      await expect(dialog).toBeVisible();
    }
    async function close() {
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
    }

    // Initial setup offers the active connection, all product pages, and a real save payload.
    await open();
    await expect(dialog.getByText("example/synthetic-app", { exact: true })).toBeVisible();
    await expect(save).toBeDisabled();
    await expect(automatic).toBeChecked();
    await dialog.getByRole("button", { name: "Load more products" }).click();
    await expect(product.locator("option", { hasText: "Another product" })).toHaveCount(1);
    assert.deepEqual(productPages.slice(0, 2), ["first", "second"]);
    await product.selectOption(otherProductId);
    await manifest.fill(" checks/suites.json ");
    await expect(save).toBeEnabled();
    await page.screenshot({ path: path.join(output, "setup-desktop.png"), animations: "disabled" });
    await save.click();
    await expect(dialog).toHaveCount(0);
    assert.deepEqual(writes.at(-1), { expectedVersion: 0, enabled: true, productId: otherProductId, manifestPath: "checks/suites.json", repositoryId: 123 });

    // A failed update keeps the unsaved input; retry submits exactly that same draft.
    await open();
    await manifest.fill("checks/new-suites.json");
    writeFailure = true;
    await save.click();
    await expect(dialog.getByRole("alert").locator("p")).toHaveText("Discovery settings changed. Reload before saving.");
    await expect(manifest).toHaveValue("checks/new-suites.json");
    await expect(product).toHaveValue(otherProductId);
    await expect(save).toBeEnabled();
    writeFailure = false;
    await save.click();
    await expect(dialog).toHaveCount(0);
    assert.deepEqual(writes.at(-1), { expectedVersion: 1, enabled: true, productId: otherProductId, manifestPath: "checks/new-suites.json", repositoryId: 123 });

    // Turning discovery off is explicit and doesn't resubmit stale binding fields.
    await open();
    await automatic.uncheck();
    await save.click();
    await expect(dialog).toHaveCount(0);
    assert.deepEqual(writes.at(-1), { expectedVersion: 2, enabled: false });

    // Missing GitHub setup has a working settings entry and cannot accidentally enable imports.
    settings = { ...settings, source: "default", enabled: false, repository: null, boundRepository: null, productId: null,
      connectionReady: false, providerReady: false, webhookReady: false };
    await open();
    await expect(dialog.getByText("No repository connected", { exact: true })).toBeVisible();
    await product.selectOption(productId);
    await expect(save).toBeDisabled();
    await expect(dialog.getByText(/deployment administrator needs to finish this connection/)).toBeVisible();
    await dialog.getByRole("link", { name: /Connect GitHub/ }).click();
    await expect(page).toHaveURL(`${base}/settings`);

    // Read-only users see actual disabled status and cannot edit or submit configuration.
    settings = { ...settings, canManage: false };
    await open();
    await expect(product).toBeDisabled();
    await expect(manifest).toBeDisabled();
    await expect(automatic).toBeDisabled();
    await expect(automatic).not.toBeChecked();
    await expect(save).toHaveCount(0);
    await expect(dialog.getByRole("link", { name: /Connect GitHub/ })).toHaveCount(0);
    await close();

    // Slow or unavailable reads expose loading/retry rather than partial writable defaults.
    settings = { ...settings, canManage: true };
    let releaseRead!: () => void;
    readGate = new Promise<void>(resolve => { releaseRead = resolve; });
    await open();
    await expect(dialog.getByRole("status")).toHaveText("Loading discovery settings…");
    await expect(save).toHaveCount(0);
    releaseRead(); readGate = null;
    await expect(product).toBeVisible();
    await close();
    readFailure = true;
    await open();
    await expect(dialog.getByRole("alert")).toHaveText("Discovery settings temporarily unavailable.");
    readFailure = false;
    await dialog.getByRole("button", { name: "Try again" }).click();
    await expect(product).toBeVisible();
    await close();

    // A constrained mobile viewport scrolls the body while keeping footer controls reachable.
    await page.setViewportSize({ width: 390, height: 844 });
    await open();
    await expect(product).toBeVisible();
    const bounds = await dialog.boundingBox(); assert.ok(bounds);
    assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= 390);
    assert.ok(bounds.y >= 0 && bounds.y + bounds.height <= 844);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await dialog.getByText(/deployment administrator needs to finish this connection/).scrollIntoViewIfNeeded();
    await expect(dialog.getByText(/deployment administrator needs to finish this connection/)).toBeVisible();
    await expect(save).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Cancel", exact: true })).toBeVisible();
    await page.screenshot({ path: path.join(output, "setup-mobile-disconnected.png"), animations: "disabled" });
    await close();
    assert.equal(writes.length, 4, "Read-only, loading and disconnected views must not issue writes");
  } finally { await browser.close(); }
}, false, true);
console.log("Suite discovery browser checks passed");
