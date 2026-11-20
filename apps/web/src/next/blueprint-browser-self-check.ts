import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { chromium, expect, type Page } from "@playwright/test";
import { withCatalogServer } from "../../../server/src/catalog-api-self-check.js";

// Setup: pnpm exec playwright install chromium
// Serves the real app in development mode and forces the Blueprints pages onto their synthetic fixtures (the same
// client the pages use), so the journeys don't depend on the server routes. Screenshots go to BLUEPRINTS_QA_OUTPUT.
const output = process.env.BLUEPRINTS_QA_OUTPUT || path.join(tmpdir(), "bugspray-blueprints-qa");
await mkdir(output, { recursive: true });
const shot = (page: Page, name: string) => page.screenshot({ path: path.join(output, `${name}.png`), fullPage: true });

async function libraryJourney(base: string, page: Page) {
  await page.goto(`${base}/next/blueprints`);
  await expect(page.getByRole("heading", { level: 2, name: "Lists" })).toBeVisible();
  const navigation = page.getByRole("navigation", { name: "Bugspray" });
  const catalogLinks = await navigation.getByRole("link").allInnerTexts();
  const products = catalogLinks.findIndex((text) => text.includes("Products"));
  assert.equal(catalogLinks[products + 1].trim(), "Blueprints", "Blueprints sits between Products and Test suites");
  assert.ok(catalogLinks[products + 2].includes("Test suites"));
  await expect(page.getByRole("link", { name: "Blueprints", exact: true })).toHaveAttribute("aria-current", "page");

  await expect(page.getByRole("heading", { level: 2, name: "Lists" })).toBeVisible();
  for (const group of ["Pages", "Workspaces", "Step by step"]) await expect(page.getByRole("heading", { level: 2, name: group })).toBeVisible();
  const sidePanel = page.getByRole("link", { name: /List with side panel/ }).first();
  await expect(sidePanel).toContainText("6 screens");
  await expect(sidePanel).toContainText("1 needs a fix");
  await expect(page.getByRole("link", { name: /Settings page/ })).toContainText("2 need a fix");
  await expect(page.getByRole("link", { name: /Support inbox/ })).toContainText("Specific version of List with side panel");
  await expect(page.getByRole("button", { name: /Agent suggestions\s*2 waiting/ })).toBeVisible();
  await expect(page.getByText("Need something more specific?")).toBeVisible();
  await expect(page.getByText("Sample data")).toBeVisible();
  await shot(page, "library");

  await page.getByRole("tab", { name: /Pages/ }).click();
  await expect(page.getByRole("heading", { level: 2, name: "Lists" })).toHaveCount(0);
  await expect(page).toHaveURL(/kind=page/);
  await page.getByRole("tab", { name: /All/ }).click();

  await page.getByRole("searchbox", { name: "Search blueprints" }).fill("nothing like this");
  await expect(page.getByRole("heading", { name: /No blueprints match/ })).toBeVisible();
  await page.locator("acorn-empty-state").getByRole("button", { name: "Clear search" }).click();

  await page.getByRole("button", { name: /Agent suggestions/ }).click();
  await expect(page.getByRole("link", { name: /Activity timeline/ })).toContainText("Agent suggestion");
  await page.getByRole("button", { name: "In use" }).click();

  await page.getByRole("button", { name: "New blueprint" }).click();
  const dialog = page.getByRole("dialog", { name: "New blueprint" });
  await expect(dialog.getByRole("radio", { name: /Start from scratch/ })).toBeChecked();
  await dialog.getByText("Step by step", { exact: true }).click();
  await expect(dialog.getByRole("radio", { name: "Step by step" })).toBeChecked();
  await shot(page, "new-blueprint");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await page.getByRole("button", { name: "New blueprint" }).click();
  await dialog.getByText("Page", { exact: true }).click();
  await dialog.getByRole("button", { name: "Continue" }).click();
  await expect(page).toHaveURL(/\/next\/blueprints\/bp_[^/]+\/draft$/);
  await expect(page.getByText("This blueprint isn't published yet.")).toBeVisible();
  await expect(page.getByRole("button", { name: /Edit point 01: The page title says what the page is for/ })).toBeVisible();
}

async function detailJourney(base: string, page: Page) {
  await page.goto(`${base}/next/blueprints/bp_list-side-panel`);
  await expect(page.getByRole("heading", { level: 1, name: "List with side panel" })).toBeVisible();
  await expect(page.getByText("A draft is waiting.")).toBeVisible();
  const checklist = page.getByRole("list").filter({ has: page.getByText("The open item is highlighted in the list.") });
  await expect(checklist.getByRole("listitem")).toHaveCount(5);
  await expect(checklist).toContainText("Bugspray clicks through");
  await expect(checklist).toContainText("Optional: reported, never blocks hand-off");
  await expect(page.getByRole("link", { name: "→ List that opens a full page" })).toBeVisible();
  await expect(page.getByRole("link", { name: /\/exceptions/ })).toContainText("Needs a fix");
  await shot(page, "blueprint");
  await page.getByRole("tab", { name: /Screens checked/ }).click();
  await expect(page.getByRole("table", { name: "Screens checked against this blueprint" }).getByRole("row")).toHaveCount(7);
  await page.getByRole("tab", { name: "History" }).click();
  await expect(page.getByText("Version 3")).toBeVisible();
  await expect(page.getByText("Agents kept closing the panel to the top of the list")).toBeVisible();
}

async function checkJourney(base: string, page: Page) {
  await page.goto(`${base}/next/blueprints/bp_list-side-panel/checks/bpc_exceptions-0004`);
  await expect(page.getByRole("heading", { level: 1, name: "/exceptions" })).toBeVisible();
  await expect(page.getByText("3 of 5")).toBeVisible();
  for (const group of ["Needs a fix", "Couldn't tell", "Passing"]) await expect(page.getByRole("heading", { level: 2, name: group })).toBeVisible();
  const image = page.getByRole("img", { name: /Exceptions, desktop/ });
  const marker = page.getByRole("button", { name: /^Problem 1:/ });
  await expect(marker).toBeVisible();
  // The fixture's region is row #8812: x 0–820, y 188–244 of a 1440×900 screenshot.
  const [imageBox, markerBox] = [await image.boundingBox(), await marker.locator("..").boundingBox()];
  assert.ok(imageBox && markerBox);
  const scale = imageBox.width / 1440;
  assert.ok(Math.abs(markerBox.y - imageBox.y - 188 * scale) < 3 && Math.abs(markerBox.width - 820 * scale) < 3, "the marker outlines the failed row");
  await marker.click();
  await expect(page.locator("#result-open-highlighted")).toBeFocused();
  await shot(page, "check");
  await page.getByRole("tab", { name: /Earlier checks/ }).click();
  await expect(page.getByRole("table", { name: "Checks of /exceptions" }).getByRole("row")).toHaveCount(5);

  await page.goto(`${base}/next/blueprints/bp_list-side-panel/checks/bpc_list-side-panel-3`);
  await expect(page.getByText("Not checked against the latest version.")).toBeVisible();
}

async function unfinishedPointJourney(base: string, page: Page) {
  // A blank point from "Add a point" must not stop other edits saving, and leaving in-app keeps saved edits.
  await page.goto(`${base}/next/blueprints/bp_page-tabs`);
  await page.getByRole("link", { name: "Add a point" }).click();
  await expect(page.getByLabel("Point 04 — what must be true")).toBeFocused();
  await expect(page.getByRole("alert")).toHaveCount(0);
  await page.getByRole("textbox", { name: "Blueprint name" }).fill("Page with tabs under the title");
  await expect(page.getByRole("status").filter({ hasText: /Saved a few seconds ago/ })).toBeVisible({ timeout: 5_000 });
  await page.getByLabel("Point 04 — what must be true").fill("Tabs keep their order between visits.");
  await page.getByRole("button", { name: "Done" }).click();
  // Leave straight away through the sidebar: the last edit is saved on the way out, then come back in-app.
  await page.getByRole("navigation", { name: "Bugspray" }).getByRole("link", { name: "Blueprints", exact: true }).click();
  await page.getByRole("link", { name: /Page with tabs/ }).first().click();
  await page.getByRole("button", { name: "Continue editing" }).click();
  await expect(page.getByRole("textbox", { name: "Blueprint name" })).toHaveValue("Page with tabs under the title");
  await expect(page.getByRole("button", { name: /^Edit point 04: Tabs keep their order between visits\./ })).toBeVisible();
}

async function pinnedCheckJourney(base: string, page: Page) {
  // An older check of a screen that failed again since still opens as the chosen example.
  await page.goto(`${base}/next/blueprints/bp_list-side-panel/checks/bpc_exceptions-0002`);
  await page.getByRole("link", { name: "Use as a “Not this” example" }).click();
  const dialog = page.getByRole("dialog", { name: "Add a “Not this” example" });
  await expect(dialog.getByRole("radiogroup", { name: "Failed checks" }).getByRole("radio").first()).toBeChecked();
  await expect(dialog.getByRole("img", { name: "The screenshot to use" })).toBeVisible();
  await page.keyboard.press("Escape");
}

async function editorJourney(base: string, page: Page) {
  await page.goto(`${base}/next/blueprints/bp_list-side-panel/draft`);
  await expect(page.getByText("You're editing a draft.")).toBeVisible();
  await expect(page.getByRole("button", { name: /^Publish\W*4 changes$/ })).toBeVisible();

  const row = page.getByRole("button", { name: /^Edit point 03:/ });
  await row.focus();
  await page.keyboard.press("Enter");
  const text = page.getByLabel("Point 03 — what must be true");
  await expect(text).toBeFocused();
  await page.keyboard.type(" Even after paging.");
  await page.getByText("Read the wording", { exact: true }).click();
  await expect(page.getByRole("radio", { name: /Read the wording/ })).toBeChecked();
  await expect(page.getByRole("status").filter({ hasText: /Saved a few seconds ago/ })).toBeVisible({ timeout: 5_000 });
  await page.getByRole("button", { name: "Move point 03 down" }).click();
  await expect(page.getByLabel("Point 04 — what must be true")).toHaveValue(/Even after paging\.$/);
  await page.getByRole("button", { name: "Done" }).click();
  await expect(page.getByRole("button", { name: /^Edit point 04: Sorting or filtering/ })).toBeFocused();
  await expect(page.getByRole("button", { name: /^Edit point 04:/ })).toContainText("Agent reads the wording");
  await shot(page, "editor");

  // Another editor saves first: the next autosave is refused and the page offers the saved version.
  await page.evaluate(() => (window as unknown as { bugsprayBlueprintFixtures: { bumpVersion(id: string): number } }).bugsprayBlueprintFixtures.bumpVersion("bp_list-side-panel"));
  await page.getByRole("textbox", { name: "Blueprint name" }).fill("List with a side panel");
  await expect(page.getByText("Someone else changed this blueprint while you were editing.")).toBeVisible({ timeout: 5_000 });
  await page.getByRole("button", { name: "Load the saved version" }).click();
  await expect(page.getByRole("textbox", { name: "Blueprint name" })).toHaveValue("List with side panel");

  await page.getByRole("button", { name: "Add a “Not this” example" }).click();
  const dialog = page.getByRole("dialog", { name: "Add a “Not this” example" });
  await expect(dialog.getByRole("radio", { name: /\/approvals/ })).toBeVisible();
  await expect(dialog.getByRole("radio", { name: /\/exceptions/ })).toHaveCount(1);
  await dialog.getByText("/approvals", { exact: true }).click();
  await expect(dialog.getByRole("radio", { name: /\/approvals/ })).toBeChecked();
  await dialog.getByText("Cover names, emails and other private details").click();
  await dialog.getByRole("button", { name: "Add a box" }).click();
  const box = dialog.getByRole("button", { name: /^Hidden area 1/ });
  await box.focus();
  await page.keyboard.press("ArrowRight");
  await expect(dialog.getByRole("list", { name: "Hidden areas" }).getByRole("listitem")).toHaveCount(1);
  await dialog.getByLabel("What's wrong here? (agents read this)").fill("The panel covers the list, so you lose your place.");
  await dialog.getByRole("button", { name: "Add example" }).click();
  // The dialog only closes after the redacted copy was baked on a canvas and uploaded.
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText("The panel covers the list, so you lose your place.", { exact: true })).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: /Saved a few seconds ago/ })).toBeVisible({ timeout: 5_000 });
  await expect(page.getByText("Added a “Not this” example")).toBeVisible();

  await page.getByRole("button", { name: /^Publish/ }).click();
  const publish = page.getByRole("dialog", { name: "Publish “List with side panel”?" });
  await expect(publish.getByText(/screens were last checked before these changes/)).toBeVisible();
  await publish.getByLabel("Note for the history (optional)").fill("Synthetic publish from the browser check");
  await shot(page, "publish");
  await publish.getByRole("button", { name: /^Publish \d+ changes$/ }).click();
  await expect(page).toHaveURL(/\/next\/blueprints\/bp_list-side-panel$/);
  await expect(page.getByText("A draft is waiting.")).toHaveCount(0);

  await page.getByRole("button", { name: "Edit" }).click();
  await page.getByRole("button", { name: "Archive this blueprint" }).click();
  const archive = page.getByRole("dialog", { name: "Archive “List with side panel”?" });
  await expect(archive).toContainText("1 specific version is built on it (“Support inbox”)");
  await shot(page, "archive");
  await archive.getByRole("button", { name: "Archive blueprint" }).click();
  await expect(page.getByText("This blueprint is archived.")).toBeVisible();
  await page.getByRole("button", { name: "Restore" }).click();
  await expect(page.getByText("This blueprint is archived.")).toHaveCount(0);
}

const sidewaysScroll = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
/** The shell's content pane scrolls on its own, so too-wide page content shows up here rather than on the document. */
const paneOverflow = (page: Page) => page.locator("main.bugspray-next-content").evaluate((pane) => pane.scrollWidth - pane.clientWidth);

async function narrowJourney(base: string, page: Page) {
  // The shell keeps its 240px sidebar at every width, so a 390px window leaves a 150px pane that no button row fits.
  // Measure a phone-width content pane instead (630 − 240 = 390px), against a page without Blueprints content.
  await page.setViewportSize({ width: 630, height: 844 });
  await page.goto(`${base}/next/test-suites`);
  await expect(page.getByRole("navigation", { name: "Bugspray" })).toBeVisible();
  const shell = Math.max(0, await sidewaysScroll(page));
  const failures: string[] = [];
  for (const route of ["/next/blueprints", "/next/blueprints/bp_page-settings", "/next/blueprints/bp_list-side-panel/checks/bpc_exceptions-0004", "/next/blueprints/bp_page-tabs/draft", "/next/blueprints/how-it-works"]) {
    await page.goto(`${base}${route}`);
    await expect(page.getByRole("heading", { level: 1 }).first()).toBeVisible();
    await shot(page, `narrow${route.replaceAll("/", "-")}`);
    const extra = await sidewaysScroll(page);
    if (extra > shell) failures.push(`${route} scrolls sideways by ${extra}px; the shell alone scrolls ${shell}px`);
    const pane = await paneOverflow(page);
    if (pane > 1) failures.push(`${route} is ${pane}px wider than the content pane`);
  }
  assert.deepEqual(failures, [], `sideways overflow in a 390px content pane:\n${failures.join("\n")}`);
  await page.setViewportSize({ width: 1440, height: 900 });
}

await withCatalogServer(async (base) => {
  const browser = await chromium.launch();
  const watchdog = setTimeout(() => { console.error("blueprints browser self-check timed out"); process.exit(1); }, 240_000);
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce", permissions: ["clipboard-read", "clipboard-write"] });
    await context.addInitScript(() => window.localStorage.setItem("bugspray:blueprint-fixtures", "on"));
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    const errors: string[] = [];
    // Vite's HMR socket fails when another dev server holds its port; that isn't the page's error.
    page.on("pageerror", (error) => { if (!/WebSocket closed without opened/.test(error.message)) errors.push(error.message); });
    await libraryJourney(base, page);
    await detailJourney(base, page);
    await checkJourney(base, page);
    await unfinishedPointJourney(base, page);
    await pinnedCheckJourney(base, page);
    await editorJourney(base, page);
    await narrowJourney(base, page);
    assert.deepEqual(errors, [], "no uncaught page errors");
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
    throw error;
  } finally {
    clearTimeout(watchdog);
    await browser.close();
  }
}, false, true);
console.log(`blueprints browser self-check passed; screenshots in ${output}`);
