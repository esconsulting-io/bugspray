import assert from "node:assert/strict";
import { chromium, expect } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { withCatalogServer } from "../../server/src/catalog-api-self-check.js";
import type { AccessRecovery } from "../../shared/access.js";

const output = process.env.ACCESS_RECOVERY_QA_OUTPUT || path.join(tmpdir(), "bugspray-access-recovery-qa");
await mkdir(output, { recursive: true });
await withCatalogServer(async base => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    let recovery: AccessRecovery = {
      email: "colleague@other.example",
      workspaceName: "Example workspace",
      workspaceDomain: "bugspray.io"
    };
    let cloudflareMode = true;
    await page.route("**/api/session", route => route.fulfill({ json: {
      accessControl: true, authenticated: false,
      ...(cloudflareMode ? { authMode: "cloudflare-access", user: null, recovery } : {})
    } }));

    // A verified nonmember sees the destination and can restart sign-in from the original deep link.
    const original = `${base}/products?view=mine#catalog`;
    await page.goto(original);
    await expect(page.getByText(/You’re signed in as/)).toContainText(recovery.email!);
    await expect(page.getByText(/this account doesn’t have access/)).toContainText(recovery.workspaceName!);
    await expect(page.getByText(/signs you out of other apps/)).toBeVisible();
    await page.screenshot({ path: path.join(output, "account-mismatch-desktop.png") });
    await page.route("**/cdn-cgi/access/logout?*", route => route.fulfill({ contentType: "text/html", body: "<h1>Local sign-in destination</h1>" }));
    await page.getByRole("button", { name: "Use another account", exact: true }).focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("heading", { name: "Local sign-in destination" })).toBeVisible();
    const logout = new URL(page.url());
    assert.equal(logout.origin, new URL(base).origin);
    assert.equal(logout.pathname, "/cdn-cgi/access/logout");
    assert.equal(logout.searchParams.get("returnTo"), original);

    // Workspace navigation validates the name and leaves the existing account signed in.
    await page.goto(original);
    await page.getByRole("button", { name: "Switch workspace", exact: true }).click();
    const workspace = page.getByRole("textbox", { name: "Workspace", exact: true });
    await page.getByRole("button", { name: "Open workspace", exact: true }).click();
    assert.equal(page.url(), original, "an empty workspace cannot navigate");
    await workspace.fill("other@outside.example");
    await workspace.press("Enter");
    assert.equal(page.url(), original, "a malformed name cannot escape the configured workspace domain");
    await page.route("https://esconsulting.bugspray.io/", route => route.fulfill({ contentType: "text/html", body: "<h1>Selected workspace</h1>" }));
    const requests: string[] = [];
    page.on("request", request => requests.push(request.url()));
    await workspace.fill("ESConsulting");
    await workspace.press("Enter");
    await expect(page.getByRole("heading", { name: "Selected workspace" })).toBeVisible();
    assert.equal(page.url(), "https://esconsulting.bugspray.io/");
    assert.ok(requests.every(url => !url.includes("/cdn-cgi/access/logout")), "switching workspaces does not log out");

    // Missing or unverifiable identity has neutral wording; custom domains do not invent a workspace directory.
    recovery = { email: null, workspaceName: "Another workspace", workspaceDomain: null };
    await page.goto(original);
    await expect(page.getByText("We couldn’t verify your sign-in for Another workspace.", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Use another account" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Switch workspace" })).toHaveCount(0);
    cloudflareMode = false;
    await page.reload();
    await expect(page.getByText("Sign in to review findings and manage repro sessions.", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Use another account" })).toHaveCount(0);

    // Long accounts and workspace names remain usable on a phone, including the expanded selector.
    cloudflareMode = true;
    recovery = {
      email: `${"a".repeat(64)}@${"b".repeat(63)}.example`,
      workspaceName: "A workspace with a deliberately long descriptive name",
      workspaceDomain: "bugspray.io"
    };
    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload();
    await expect(page.getByText(recovery.email!, { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Switch workspace", exact: true }).click();
    await expect(workspace).toBeVisible();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    await page.screenshot({ path: path.join(output, "account-mismatch-phone.png"), fullPage: true });
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(workspace).toHaveCount(0);
  } finally {
    await browser.close();
  }
}, false, true);
console.log("Access recovery browser self-check passed (4 scenarios)");
