import { defineConfig } from "@playwright/test";
import fs from "node:fs";

const DEFAULT_TIMEOUT_SECONDS = 120;
const DEFAULT_REPRO_VIDEO_SIZE = { width: 2048, height: 1152 };
const REPRO_SLOW_MOTION_MS = 1500;
const BROWSER_WINDOW_ORIGIN = { x: 0, y: 0 };
const timeoutSeconds = Number(process.env.QA_REPRO_TIMEOUT_SECONDS || DEFAULT_TIMEOUT_SECONDS);
const useNativeVideo = process.env.QA_REPRO_USE_NATIVE_VIDEO === "1";
const executablePath =
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ||
  ["/usr/bin/google-chrome-stable", "/usr/bin/google-chrome", "/snap/bin/chromium"].find((candidate) =>
    fs.existsSync(candidate)
  );
const reproVideoSize = {
  width: Number(process.env.QA_REPRO_VIDEO_WIDTH || DEFAULT_REPRO_VIDEO_SIZE.width),
  height: Number(process.env.QA_REPRO_VIDEO_HEIGHT || DEFAULT_REPRO_VIDEO_SIZE.height)
};

export default defineConfig({
  testDir: process.env.QA_REPRO_TEST_DIR || ".",
  timeout: timeoutSeconds * 1000,
  reporter: "line",
  outputDir: process.env.QA_REPRO_OUTPUT_DIR || "data/artifacts/runs/playwright-output",
  use: {
    headless: useNativeVideo,
    launchOptions: {
      slowMo: REPRO_SLOW_MOTION_MS,
      args: [
        `--window-position=${BROWSER_WINDOW_ORIGIN.x},${BROWSER_WINDOW_ORIGIN.y}`,
        `--window-size=${reproVideoSize.width},${reproVideoSize.height}`
      ],
      ...(executablePath ? { executablePath } : {})
    },
    storageState: process.env.PLAYWRIGHT_STORAGE_STATE || undefined,
    viewport: reproVideoSize,
    trace: { mode: "on", screenshots: false },
    video: useNativeVideo ? { mode: "on", size: reproVideoSize } : "off"
  }
});
