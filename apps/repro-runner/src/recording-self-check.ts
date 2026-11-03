import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chownSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  REPRO_VIDEO_CONFIG,
  prepareReproScript,
  runChildProcess,
  startReproRecording,
  trimRecordedVideos,
  videoTrimDuration
} from "./index.js";

const captureRoot = process.env.QA_REPRO_RECORDING_SELF_CHECK_DIR || tmpdir();
const captureDir = mkdtempSync(path.join(captureRoot, "bugspray-recording-self-check-"));
const PLAYWRIGHT_SELF_CHECK_TIMEOUT_MS = 90_000;
const NATIVE_VIDEO_SELF_CHECK_TIMEOUT_MS = 30_000;
const PLAYWRIGHT_SELF_CHECK_BUFFER_BYTES = 1024 * 1024;
const RIPPLE_VIDEO_SAMPLE = {
  framesPerSecond: 5,
  cropWidth: 600,
  cropHeight: 340,
  width: 150,
  height: 85,
  maximumBytes: 16 * 1024 * 1024,
  minimumRed: 180,
  maximumOtherChannel: 140,
  minimumChannelDifference: 60,
  minimumFirstRippleMs: 1_600
} as const;
const FINAL_FRAME_SAMPLE = {
  width: 16,
  height: 9,
  seekWindowSeconds: 1,
  minimumAverageLuma: 100
} as const;
const recordingTest = `
import { expect, test } from "@playwright/test";

test.use({ locale: "fr-FR", timezoneId: "UTC" });

const fixture = encodeURIComponent(\`
  <!doctype html>
  <html>
    <body style="margin:0;background:#f8fafc;font:32px sans-serif">
      <label for="attempts">Maximum attempts</label>
      <input id="attempts" value="3" style="display:block;margin:40px;width:400px;height:80px;font-size:32px">
      <button type="button" style="margin:40px;width:300px;height:80px;font-size:32px">Save</button>
      <div style="height:1400px"></div>
      <button type="button" style="margin:40px;width:400px;height:80px;font-size:32px">Save below fold</button>
      <div style="height:1400px"></div>
      <p data-testid="evidence" style="margin:40px">Expected result</p>
    </body>
  </html>
\`);

test("keeps native browser zoom, synthetic actions, and real clicks synchronized", async ({ context, page }) => {
  const pageErrors: string[] = [];
  const actionTargets = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.exposeFunction("recordBugsprayActionTarget", (target) => actionTargets.push(target));
  await page.addInitScript(() => {
    window.addEventListener("bugspray-video-action-target", (event) => {
      void globalThis.recordBugsprayActionTarget(event.detail);
    });
  });
  expect(context.pages()).toEqual([page]);
  await context.route("https://storage.test/**", async (route) => {
    const isStart = new URL(route.request().url()).pathname === "/start";
    await route.fulfill({
      contentType: "text/html",
      body: isStart ? '<a href="/fixture">Open fixture</a>' : decodeURIComponent(fixture)
    });
  });
  await page.goto("https://storage.test/start");
  expect(await page.evaluate(() => document.cookie)).toContain("bugspray-auth=ready");
  expect(await page.evaluate(() => localStorage.getItem("bugspray-state"))).toBe("restored");
  expect(await page.evaluate(() => navigator.language)).toBe("fr-FR");
  expect(await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone)).toBe("UTC");
  await page.getByRole("link", { name: "Open fixture" }).click();
  const cdp = await context.newCDPSession(page);
  const nativeZoomController = context.serviceWorkers().find((worker) => worker.url().startsWith("chrome-extension://"));
  const nativeZoomFactor = await nativeZoomController?.evaluate(() => globalThis.bugsprayRecordingZoom?.factor);
  expect(nativeZoomFactor).toBeGreaterThan(1);
  await expect.poll(async () => (await cdp.send("Page.getLayoutMetrics")).cssVisualViewport.zoom)
    .toBeCloseTo(nativeZoomFactor, 1);
  await expect.poll(() => page.evaluate(() => window.visualViewport?.scale)).toBeCloseTo(1, 1);
  await expect.poll(() => page.evaluate(() => window.devicePixelRatio)).toBeCloseTo(nativeZoomFactor, 1);
  await expect.poll(() => page.evaluate(() => window.innerWidth)).toBeLessThan(${REPRO_VIDEO_CONFIG.width});
  await expect.poll(() => page.evaluate(() => matchMedia("(max-width: 1900px)").matches)).toBe(true);
  await expect.poll(async () => nativeZoomController?.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    return tab?.id === undefined ? undefined : (await chrome.tabs.getZoomSettings(tab.id)).scope;
  })).toBe("per-tab");
  const cursor = page.locator("[data-bugspray-video-cursor]");
  const expectLastVisualTargetInside = async (target) => {
    const bounds = await target.boundingBox();
    expect(bounds).not.toBeNull();
    const point = actionTargets.at(-1);
    expect(point.x).toBeGreaterThanOrEqual(bounds.x);
    expect(point.x).toBeLessThanOrEqual(bounds.x + bounds.width);
    expect(point.y).toBeGreaterThanOrEqual(bounds.y);
    expect(point.y).toBeLessThanOrEqual(bounds.y + bounds.height);
  };

  await page.getByLabel("Maximum attempts").fill("touchpoints");
  await expect.poll(() => cursor.getAttribute("data-bugspray-video-ripple")).toBe("1");
  await expect.poll(() => cursor.getAttribute("data-bugspray-video-typing")).toBe("1");

  const saveButton = page.getByRole("button", { name: "Save", exact: true });
  const saveTargetCount = actionTargets.length;
  await saveButton.click();
  await expect.poll(() => cursor.getAttribute("data-bugspray-video-ripple")).toBe("2");
  await expect.poll(() => actionTargets.length).toBeGreaterThan(saveTargetCount);
  await expectLastVisualTargetInside(saveButton);

  await page.reload();
  await expect.poll(async () => (await cdp.send("Page.getLayoutMetrics")).cssVisualViewport.zoom)
    .toBeCloseTo(nativeZoomFactor, 1);
  await expect.poll(async () => nativeZoomController?.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    return tab?.id === undefined ? undefined : (await chrome.tabs.getZoomSettings(tab.id)).scope;
  })).toBe("per-tab");
  const restoredInput = page.getByLabel("Maximum attempts");
  const restoredCursor = page.locator("[data-bugspray-video-cursor]");
  // Filling the existing value does not produce a typing animation.
  await restoredInput.fill("4");
  await expect.poll(() => restoredCursor.getAttribute("data-bugspray-video-ripple")).toBe("1");
  await expect.poll(() => restoredCursor.getAttribute("data-bugspray-video-typing")).toBe("1");

  await restoredInput.fill("30");
  await expect.poll(() => restoredCursor.getAttribute("data-bugspray-video-ripple")).toBe("2");
  await expect.poll(() => restoredCursor.getAttribute("data-bugspray-video-typing")).toBe("2");

  await restoredInput.pressSequentially("45");
  await expect(restoredInput).toHaveValue("4530");
  await expect.poll(() => restoredCursor.getAttribute("data-bugspray-video-ripple")).toBe("3");

  await restoredInput.click();
  await expect.poll(() => restoredCursor.getAttribute("data-bugspray-video-ripple")).toBe("4");
  await expect(restoredInput).toBeFocused();
  await page.keyboard.type("6");
  await expect(restoredInput).toHaveValue("45306");
  await expect.poll(() => restoredCursor.getAttribute("data-bugspray-video-ripple")).toBe("4");

  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect.poll(() => restoredCursor.getAttribute("data-bugspray-video-ripple")).toBe("5");

  await page.evaluate(() => {
    document.documentElement.dataset.bugsprayScrollSamples = "0";
    document.documentElement.dataset.bugsprayScrollStartedAt = "";
    document.documentElement.dataset.bugsprayScrollFinishedAt = "";
    document.documentElement.dataset.bugsprayTypingAtFirstScroll = "";
    document.addEventListener("scroll", () => {
      const now = String(performance.now());
      if (!document.documentElement.dataset.bugsprayScrollStartedAt) {
        document.documentElement.dataset.bugsprayScrollStartedAt = now;
      }
      document.documentElement.dataset.bugsprayScrollFinishedAt = now;
      if (!document.documentElement.dataset.bugsprayTypingAtFirstScroll) {
        document.documentElement.dataset.bugsprayTypingAtFirstScroll =
          document.querySelector("[data-bugspray-video-cursor]")?.getAttribute("data-bugspray-video-typing") || "0";
      }
      const samples = Number(document.documentElement.dataset.bugsprayScrollSamples);
      document.documentElement.dataset.bugsprayScrollSamples = String(samples + 1);
    }, { capture: true, passive: true });
  });
  await restoredInput.fill("21");
  const belowFoldButton = page.getByRole("button", { name: "Save below fold" });
  const belowFoldTargetCount = actionTargets.length;
  await belowFoldButton.click();
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.bugsprayTypingAtFirstScroll)).toBe("3");
  await expect.poll(() => page.evaluate(() => Number(document.documentElement.dataset.bugsprayScrollSamples))).toBeGreaterThan(1);
  await expect.poll(() => page.evaluate(() =>
    Number(document.documentElement.dataset.bugsprayScrollFinishedAt) -
    Number(document.documentElement.dataset.bugsprayScrollStartedAt)
  )).toBeGreaterThan(900);
  await expect.poll(() => restoredCursor.getAttribute("data-bugspray-video-ripple")).toBe("7");
  await expect.poll(() => actionTargets.length).toBeGreaterThan(belowFoldTargetCount);
  await expectLastVisualTargetInside(belowFoldButton);

  await page.evaluate(() => {
    document.documentElement.dataset.bugsprayScrollSamples = "0";
    document.documentElement.dataset.bugsprayScrollStartedAt = "";
    document.documentElement.dataset.bugsprayScrollFinishedAt = "";
  });
  const evidence = page.getByTestId("evidence");
  await evidence.scrollIntoViewIfNeeded();
  await expect.poll(() => page.evaluate(() => Number(document.documentElement.dataset.bugsprayScrollSamples))).toBeGreaterThan(1);
  await expect.poll(() => page.evaluate(() =>
    Number(document.documentElement.dataset.bugsprayScrollFinishedAt) -
    Number(document.documentElement.dataset.bugsprayScrollStartedAt)
  )).toBeGreaterThan(900);
  await expect(evidence).toBeInViewport({ ratio: 1 });
  expect(pageErrors).toEqual([]);

  await test.step("Cleanup", async () => {
    await page.evaluate(() => {
      document.documentElement.innerHTML = "";
      document.documentElement.style.background = "black";
    });
    await page.waitForTimeout(1000);
  });
});
`;

const nativeVideoTest = `
import defaultTest, { expect, test } from "@playwright/test";

test("loads native zoom in Chromium's real headless mode", async ({ context, page }) => {
  expect(defaultTest).toBe(test);
  expect(context.pages()).toEqual([page]);
  await page.goto("data:text/html,<main>native video zoom</main>");
  const cdp = await context.newCDPSession(page);
  const nativeZoomController = context.serviceWorkers().find((worker) => worker.url().startsWith("chrome-extension://"));
  if (!nativeZoomController) throw new Error("The native zoom controller did not start.");
  const nativeZoomFactor = await nativeZoomController.evaluate(() => globalThis.bugsprayRecordingZoom?.factor);
  expect(nativeZoomFactor).toBeGreaterThan(1);
  await expect.poll(async () => (await cdp.send("Page.getLayoutMetrics")).cssVisualViewport.zoom)
    .toBeCloseTo(nativeZoomFactor, 1);

  await page.goto("data:text/html," + encodeURIComponent('<div contenteditable="true" aria-label="Message"></div>'));
  const editor = page.getByLabel("Message");
  const cursor = page.locator("[data-bugspray-video-cursor]");
  await editor.fill("Review the agenda.\\nInclude the action items.");
  await page.evaluate(async () => {
    document.querySelector('[contenteditable="true"]')?.dispatchEvent(
      new InputEvent("input", { bubbles: true, data: "Include the action items." })
    );
    await document.querySelector("[data-bugspray-video-cursor]")?.bugsprayVideoActionsFinished?.();
  });
  await expect(cursor).toHaveAttribute("data-bugspray-video-typing", "1");
});
`;

try {
  if (process.getuid?.() === 0) {
    const owner = statSync(captureRoot);
    chownSync(captureDir, owner.uid, owner.gid);
  }

  const outputDir = path.join(captureDir, "output");
  mkdirSync(outputDir);
  const storageStatePath = path.join(captureDir, "storage-state.json");
  writeFileSync(storageStatePath, JSON.stringify({
    cookies: [{
      name: "bugspray-auth",
      value: "ready",
      domain: "storage.test",
      path: "/",
      expires: -1,
      httpOnly: false,
      secure: true,
      sameSite: "Lax"
    }],
    origins: [{
      origin: "https://storage.test",
      localStorage: [{ name: "bugspray-state", value: "restored" }]
    }]
  }));
  const timingPath = path.join(captureDir, "video-start.json");
  const scriptPath = prepareReproScript(Buffer.from(recordingTest), "recording.spec.ts", captureDir);
  const recording = await startReproRecording(captureDir);
  try {
    await runChildProcess(
      [path.resolve("node_modules/@playwright/test/cli.js"), "test", scriptPath, "--config", path.resolve("playwright.repro.config.ts")],
      {
        DISPLAY: recording.display,
        QA_REPRO_OUTPUT_DIR: outputDir,
        QA_REPRO_TEST_DIR: captureDir,
        QA_REPRO_TIMEOUT_SECONDS: String(PLAYWRIGHT_SELF_CHECK_TIMEOUT_MS / 1000),
        QA_REPRO_VIDEO_WIDTH: String(REPRO_VIDEO_CONFIG.width),
        QA_REPRO_VIDEO_HEIGHT: String(REPRO_VIDEO_CONFIG.height),
        QA_REPRO_VIDEO_START_PATH: timingPath,
        PLAYWRIGHT_STORAGE_STATE: storageStatePath
      },
      {
        timeoutMs: PLAYWRIGHT_SELF_CHECK_TIMEOUT_MS,
        maxBufferBytes: PLAYWRIGHT_SELF_CHECK_BUFFER_BYTES,
        label: "Playwright recording self-check"
      }
    );
  } finally {
    await recording.stop(outputDir);
  }
  assert.deepEqual(await trimRecordedVideos(outputDir, timingPath, recording.readyAt), []);

  const nativeVideoDir = path.join(captureDir, "native-video");
  const nativeVideoOutputDir = path.join(nativeVideoDir, "output");
  mkdirSync(nativeVideoDir);
  mkdirSync(nativeVideoOutputDir);
  if (process.getuid?.() === 0) {
    const owner = statSync(captureDir);
    chownSync(nativeVideoDir, owner.uid, owner.gid);
    chownSync(nativeVideoOutputDir, owner.uid, owner.gid);
  }
  const nativeVideoScriptPath = prepareReproScript(Buffer.from(nativeVideoTest), "native-video.spec.ts", nativeVideoDir);
  await runChildProcess(
    [path.resolve("node_modules/@playwright/test/cli.js"), "test", nativeVideoScriptPath, "--config", path.resolve("playwright.repro.config.ts")],
    {
      QA_REPRO_OUTPUT_DIR: nativeVideoOutputDir,
      QA_REPRO_TEST_DIR: nativeVideoDir,
      QA_REPRO_TIMEOUT_SECONDS: String(NATIVE_VIDEO_SELF_CHECK_TIMEOUT_MS / 1000),
      QA_REPRO_USE_NATIVE_VIDEO: "1",
      QA_REPRO_VIDEO_WIDTH: String(REPRO_VIDEO_CONFIG.width),
      QA_REPRO_VIDEO_HEIGHT: String(REPRO_VIDEO_CONFIG.height)
    },
    {
      timeoutMs: NATIVE_VIDEO_SELF_CHECK_TIMEOUT_MS,
      maxBufferBytes: PLAYWRIGHT_SELF_CHECK_BUFFER_BYTES,
      label: "Playwright native-video self-check"
    }
  );
  assert.equal(
    readdirSync(nativeVideoOutputDir, { recursive: true }).filter((entry) => String(entry).endsWith(".webm")).length,
    1,
    "native video should retain exactly one page recording"
  );

  const videoPath = path.join(outputDir, REPRO_VIDEO_CONFIG.captureFilename);
  const timing = JSON.parse(readFileSync(timingPath, "utf8")) as { firstActionAt?: number; videoEndedAt?: number };
  assert.ok(Number.isFinite(timing.videoEndedAt), "recording timing should include the last visible frame timestamp");
  assert.ok(statSync(videoPath).size > 0, "display capture should produce a non-empty MP4");
  const probe = JSON.parse(execFileSync("ffprobe", [
    "-v", "error",
    "-select_streams", "v:0",
    "-show_entries", "stream=width,height,avg_frame_rate:format=duration",
    "-of", "json",
    videoPath
  ], { encoding: "utf8" })) as {
    streams?: Array<{ width?: number; height?: number; avg_frame_rate?: string }>;
    format?: { duration?: string };
  };
  const stream = probe.streams?.[0];
  assert.equal(stream?.width, REPRO_VIDEO_CONFIG.width);
  assert.equal(stream?.height, REPRO_VIDEO_CONFIG.height);
  const [rateNumerator, rateDenominator] = String(stream?.avg_frame_rate).split("/").map(Number);
  assert.equal(rateNumerator / rateDenominator, REPRO_VIDEO_CONFIG.framesPerSecond);
  assert.ok(Number(probe.format?.duration) > 0, "display capture should have a positive duration");

  const finalFrame = execFileSync("ffmpeg", [
    "-v", "error", "-sseof", String(-FINAL_FRAME_SAMPLE.seekWindowSeconds), "-i", videoPath,
    "-vf", `scale=${FINAL_FRAME_SAMPLE.width}:${FINAL_FRAME_SAMPLE.height},format=gray`,
    "-f", "rawvideo", "-"
  ]);
  const bytesPerFinalFrame = FINAL_FRAME_SAMPLE.width * FINAL_FRAME_SAMPLE.height;
  assert.ok(finalFrame.length >= bytesPerFinalFrame, "captured MP4 should expose a final frame");
  const finalFrameBytes = finalFrame.subarray(finalFrame.length - bytesPerFinalFrame);
  const averageFinalFrameLuma = finalFrameBytes.reduce((total, value) => total + value, 0) / finalFrameBytes.length;
  assert.ok(
    averageFinalFrameLuma >= FINAL_FRAME_SAMPLE.minimumAverageLuma,
    `captured MP4 should end on the visible page instead of a black frame; ` +
      `average luma=${averageFinalFrameLuma}, duration=${probe.format?.duration}, ` +
      `expected duration=${videoTrimDuration(recording.readyAt, timing) / 1000}`
  );

  const sampledFrames = execFileSync("ffmpeg", [
    "-v", "error", "-i", videoPath,
    "-vf", `fps=${RIPPLE_VIDEO_SAMPLE.framesPerSecond},crop=${RIPPLE_VIDEO_SAMPLE.cropWidth}:${RIPPLE_VIDEO_SAMPLE.cropHeight}:0:0,scale=${RIPPLE_VIDEO_SAMPLE.width}:${RIPPLE_VIDEO_SAMPLE.height}:flags=neighbor,format=rgb24`,
    "-f", "rawvideo", "-"
  ], { maxBuffer: RIPPLE_VIDEO_SAMPLE.maximumBytes });
  const bytesPerFrame = RIPPLE_VIDEO_SAMPLE.width * RIPPLE_VIDEO_SAMPLE.height * 3;
  let firstRippleFrame = -1;
  for (let offset = 0; offset + bytesPerFrame <= sampledFrames.length && firstRippleFrame < 0; offset += bytesPerFrame) {
    for (let pixel = offset; pixel < offset + bytesPerFrame; pixel += 3) {
      const red = sampledFrames[pixel];
      const green = sampledFrames[pixel + 1];
      const blue = sampledFrames[pixel + 2];
      if (red >= RIPPLE_VIDEO_SAMPLE.minimumRed &&
          green <= RIPPLE_VIDEO_SAMPLE.maximumOtherChannel &&
          blue <= RIPPLE_VIDEO_SAMPLE.maximumOtherChannel &&
          red - green >= RIPPLE_VIDEO_SAMPLE.minimumChannelDifference &&
          red - blue >= RIPPLE_VIDEO_SAMPLE.minimumChannelDifference) {
        firstRippleFrame = offset / bytesPerFrame;
        break;
      }
    }
  }
  assert.ok(firstRippleFrame >= 0, "captured MP4 should visibly contain the styled red click ripple");
  assert.ok(
    firstRippleFrame / RIPPLE_VIDEO_SAMPLE.framesPerSecond * 1000 >= RIPPLE_VIDEO_SAMPLE.minimumFirstRippleMs,
    "captured MP4 should preserve the opening hold and cursor glide before its first ripple"
  );
} finally {
  rmSync(captureDir, { recursive: true, force: true });
}

console.log("repro recording self-check passed");
