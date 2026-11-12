import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { chromium, expect, type Page } from "@playwright/test";
import { withCatalogServer } from "../../../server/src/catalog-api-self-check.js";
import { seedVideoFinding } from "../../../server/src/catalog-video-preview-self-check-fixture.js";
import type { Finding, FindingDetail, FindingFixState } from "../../../shared/types.js";

const screenshots = path.join(tmpdir(), "bugspray-new-view-qa");
await mkdir(screenshots, { recursive: true });

async function checkAgentMenu(page: Page, base: string, finding: { publicNumber: number; title: string }) {
  await page.getByRole("button", { name: "Fix this finding with an agent", exact: true }).click();
  const menu = page.getByRole("menu", { name: "Fix with agent", exact: true });
  await expect(menu).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: "Open in Codex", exact: true })).toHaveAttribute("href", /originUrl=/);
  const links = [
    ["Open in Codex", "codex:", "prompt"],
    ["Open in Cursor", "cursor:", "text"],
    ["Open in Claude Code", "claude:", "q"]
  ];
  let prompt = "";
  for (const [label, protocol, parameter] of links) {
    const url = new URL((await menu.getByRole("menuitem", { name: label, exact: true }).getAttribute("href"))!);
    assert.equal(url.protocol, protocol);
    const text = url.searchParams.get(parameter)!;
    assert.ok(text.includes(`${base}/findings/${finding.publicNumber}`));
    assert.ok(text.includes(JSON.stringify(finding.title)));
    if (prompt) assert.equal(text, prompt); else prompt = text;
    if (protocol === "codex:") assert.equal(url.searchParams.get("originUrl"), "https://github.com/example/customer-app.git");
  }
  await menu.getByRole("menuitem", { name: "Copy prompt", exact: true }).click();
  await expect(menu).not.toBeVisible();
  await expect(page.getByRole("button", { name: "Agent prompt copied", exact: true })).toBeVisible();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), prompt);
}

async function checkScrollBounds(page: Page) {
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  assert.ok(await page.evaluate(() => document.documentElement.scrollHeight <= innerHeight));
  for (const list of await page.locator("[data-acorn-tabs-list]:visible").all()) {
    assert.ok(await list.evaluate((element) => element.scrollHeight <= element.clientHeight), "Tabs must not have vertical overflow");
  }
}

await withCatalogServer(async (base, directory) => {
  const videoId = await seedVideoFinding(base, directory);
  const db = new DatabaseSync(path.join(directory, "qa.sqlite"));
  try {
    const insert = db.prepare("INSERT INTO findings (id,title,description,url,severity,status,repro_steps,tags,created_at,updated_at) VALUES (?,?,?,?,?,?,?, '[]',?,?)");
    for (let index = 0; index < 53; index++) {
      const date = new Date(Date.UTC(2026, 8, 7, 12, index)).toISOString();
      insert.run(`list-${index}`, `Account finding ${String(index).padStart(2, "0")}`, "What happened:\nA saved filter resets.\n\nExpected behavior:\nKeep the filter.\n\nActual behavior:\nAll records appear.", "https://example.test/accounts", 3 + index % 7, ["open", "in_progress", "fixed", "dismissed"][index % 4], '["Open Accounts","Choose Active"]', date, date);
    }
    db.prepare("UPDATE findings SET created_at = ?, last_repro_run_id = ?, description = ?, status = 'fixed' WHERE id = ?").run("2026-11-01T12:00:00.000Z", `synthetic-timing-${videoId}`, "What happened:\nThe saved filter resets after returning to Accounts.\n\nThis requires repeating the selection.\n\nExpected behavior:\nKeep the saved filter.\n\nImpact:\nReviewers repeat the selection.\n\nActual behavior:\nAll records appear.", videoId);
    db.prepare("UPDATE repro_runs SET outcome = 'reproduced', verification_pull_request_url = ? WHERE finding_id = ?").run("https://github.com/example/customer-app/pull/42", videoId);
    db.prepare("INSERT INTO artifacts (id,finding_id,repro_run_id,kind,filename,mime_type,size_bytes,storage_path,created_at) SELECT id || '-original',finding_id,NULL,kind,filename,mime_type,size_bytes,storage_path,created_at FROM artifacts WHERE finding_id = ? AND kind = 'video'").run(videoId);
  } finally { db.close(); }
  const detail = await (await fetch(`${base}/api/findings/${videoId}`)).json() as FindingDetail;
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.route("**/api/settings", async (route) => {
      const response = await route.fetch();
      await route.fulfill({ response, json: { ...await response.json(), githubRepository: "example/customer-app" } });
    });
    await page.goto(`${base}/next`);
    const table = page.getByRole("table", { name: "Findings", exact: true });
    await expect(table.getByRole("row")).toHaveCount(51);
    await expect(page.getByRole("searchbox")).toHaveCount(1);
    await expect(page.getByRole("checkbox")).toHaveCount(0);
    await expect(page.getByRole("tab", { name: /Untriaged/ })).toHaveCount(0);
    await expect(page.getByRole("link", { name: "Admin dashboard" })).toHaveAttribute("href", "/admin");
    await page.keyboard.press("Control+k");
    await expect(page.getByRole("searchbox")).toBeFocused();
    await checkScrollBounds(page);
    // An older, slower sort request must not overwrite the latest sort or its loading state.
    let release!: () => void;
    const delayed = new Promise<void>((resolve) => { release = resolve; });
    await page.route("**/api/findings?*", async (route) => {
      if (new URL(route.request().url()).searchParams.get("sort") === "title") await delayed;
      await route.continue();
    });
    const older = page.waitForRequest((request) => new URL(request.url()).searchParams.get("sort") === "title");
    await table.getByRole("button", { name: "Finding", exact: true }).click();
    await older;
    await table.getByRole("button", { name: "Severity", exact: true }).click();
    await expect(table.getByRole("columnheader", { name: /Severity/ })).toHaveAttribute("aria-sort", "descending");
    await expect(table).not.toHaveAttribute("aria-busy", "true");
    const titles = await table.locator("tbody th").allTextContents();
    const oldResponse = page.waitForResponse((response) => new URL(response.url()).searchParams.get("sort") === "title");
    release(); await oldResponse;
    await expect(table.locator("tbody th")).toHaveText(titles);
    await page.unroute("**/api/findings?*");
    await table.getByRole("button", { name: /Severity/ }).click();
    await expect(table.getByRole("columnheader", { name: /Severity/ })).toHaveAttribute("aria-sort", "ascending");
    await page.reload();
    await expect(table.getByRole("columnheader", { name: /Severity/ })).toHaveAttribute("aria-sort", "ascending");
    for (const [label, status] of [["In progress", "in_progress"], ["False positive", "dismissed"]]) {
      await page.getByRole("tab", { name: new RegExp(`^${label}`) }).click();
      await expect(page).toHaveURL(new RegExp(`status=${status}`));
      await expect(table).not.toHaveAttribute("aria-busy", "true");
      await expect(table.locator("tbody td acorn-badge")).toContainText([label]);
    }
    await page.getByRole("tab", { name: /^All findings/ }).click();
    await page.getByRole("searchbox").fill("Account finding 52");
    await expect(table.getByRole("row")).toHaveCount(2);
    await page.getByRole("button", { name: "Select", exact: true }).click();
    const selectedRow = table.getByRole("row").filter({ hasText: "Account finding 52" });
    const selectedBox = page.getByRole("checkbox", { name: "Select Account finding 52", exact: true });
    await selectedRow.getByRole("cell").nth(1).click();
    await expect(selectedBox).toBeChecked();
    await selectedRow.getByText("Account finding 52", { exact: true }).click();
    await expect(selectedBox).not.toBeChecked();
    await selectedRow.focus(); await page.keyboard.press("Space");
    await expect(selectedBox).toBeChecked();
    await selectedBox.uncheck();
    await page.getByRole("checkbox", { name: "Select all findings on this page" }).check();
    await page.route("**/api/findings/list-52", async (route) => {
      if (route.request().method() === "DELETE") await route.fulfill({ status: 503, json: { error: "Archive temporarily unavailable" } });
      else await route.continue();
    });
    page.once("dialog", (dialog) => void dialog.accept());
    await page.getByRole("button", { name: "Archive selected", exact: true }).click();
    await expect(page.getByText("Findings archived: 0 succeeded, 0 skipped, 1 failed.", { exact: true })).toBeVisible();
    await expect(page.getByRole("checkbox", { name: "Select Account finding 52", exact: true })).toBeChecked();
    await page.screenshot({ path: path.join(screenshots, "archive-error.png") });
    await page.unroute("**/api/findings/list-52");
    page.once("dialog", (dialog) => void dialog.accept());
    await page.getByRole("button", { name: "Archive selected", exact: true }).click();
    await expect(page.getByText("Findings archived: 1 succeeded, 0 skipped, 0 failed.", { exact: true })).toBeVisible();
    await page.reload();
    await expect(table).toContainText("No findings match");
    await page.screenshot({ path: path.join(screenshots, "findings-empty.png") });
    const archived = await (await fetch(`${base}/api/findings/list-52`)).json() as Finding;
    assert.ok(archived.archivedAt, "Archive must persist in SQLite after reload");
    await page.getByRole("searchbox").fill("");
    await expect(table.getByRole("row")).toHaveCount(51);
    await page.screenshot({ path: path.join(screenshots, "findings-table.png") });
    await page.locator("main").evaluate((element) => { element.scrollTop = element.scrollHeight; });
    await expect(page.getByRole("navigation", { name: "Findings pagination" })).toBeVisible();
    await checkScrollBounds(page);

    await page.route("**/pull-request-status", (route) => route.fulfill({ json: { status: "merged" } }));
    await page.goto(`${base}/next/findings/${detail.publicNumber}`);
    const player = page.locator("[data-video-player]");
    const video = player.locator("video").first();
    await expect.poll(() => video.evaluate((element) => (element as HTMLVideoElement).duration)).toBeGreaterThan(0);
    await expect(page.getByRole("button", { name: /^(Show|Hide) findings$/ })).toHaveCount(0);
    await expect(page.getByRole("searchbox")).toHaveCount(0);
    await expect(page.getByRole("link", { name: /Linked PR #42/ })).toHaveAttribute("href", "https://github.com/example/customer-app/pull/42");
    await expect(page.getByText("Merged", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Fix this finding with an agent", exact: true }).click();
    await expect(page.getByRole("menuitem", { name: "Fix in Cursor Cloud", exact: true })).toBeDisabled();
    await expect(page.getByRole("menuitem", { name: "Fix in Cursor Cloud", exact: true })).toHaveAttribute("title", /workspace admin must configure/);
    await page.keyboard.press("Escape");
    await checkAgentMenu(page, base, detail);
    await page.reload();
    await page.evaluate(() => { navigator.clipboard.writeText = async () => { throw new DOMException("Clipboard denied", "NotAllowedError"); }; });
    await page.getByRole("button", { name: "Fix this finding with an agent", exact: true }).click();
    await page.getByRole("menuitem", { name: "Copy prompt", exact: true }).click();
    await expect(page.getByText("Could not copy the agent prompt. Check browser clipboard permissions and try again.", { exact: true })).toBeVisible();
    await page.reload();
    await expect(page.getByLabel("Reported behavior").getByText("Keep the saved filter.", { exact: true })).toBeVisible();
    await expect(page.getByRole("region", { name: "Evidence summary" })).toContainText("Synthetic timing fixture only");
    await expect(page.locator("[data-repro-step-marker]")).toHaveCount(2);
    await player.hover();
    await page.locator('[data-repro-step-marker="2"]').hover();
    const tooltip = page.locator('[data-repro-step-tooltip="2"]');
    await expect(tooltip).toHaveCSS("opacity", "1");
    assert.notEqual(await tooltip.evaluate((element) => getComputedStyle(element).backgroundColor), "rgba(0, 0, 0, 0)", "Step labels need a solid contrasting background");
    await page.locator('[data-repro-step-marker="2"]').click();
    await expect.poll(() => video.evaluate((element) => (element as HTMLVideoElement).currentTime)).toBeGreaterThanOrEqual(1.49);
    await page.getByRole("button", { name: "Reported video", exact: true }).click();
    await expect(page.locator("[data-repro-step-marker]")).toHaveCount(0);
    await expect(page.getByRole("region", { name: "Evidence summary" })).toContainText("This requires repeating the selection.");
    await page.getByRole("button", { name: /Repro 1 · Still failing/ }).click();
    await expect(page.locator("[data-repro-step-marker]")).toHaveCount(2);
    await player.focus(); await page.keyboard.press("t");
    await expect(page.getByRole("searchbox")).toHaveCount(1);
    const separator = page.getByRole("separator", { name: "Findings", exact: true });
    const handle = (await separator.boundingBox())!;
    await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
    await page.mouse.down(); await page.mouse.move(handle.x - 300, handle.y + handle.height / 2, { steps: 12 }); await page.mouse.up();
    await expect(page.getByRole("searchbox")).toHaveCount(0);
    await player.focus(); await page.keyboard.press("t");
    await expect(page.getByRole("searchbox")).toHaveCount(1);
    await page.keyboard.press("t");
    await expect(page.getByRole("searchbox")).toHaveCount(0);
    const videoBox = (await video.boundingBox())!;
    const stepsBox = (await page.getByRole("heading", { name: "Reproduction", exact: true }).boundingBox())!;
    assert.ok(stepsBox.x >= videoBox.x + videoBox.width, "Theater mode keeps reproduction steps beside the video");
    await expect(page.locator('p').filter({ hasText: /^Video:.*PR/ })).toHaveCount(0);
    await checkScrollBounds(page);
    await page.screenshot({ path: path.join(screenshots, "finding-theater.png") });
    await page.getByRole("tab", { name: "Details", exact: true }).click();
    await expect(page.getByRole("definition").filter({ hasText: "Logged out" })).toBeVisible();
    await checkScrollBounds(page);
    const currentDetail = await (await fetch(`${base}/api/findings/${videoId}`)).json() as FindingDetail;
    await page.getByRole("button", { name: "Next open finding", exact: true }).click();
    await expect(page).toHaveURL(`${base}/next/findings/${currentDetail.nextOpenFinding!.publicNumber}`);
    await expect(page.getByRole("heading", { level: 1, name: currentDetail.nextOpenFinding!.title, exact: true })).toBeVisible();
    await checkAgentMenu(page, base, currentDetail.nextOpenFinding!);
    let cloudState: FindingFixState = { available: true, eligible: true, run: null };
    let cloudLaunches = 0;
    let cloudFails = false;
    let releaseCloud: (() => void) | undefined;
    const nextDetail = await (await fetch(`${base}/api/findings/${currentDetail.nextOpenFinding!.publicNumber}`)).json() as FindingDetail;
    const cloudRoute = `**/api/findings/${nextDetail.id}/fix`;
    await page.route(cloudRoute, async (route) => {
      if (route.request().method() === "GET") return route.fulfill({ json: cloudState });
      cloudLaunches++;
      if (releaseCloud) await new Promise<void>((resolve) => { releaseCloud = resolve; });
      if (cloudFails) return route.fulfill({ status: 503, json: { error: "Cursor is temporarily unavailable." } });
      await fetch(`${base}/api/findings/${nextDetail.id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ status: "in_progress" }) });
      cloudState = { ...cloudState, run: { status: "running", agentUrl: "https://cursor.com/agents/synthetic-fix", pullRequestUrl: null } };
      return route.fulfill({ status: 201, json: cloudState });
    });
    await page.reload();
    const fixMenu = page.getByRole("button", { name: "Fix this finding with an agent", exact: true });
    const cloudFix = page.getByRole("menuitem", { name: "Fix in Cursor Cloud", exact: true });
    cloudState = { ...cloudState, eligible: false };
    const statusChoice = page.getByRole("combobox", { name: "Status", exact: true });
    await statusChoice.click(); await page.getByRole("option", { name: "Fixed", exact: true }).click();
    await expect(statusChoice).toHaveText("Fixed");
    await fixMenu.click();
    await expect(cloudFix).toHaveAttribute("title", "This finding is already closed.");
    await page.keyboard.press("Escape");
    cloudState = { ...cloudState, eligible: true };
    await statusChoice.click(); await page.getByRole("option", { name: "Open", exact: true }).click();
    await expect(statusChoice).toHaveText("Open");
    await fixMenu.click(); await expect(cloudFix).toBeEnabled(); await cloudFix.click();
    await fixMenu.click();
    await expect(page.getByRole("menuitem", { name: "View Cursor Cloud fix", exact: true })).toHaveAttribute("href", "https://cursor.com/agents/synthetic-fix");
    await expect(cloudFix).toBeDisabled();
    await expect(statusChoice).toHaveText("In progress");
    assert.equal(cloudLaunches, 1);
    await page.reload(); await fixMenu.click();
    await expect(page.getByRole("menuitem", { name: "View Cursor Cloud fix", exact: true })).toHaveAttribute("target", "_blank");
    await page.keyboard.press("Escape");
    cloudState = { ...cloudState, run: null }; cloudFails = true;
    await page.reload(); await fixMenu.click(); await expect(cloudFix).toBeEnabled(); await cloudFix.click();
    await expect(page.getByText("Cursor is temporarily unavailable.", { exact: true })).toBeVisible();
    await fixMenu.click(); await expect(cloudFix).toBeDisabled();
    cloudState = { ...cloudState, run: { status: "unknown", agentUrl: null, pullRequestUrl: null } };
    await page.reload(); await fixMenu.click();
    await expect(cloudFix).toBeDisabled();
    await expect(cloudFix).toHaveAttribute("title", "Launch status is unknown. Check Cursor before retrying.");
    cloudState = { ...cloudState, run: null };
    await page.reload(); await fixMenu.click(); await expect(cloudFix).toBeEnabled();
    releaseCloud = () => {};
    await cloudFix.click();
    await expect.poll(() => cloudLaunches).toBe(3);
    await page.goto(`${base}/next/findings/${detail.publicNumber}`);
    releaseCloud!(); releaseCloud = undefined;
    await expect(page.getByRole("heading", { level: 1, name: detail.title, exact: true })).toBeVisible();
    await expect(page.getByText("Cursor is temporarily unavailable.", { exact: true })).toHaveCount(0);
    await page.goto(`${base}/next/findings/${currentDetail.nextOpenFinding!.publicNumber}`);
    await expect(page.getByRole("heading", { level: 1, name: currentDetail.nextOpenFinding!.title, exact: true })).toBeVisible();
    await page.keyboard.press("t");
    await expect(page.getByRole("searchbox")).toHaveCount(1);
    await page.keyboard.press("t");
    await expect(page.getByRole("searchbox")).toHaveCount(0);
    await page.setViewportSize({ width: 1024, height: 768 });
    await checkScrollBounds(page);
    await page.goto(`${base}/findings/${detail.publicNumber}`);
    await expect(page.locator("[data-repro-step-marker]")).toHaveCount(2);
    await checkAgentMenu(page, base, detail);
    await page.route("**/api/session", (route) => route.fulfill({ json: { accessControl: true, authenticated: true, authMode: "cloudflare-access", user: { email: "reader@example.test", name: "Reader", role: "read_only" } } }));
    await page.goto(`${base}/next`);
    await expect(table.getByRole("row")).toHaveCount(51);
    await expect(page.getByRole("button", { name: "Select", exact: true })).toHaveCount(0);
    await expect(page.getByRole("link", { name: "Admin dashboard" })).toHaveCount(0);
    await page.goto(`${base}/next/findings/${currentDetail.nextOpenFinding!.publicNumber}`);
    await fixMenu.click();
    await expect(cloudFix).toBeDisabled();
    await expect(cloudFix).toHaveAttribute("title", "Reviewer access is required to launch a cloud fix.");
    assert.equal(cloudLaunches, 3);
  } finally { await browser.close(); }
}, false, true);
console.log(`New-view findings sorting, stale requests, selection, archive persistence, tabs, theater, markers, PR links, agent menus, Cursor Cloud fixes, navigation and scroll bounds passed. Screenshots: ${screenshots}`);
