import { defineConfig } from "@playwright/test";
import { resolveReproBrowserConfig } from "./repro-browser-config.js";

const DEFAULT_TIMEOUT_SECONDS = 120;
const timeoutSeconds = Number(process.env.QA_REPRO_TIMEOUT_SECONDS || DEFAULT_TIMEOUT_SECONDS);
const { executablePath, launchArguments, slowMotionMs, useNativeVideo, videoSize } = resolveReproBrowserConfig();

export default defineConfig({
  testDir: process.env.QA_REPRO_TEST_DIR || ".",
  timeout: timeoutSeconds * 1000,
  reporter: "line",
  outputDir: process.env.QA_REPRO_OUTPUT_DIR || "data/artifacts/runs/playwright-output",
  use: {
    headless: useNativeVideo,
    launchOptions: {
      slowMo: slowMotionMs,
      args: launchArguments,
      ...(executablePath ? { executablePath } : {})
    },
    storageState: process.env.PLAYWRIGHT_STORAGE_STATE || undefined,
    viewport: videoSize,
    trace: { mode: "on", screenshots: false },
    video: useNativeVideo ? { mode: "on", size: videoSize } : "off"
  }
});
