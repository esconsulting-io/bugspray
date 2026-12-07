import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { prepareReproScript, runChildProcess } from "./index.js";

const runDir = mkdtempSync(path.join(tmpdir(), "bugspray-annotation-mask-"));
try {
  const script = prepareReproScript(Buffer.from(`
    import { expect, test } from "@playwright/test";
    test("keeps live annotation roots usable after frontend DOM IDs expire", async ({ page }) => {
      await page.goto("data:text/html,<h1>Invoice ready</h1>");
      await expect(page.getByRole("heading", { name: "Invoice ready" })).toBeVisible();
      await page.reload();
      await expect(page.getByRole("heading", { name: "Invoice ready" })).toBeVisible();
    });
  `), "annotation-mask.spec.mjs", runDir);
  const cursorPath = path.join(runDir, "bugspray-video-cursor.mjs");
  const source = readFileSync(cursorPath, "utf8");
  const snapshot = "const shadowRoots = annotationShadowRoots(root);";
  assert.equal(source.split(snapshot).length, 2, "the test must invalidate IDs after the annotation snapshot");
  // Clear frontend IDs while keeping the actual annotation DOM alive.
  chmodSync(cursorPath, 0o600);
  writeFileSync(cursorPath, source.replace(snapshot, `${snapshot}
    await cdp.send("DOM.disable");
    await cdp.send("DOM.enable");`));
  await runChildProcess([
    path.resolve("node_modules/@playwright/test/cli.js"), "test", script,
    "--config", path.resolve("playwright.repro.config.ts"), "--workers", "1"
  ], {
    QA_REPRO_USE_NATIVE_VIDEO: "1",
    QA_REPRO_TEST_DIR: runDir,
    QA_REPRO_OUTPUT_DIR: path.join(runDir, "output"),
    QA_REPRO_TIMEOUT_SECONDS: "60"
  }, { timeoutMs: 90_000, maxBufferBytes: 1024 * 1024, label: "Annotation DOM identity regression" });
} finally {
  rmSync(runDir, { recursive: true, force: true });
}
console.log("annotation mask identity self-check passed");
