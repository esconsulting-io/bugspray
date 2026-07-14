import { defineConfig } from "@playwright/test";
import fs from "node:fs";

const timeoutSeconds = Number(process.env.QA_REPRO_TIMEOUT_SECONDS || 120);
const executablePath =
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ||
  ["/usr/bin/google-chrome-stable", "/usr/bin/google-chrome", "/snap/bin/chromium"].find((candidate) =>
    fs.existsSync(candidate)
  );
const actionAnnotations = {
  cursor: "none" as const,
  duration: 1200,
  fontSize: 28
};

export default defineConfig({
  testDir: process.env.QA_REPRO_TEST_DIR || ".",
  timeout: timeoutSeconds * 1000,
  reporter: "line",
  outputDir: process.env.QA_REPRO_OUTPUT_DIR || "data/artifacts/runs/playwright-output",
  use: {
    launchOptions: { slowMo: 500, ...(executablePath ? { executablePath } : {}) },
    storageState: process.env.PLAYWRIGHT_STORAGE_STATE || undefined,
    trace: "on",
    video: {
      mode: "on",
      size: { width: 1280, height: 720 },
      show: {
        actions: actionAnnotations
      }
    }
  }
});
