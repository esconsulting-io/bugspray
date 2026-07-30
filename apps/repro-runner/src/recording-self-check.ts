import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chownSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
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
const PLAYWRIGHT_SELF_CHECK_TIMEOUT_MS = 60_000;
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
const EVIDENCE_VIDEO_SAMPLE = {
  width: 512,
  height: 288,
  seekSeconds: 0.5,
  minimumYellowPixels: 8,
  minimumRed: 180,
  minimumGreen: 150,
  maximumBlue: 120,
  maximumRedGreenDifference: 100,
  minimumGreenBlueDifference: 60
} as const;
const recordingTest = `
import { expect, test } from "@playwright/test";

const fixture = encodeURIComponent(\`
  <!doctype html>
  <html>
    <body style="margin:0;background:#f8fafc;font:32px sans-serif">
      <p style="margin:40px">Total: <strong id="evidence-number" style="font-size:12px">$12</strong></p>
      <label for="attempts">Maximum attempts</label>
      <input id="attempts" value="3" style="display:block;margin:40px;width:400px;height:80px;font-size:32px">
      <button type="button" style="margin:40px;width:300px;height:80px;font-size:32px">Save</button>
      <div style="height:1400px"></div>
      <button type="button" style="margin:40px;width:400px;height:80px;font-size:32px">Save below fold</button>
    </body>
  </html>
\`);

test("keeps synthetic and real clicks synchronized", async ({ page }) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.goto(\`data:text/html,\${fixture}\`);
  const cursor = page.locator("[data-bugspray-video-cursor]");

  await page.getByLabel("Maximum attempts").fill("21");
  await expect.poll(() => cursor.getAttribute("data-bugspray-video-ripple")).toBe("1");
  await expect.poll(() => cursor.getAttribute("data-bugspray-video-typing")).toBe("1");

  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect.poll(() => cursor.getAttribute("data-bugspray-video-ripple")).toBe("2");

  await page.reload();
  const restoredInput = page.getByLabel("Maximum attempts");
  const restoredCursor = page.locator("[data-bugspray-video-cursor]");
  await restoredInput.fill("3");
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
    document.documentElement.dataset.bugsprayTypingAtFirstScroll = "";
    document.addEventListener("scroll", () => {
      if (!document.documentElement.dataset.bugsprayTypingAtFirstScroll) {
        document.documentElement.dataset.bugsprayTypingAtFirstScroll =
          document.querySelector("[data-bugspray-video-cursor]")?.getAttribute("data-bugspray-video-typing") || "0";
      }
      const samples = Number(document.documentElement.dataset.bugsprayScrollSamples);
      document.documentElement.dataset.bugsprayScrollSamples = String(samples + 1);
    }, { capture: true, passive: true });
  });
  await restoredInput.fill("21");
  await page.getByRole("button", { name: "Save below fold" }).click();
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.bugsprayTypingAtFirstScroll)).toBe("3");
  await expect.poll(() => page.evaluate(() => Number(document.documentElement.dataset.bugsprayScrollSamples))).toBeGreaterThan(1);
  await expect.poll(() => restoredCursor.getAttribute("data-bugspray-video-ripple")).toBe("7");
  expect(pageErrors).toEqual([]);

  const evidenceNumber = page.locator("#evidence-number");
  await evidenceNumber.highlight();
  await expect.poll(async () => Number(await restoredCursor.getAttribute("data-bugspray-video-focus-scale"))).toBe(3);
  await page.locator("body").highlight();
  await expect.poll(async () => Number(await restoredCursor.getAttribute("data-bugspray-video-focus-scale"))).toBe(1);
  await evidenceNumber.highlight();
  await expect.poll(() => restoredCursor.getAttribute("data-bugspray-video-focus")).toBe("3");

  await test.step("Cleanup", async () => {
    await page.evaluate(() => {
      document.documentElement.innerHTML = "";
      document.documentElement.style.background = "black";
    });
    await page.waitForTimeout(1000);
  });
});
`;

try {
  if (process.getuid?.() === 0) {
    const owner = statSync(captureRoot);
    chownSync(captureDir, owner.uid, owner.gid);
  }

  const outputDir = path.join(captureDir, "output");
  mkdirSync(outputDir);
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
        QA_REPRO_VIDEO_START_PATH: timingPath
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

  const evidenceFrame = execFileSync("ffmpeg", [
    "-v", "error", "-sseof", String(-EVIDENCE_VIDEO_SAMPLE.seekSeconds), "-i", videoPath,
    "-frames:v", "1",
    "-vf", `scale=${EVIDENCE_VIDEO_SAMPLE.width}:${EVIDENCE_VIDEO_SAMPLE.height},format=rgb24`,
    "-f", "rawvideo", "-"
  ]);
  let yellowPixels = 0;
  for (let pixel = 0; pixel + 2 < evidenceFrame.length; pixel += 3) {
    const red = evidenceFrame[pixel];
    const green = evidenceFrame[pixel + 1];
    const blue = evidenceFrame[pixel + 2];
    if (red >= EVIDENCE_VIDEO_SAMPLE.minimumRed &&
        green >= EVIDENCE_VIDEO_SAMPLE.minimumGreen &&
        blue <= EVIDENCE_VIDEO_SAMPLE.maximumBlue &&
        red - green <= EVIDENCE_VIDEO_SAMPLE.maximumRedGreenDifference &&
        green - blue >= EVIDENCE_VIDEO_SAMPLE.minimumGreenBlueDifference) {
      yellowPixels += 1;
    }
  }
  assert.ok(
    yellowPixels >= EVIDENCE_VIDEO_SAMPLE.minimumYellowPixels,
    `captured MP4 should visibly contain the yellow evidence focus; yellow pixels=${yellowPixels}`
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
