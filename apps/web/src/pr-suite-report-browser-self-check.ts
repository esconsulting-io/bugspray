import assert from "node:assert/strict";
import { chromium, expect } from "@playwright/test";
import { mkdtemp, writeFile, rm, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { syntheticPrSuiteReport } from "../../server/src/pr-suite-report-self-check-fixture.js";
import { availablePort, startTestServer, waitForServer } from "../../server/src/self-check-utils.js";
const root = path.resolve(import.meta.dirname, "../../.."), directory = await mkdtemp(path.join(tmpdir(), "bugspray-pr-report-"));
const { report, run } = await syntheticPrSuiteReport();
await writeFile(path.join(directory, "ui-preview.json"), JSON.stringify({ "/api/settings": {}, [`/api/pr-runs/${run.id}`]: run, [`/api/pr-runs/${run.id}/suite-validation`]: report }));
const port = await availablePort(), base = `http://127.0.0.1:${port}`;
const server = startTestServer(root, { PORT: String(port), HOST: "127.0.0.1", NODE_ENV: "development", QA_SUITE_API_ONLY: "0", QA_SUITE_DATA_DIR: directory, BUGSPRAY_UI_PREVIEW: "1", BUGSPRAY_ENABLE_REPRO_EXECUTION: "0", QA_SUITE_TOKEN: "", BUGSPRAY_ADMIN_PASSWORD: "" });
const output = process.env.PR_SUITE_QA_OUTPUT || path.join(tmpdir(), "bugspray-pr-report-qa");
await mkdir(output, { recursive: true });
try {
  await waitForServer(server.child, base, server.output);
  assert.equal((await fetch(`${base}/api/settings`)).status, 200);
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 1000 } });
    const errors: string[] = []; page.on("pageerror", e => {
      // Concurrent local previews share Vite's development HMR port. A reload can close
      // that transport before it opens; retain every error from application code.
      if (e.message === "WebSocket closed without opened." && e.stack?.includes("/@vite/client:")) return;
      errors.push(e.stack || e.message);
    });
    await page.goto(`${base}/pr-runs/${run.id}`);
    const section = page.getByTestId("pr-suite-validation");
    await expect(section.getByText("Observation mode", { exact: true })).toBeVisible();
    await expect(page.getByText("Finding replay gate", { exact: true })).toBeVisible();
    await expect(page.getByText("Advisory browser observations", { exact: true })).toBeVisible();
    await expect(page.getByText("Deterministic finding replay", { exact: true })).toBeVisible();
    await section.locator("summary").filter({ hasText: /^Plan [a-f0-9]{12}/ }).click();
    await expect(section.getByText("Mandatory smoke", { exact: true })).toBeVisible();
    await expect(section.getByText("Agent addition", { exact: true })).toHaveCount(2);
    await expect(section.getByText("Agent addition", { exact: true }).first()).toBeVisible();
    await section.getByText("Exact historical workflow definitions", { exact: true }).click();
    await expect(section.getByText(/Original saved expectation/)).toBeVisible();
    await expect(section.getByRole("link", { name: /^Workflow / })).toHaveAttribute("href", /definitionId=22222222/);
    const firstTable = section.getByRole("table").first();
    await expect(firstTable.getByRole("row").filter({ hasText: "not-executed" }).getByText("Not run", { exact: true })).toBeVisible();
    await expect(firstTable.getByRole("row").filter({ hasText: "smoke" }).getByText("Passed", { exact: true })).toBeVisible();
    const stale = section.locator("section").filter({ hasText: "Attempt 1" }).last();
    await expect(stale.getByText("Superseded", { exact: true }).first()).toBeVisible();
    assert.equal(await stale.getByText("Passed", { exact: true }).count(), 0, "historical pass is text provenance, not a current pass badge");
    await page.screenshot({ path: path.join(output, "pr-suite-desktop.png"), fullPage: true });
    await page.setViewportSize({ width: 390, height: 844 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), true, "mobile content must stay inside the viewport");
    await section.getByText("Plan identity, evidence and budgets", { exact: true }).focus();
    await page.keyboard.press("Enter");
    await expect(section.getByText("Plan identity, evidence and budgets", { exact: true }).locator("..")).toHaveAttribute("open", "");
    await page.screenshot({ path: path.join(output, "pr-suite-mobile.png"), fullPage: true });
    await page.route("**/suite-validation", route => route.fulfill({ status: 503, json: { error: "Synthetic unavailable provider" } }));
    await page.reload();
    await expect(page.getByRole("alert").filter({ hasText: "No suite pass can be established" })).toBeVisible();
    await expect(page.getByText("Deterministic finding replay", { exact: true })).toBeVisible();
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
} finally { server.child.kill("SIGTERM"); await new Promise<void>(resolve => server.child.exitCode !== null ? resolve() : server.child.once("exit", () => resolve())); await rm(directory, { recursive: true, force: true }); }
console.log(`PR report browser checks passed; synthetic screenshots: ${output}`);
