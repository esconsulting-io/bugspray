import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chownSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { REPRO_VIDEO_CONFIG, startReproRecording } from "./index.js";

const captureRoot = process.env.QA_REPRO_RECORDING_SELF_CHECK_DIR || tmpdir();
const captureDir = mkdtempSync(path.join(captureRoot, "bugspray-recording-self-check-"));

try {
  if (process.getuid?.() === 0) {
    const owner = statSync(captureRoot);
    chownSync(captureDir, owner.uid, owner.gid);
  }

  const outputDir = path.join(captureDir, "output");
  const recording = await startReproRecording(captureDir);
  await recording.stop(outputDir);

  const videoPath = path.join(outputDir, REPRO_VIDEO_CONFIG.captureFilename);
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
} finally {
  rmSync(captureDir, { recursive: true, force: true });
}

console.log("repro recording self-check passed");
