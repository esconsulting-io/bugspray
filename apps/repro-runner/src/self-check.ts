import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  MAX_ARTIFACT_BYTES,
  MAX_TOTAL_ARTIFACT_BYTES,
  REPRO_STEP_TIMING_FILENAME,
  REPRO_VIDEO_CONFIG,
  artifactForFile,
  decorateReproScript,
  describeDiscoverySignInFailure,
  discoveryNavigationAllowed,
  discoveryContextSeed,
  enforceOutputCaps,
  isMissingCaptureExecutableError,
  missingReproResultError,
  parseBundle,
  repoRelativePath,
  MAX_ANALYZE_CHANGED_FILES,
  MAX_ANALYZE_TIMEOUT_SECONDS,
  MAX_ANALYSIS_PAYLOAD_BYTES,
  MAX_REPRO_TIMEOUT_SECONDS,
  transportableImpact,
  prepareReproScript,
  readReproResult,
  recordVideoEnd,
  reproStepTimingArtifact,
  reproCaptureArguments,
  runWithDiscoveryContextState,
  runChildProcess,
  validateAuthInChild,
  videoTrimDuration,
  videoStartOffset,
  withReproStepTimingError
} from "./index.js";

const CHILD_PROCESS_TIMEOUT_MS = 500;
const CHILD_PROCESS_MAX_BUFFER_BYTES = 1024 * 1024;
const CHILD_PROCESS_MAX_ELAPSED_MS = 5_000;
const EXPECTED_FINAL_HOLD_DURATION_MS = 3_000;

assert.equal(describeDiscoverySignInFailure({
  message: "The sign-in form disappeared.",
  pageUrl: "https://secret-user:secret-password@idp.example.test/private-path?code=secret-code#secret-fragment",
  signInComplete: true
}), "The sign-in form disappeared. [sign-in context: origin=https://idp.example.test; completed=true]",
"discovery authentication diagnostics preserve the error without exposing sensitive URL components");

const repro = parseBundle({
  findingId: "finding-1",
  appBaseUrl: "https://example.com/app",
  timeoutSeconds: 120,
  reproStepCount: 3,
  script: { filename: "repro.spec.ts", contentBase64: Buffer.from("// repro").toString("base64") },
  storageState: { cookies: [], origins: [] },
  loginUrl: "https://example.com/login",
  verifyUrl: "https://example.com/settings",
  authStateOrigin: "https://example.com",
  automaticReauth: {
    username: "test@example.com",
    password: "test-password",
    allowedOrigins: ["https://auth.example.com"]
  }
});
assert.equal(repro.mode, "repro");
assert.equal(repro.reproStepCount, 3);
assert.equal(repro.script.content.toString(), "// repro");
assert.equal(repro.authStateOrigin, "https://example.com");
assert.equal(repro.automaticReauth?.username, "test@example.com");
assert.equal(
  decorateReproScript(Buffer.from("// repro")).toString(),
  'import "./bugspray-provisional-result.mjs";\nimport "./bugspray-video-cursor.mjs";\n// repro'
);
assert.equal(artifactForFile(path.join(tmpdir(), ".playwright-artifacts-0", "transient.zip")), null);

const auth = parseBundle({
  mode: "validate_auth",
  timeoutSeconds: 30,
  storageState: { cookies: [], origins: [] },
  loginUrl: "https://example.com/login",
  verifyUrl: "https://example.com/settings"
});
assert.equal(auth.mode, "validate_auth");

const discovery = parseBundle({
  mode: "discovery",
  loginUrl: "https://example.com/login",
  verifyUrl: "https://example.com/settings",
  authStateOrigin: "https://example.com",
  allowedOrigin: "https://example.com"
});
assert.equal(discovery.mode, "discovery");
assert.equal(discovery.allowedOrigin, "https://example.com");
assert.equal(discovery.authStateOrigin, "https://example.com");
assert.equal("storageState" in discovery, false);
assert.equal("automaticReauth" in discovery, false);
assert.equal(discoveryNavigationAllowed("https://example.com/account", discovery.allowedOrigin), true);
assert.equal(discoveryNavigationAllowed("https://attacker.example/account", discovery.allowedOrigin), false);
assert.throws(() => parseBundle({
  findingId: "finding-1", appBaseUrl: "https://example.com", timeoutSeconds: 30, reproStepCount: 0,
  storageState: { cookies: [], origins: [] }, loginUrl: "https://example.com/login", verifyUrl: "https://example.com/settings",
  script: { filename: "repro.spec.ts", contentBase64: Buffer.from("// repro").toString("base64") },
  automaticReauth: { username: "test@example.com", password: "test-password", allowedOrigins: ["http://auth.example.com"] }
}), /HTTPS origins/);

const contextEvents: string[] = [];
const initializedState = { cookies: [{ name: "session", value: "fresh" }], origins: [] };
const contextResult = await runWithDiscoveryContextState({
  async acquire() {
    contextEvents.push("acquire");
    return {
      fenceToken: "fence-success",
      storageState: { cookies: [{ name: "session", value: "seed" }], origins: [] },
      automaticReauth: {
        username: "test@example.com",
        password: "test-password",
        allowedOrigins: ["https://auth.example.com"]
      }
    };
  },
  async heartbeat(fenceToken) {
    assert.equal(fenceToken, "fence-success");
    contextEvents.push("heartbeat");
  },
  async complete(fenceToken, state) {
    assert.equal(fenceToken, "fence-success");
    assert.deepEqual(state, initializedState);
    contextEvents.push("complete");
  },
  async fail() {
    assert.fail("a successful initializer must not fail its lease");
  }
}, async (lease, signal) => {
  contextEvents.push("initialize");
  assert.equal(signal.aborted, false);
  assert.equal(lease.automaticReauth?.password, "test-password");
  await new Promise((resolve) => setTimeout(resolve, 15));
  return { value: "ready", storageState: initializedState };
}, { heartbeatIntervalMs: 5 });
assert.equal(contextResult, "ready");
assert.equal(contextEvents[0], "acquire");
assert.ok(contextEvents.includes("heartbeat"));
assert.equal(contextEvents.at(-1), "complete");

const heartbeatLossEvents: string[] = [];
await assert.rejects(() => runWithDiscoveryContextState({
  async acquire() {
    heartbeatLossEvents.push("acquire");
    return {
      fenceToken: "fence-lost",
      storageState: { cookies: [], origins: [] }
    };
  },
  async heartbeat() {
    heartbeatLossEvents.push("heartbeat");
    throw new Error("context fence is no longer current");
  },
  async complete() {
    assert.fail("a lost heartbeat must not complete");
  },
  async fail(fenceToken) {
    assert.equal(fenceToken, "fence-lost");
    heartbeatLossEvents.push("fail");
  }
}, async (_lease, signal) => {
  await new Promise<void>((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  assert.fail("the initializer must abort when its fence is lost");
}, { heartbeatIntervalMs: 5 }), /context fence is no longer current/);
assert.deepEqual(heartbeatLossEvents, ["acquire", "heartbeat", "fail"]);

const siblingPromotedState = { cookies: [{ name: "session", value: "sibling" }], origins: [] };
const liveRecordingState = { cookies: [{ name: "session", value: "this-discovery" }], origins: [] };
assert.deepEqual(
  discoveryContextSeed(siblingPromotedState, liveRecordingState),
  liveRecordingState,
  "recording reopen must prefer this discovery's live state over the newly leased profile seed"
);
assert.deepEqual(discoveryContextSeed(siblingPromotedState), siblingPromotedState);

assert.throws(
  () => enforceOutputCaps([{ filename: "large.webm", size: MAX_ARTIFACT_BYTES + 1 }]),
  new RegExp(`${MAX_ARTIFACT_BYTES / 1024 / 1024} MiB`)
);
assert.throws(
  () => enforceOutputCaps([
    { filename: "one.webm", size: MAX_ARTIFACT_BYTES },
    { filename: "two.webm", size: MAX_ARTIFACT_BYTES },
    { filename: "three.webm", size: MAX_ARTIFACT_BYTES },
    { filename: "four.webm", size: MAX_ARTIFACT_BYTES },
    { filename: "five.webm", size: MAX_ARTIFACT_BYTES },
    { filename: "extra.log", size: MAX_TOTAL_ARTIFACT_BYTES - MAX_ARTIFACT_BYTES * 5 + 1 }
  ]),
  new RegExp(`${MAX_TOTAL_ARTIFACT_BYTES / 1024 / 1024} MiB`)
);
assert.throws(() => parseBundle({ mode: "future" }), /mode must be repro, validate_auth, discovery, or analyze_routes/);
assert.throws(() => parseBundle({
  findingId: "finding-1",
  appBaseUrl: "",
  timeoutSeconds: 120,
  reproStepCount: -1,
  script: { filename: "repro.spec.ts", contentBase64: Buffer.from("// repro").toString("base64") }
}), /reproStepCount/);
assert.equal(videoStartOffset(10_000, { firstActionAt: 15_000 }), 5_000);
assert.equal(videoStartOffset(10_000, {
  firstActionAt: 12_000,
  steps: [{ index: 1, startedAt: 15_000 }]
}), 5_000);
assert.equal(videoStartOffset(20_000, { firstActionAt: 15_000 }), 0);
assert.equal(videoTrimDuration(10_000, { firstActionAt: 15_000, videoEndedAt: 30_000 }), 15_000);
assert.equal(videoTrimDuration(10_000, { videoEndedAt: 30_000 }), 20_000);
assert.equal(videoTrimDuration(10_000, { firstActionAt: 15_000 }), 0);
assert.deepEqual(reproStepTimingArtifact({
  captureStartedAt: 11_000,
  firstActionAt: 11_500,
  steps: [
    { index: 1, startedAt: 12_000 },
    { index: 2, startedAt: 15_250 },
    { index: 3, startedAt: 18_000 }
  ]
}, 3), {
  version: 1,
  steps: [
    { index: 1, startMs: 0 },
    { index: 2, startMs: 3_250 },
    { index: 3, startMs: 6_000 }
  ]
});
assert.deepEqual(reproStepTimingArtifact({
  captureStartedAt: 11_000,
  firstActionAt: 12_000,
  steps: [{ index: 1, startedAt: 12_000 }]
}, 1, false), {
  version: 1,
  steps: [{ index: 1, startMs: 1_000 }]
});
assert.throws(() => reproStepTimingArtifact({
  firstActionAt: 12_000,
  steps: [{ index: 2, startedAt: 12_000 }]
}, 1), /sequentially/);
assert.throws(() => reproStepTimingArtifact({ firstActionAt: 12_000, steps: [] }, 1), /Expected 1/);
assert.equal(isMissingCaptureExecutableError(Object.assign(new Error("missing"), { code: "ENOENT" })), true);
assert.equal(isMissingCaptureExecutableError(Object.assign(new Error("denied"), { code: "EACCES" })), false);
assert.equal(missingReproResultError("", ""), "Missing structured result file.");
assert.match(
  missingReproResultError("SyntaxError: Invalid character.", "Playwright repro exited with 1."),
  /Invalid character[\s\S]*exited with 1/
);
assert.deepEqual(
  reproCaptureArguments(":42", "/tmp/repro.mp4"),
  [
    "-loglevel", "error", "-y", "-f", "x11grab", "-draw_mouse", "0",
    "-framerate", String(REPRO_VIDEO_CONFIG.framesPerSecond),
    "-video_size", `${REPRO_VIDEO_CONFIG.width}x${REPRO_VIDEO_CONFIG.height}`,
    "-i", ":42.0+0,0", "-an", "-c:v", "libx264", "-preset", "ultrafast",
    "-tune", "zerolatency", "-crf", "12", "-threads", "2", "-pix_fmt", "yuv420p",
    "-movflags", "+faststart", "-progress", "pipe:1", "-stats_period", "0.1", "-nostats",
    "/tmp/repro.mp4"
  ]
);
const runnerSource = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
assert.match(runnerSource, /await source\.dragTo\(target, \{ sourcePosition: input\.sourcePosition, targetPosition: input\.targetPosition \}\)/);
assert.match(runnerSource, /captureFilename: "repro-video\.mp4"/);
assert.match(runnerSource, /displayDepth: 24/);
assert.match(runnerSource, /framesPerSecond: 25/);
assert.match(runnerSource, /spawn\("Xvfb"/);
assert.match(runnerSource, /spawn\("ffmpeg"/);
const recorderSpawnIndex = runnerSource.indexOf('ffmpeg = spawn("ffmpeg"');
const recorderReadyIndex = runnerSource.indexOf("await firstOutputLine(", recorderSpawnIndex);
const recordingReadyIndex = runnerSource.indexOf("const readyAt = Date.now()", recorderSpawnIndex);
assert.ok(recordingReadyIndex > recorderReadyIndex, "recording readiness must be measured after FFmpeg captures its first frame");
const reproConfigSource = readFileSync(new URL("../../../playwright.repro.config.ts", import.meta.url), "utf8");
const reproBrowserConfigSource = readFileSync(new URL("../../../repro-browser-config.ts", import.meta.url), "utf8");
const nativeZoomExtensionSource = readFileSync(new URL("./native-zoom-extension/background.js", import.meta.url), "utf8");
assert.match(nativeZoomExtensionSource, /const RECORDING_ZOOM_FACTOR = 1\.25;/);
assert.match(reproBrowserConfigSource, /QA_REPRO_VIDEO_WIDTH/);
assert.match(reproBrowserConfigSource, /QA_REPRO_VIDEO_HEIGHT/);
assert.match(reproBrowserConfigSource, /process\.env\.QA_REPRO_USE_NATIVE_VIDEO === "1"/);
assert.match(reproConfigSource, /viewport: videoSize/);
assert.match(reproConfigSource, /headless: useNativeVideo/);
assert.match(reproConfigSource, /video: useNativeVideo \? \{ mode: "on", size: videoSize \} : "off"/);
const reproDockerfile = readFileSync(new URL("../../../Dockerfile.repro", import.meta.url), "utf8");
assert.match(reproDockerfile, /apt-get install[^\n]*ffmpeg xvfb/);
assert.match(reproDockerfile, /recording-self-check\.ts/);

const outputDir = mkdtempSync(path.join(tmpdir(), "bugspray-runner-check-"));
try {
  const preparedScript = prepareReproScript(Buffer.from("// repro"), "uploaded.ts", outputDir);
  assert.equal(path.basename(preparedScript), "repro.spec.ts");
  assert.equal(
    readFileSync(preparedScript, "utf8"),
    'import "./bugspray-provisional-result.mjs";\nimport "./bugspray-video-cursor.mjs";\n// repro'
  );
  const playwrightProxyDir = path.join(outputDir, "node_modules", "@playwright", "test");
  assert.deepEqual(JSON.parse(readFileSync(path.join(playwrightProxyDir, "package.json"), "utf8")), {
    name: "@playwright/test",
    type: "module",
    exports: "./index.mjs"
  });
  const playwrightProxySource = readFileSync(path.join(playwrightProxyDir, "index.mjs"), "utf8");
  assert.match(playwrightProxySource, /launchPersistentContext/);
  assert.match(playwrightProxySource, /resolveReproBrowserConfig/);
  assert.match(playwrightProxySource, /_combinedContextOptions/);
  assert.match(playwrightProxySource, /channel: "chromium"/);
  assert.match(playwrightProxySource, /export default test/);
  assert.match(playwrightProxySource, /context\.pages\(\)\[0\]/);
  assert.match(playwrightProxySource, /ignoreDefaultArgs: \["--disable-extensions"\]/);
  assert.match(playwrightProxySource, /--disable-extensions-except=/);
  assert.doesNotMatch(playwrightProxySource, /--(?:disable-extensions-except|load-extension)="/);
  assert.match(playwrightProxySource, /\.\.\._combinedContextOptions/);
  assert.match(playwrightProxySource, /context\.setStorageState\(storageState\)/);
  const provisionalResultPath = path.join(outputDir, "result.json");
  process.env.QA_REPRO_RESULT_PATH = provisionalResultPath;
  try {
    await import(`${path.join(outputDir, "bugspray-provisional-result.mjs")}?result=self-check`);
  } finally {
    delete process.env.QA_REPRO_RESULT_PATH;
  }
  assert.equal(existsSync(provisionalResultPath), true);
  assert.deepEqual(readReproResult(provisionalResultPath, "", "Test timeout exceeded."), {
    outcome: "inconclusive",
    summary: "Repro stopped before writing a final result.",
    error: "Test timeout exceeded."
  });
  writeFileSync(provisionalResultPath, JSON.stringify({ outcome: "reproduced", summary: "Final result." }));
  assert.deepEqual(readReproResult(provisionalResultPath), {
    outcome: "reproduced",
    summary: "Final result.",
    error: null
  });
  assert.deepEqual(withReproStepTimingError({
    outcome: "inconclusive",
    summary: "selector_drift: The expected control was missing.",
    error: "Could not find the dropdown."
  }, "Expected 3 repro step markers to execute, but recorded 1."), {
    outcome: "inconclusive",
    summary: "selector_drift: The expected control was missing.",
    error: "Could not find the dropdown.\n\nRepro step timing failed: Expected 3 repro step markers to execute, but recorded 1."
  });
  assert.deepEqual(withReproStepTimingError({
    outcome: "reproduced",
    summary: "The bug remained visible.",
    error: null
  }, "Expected 3 repro step markers to execute, but recorded 2."), {
    outcome: "inconclusive",
    summary: "The bug remained visible.",
    error: "Repro step timing failed: Expected 3 repro step markers to execute, but recorded 2."
  });
  writeFileSync(provisionalResultPath, JSON.stringify({
    outcome: "failed_to_run",
    summary: "Cleanup failed.",
    error: "Stale cleanup locator."
  }));
  assert.deepEqual(readReproResult(provisionalResultPath), {
    outcome: "inconclusive",
    summary: "Cleanup failed.",
    error: "Repro scripts cannot report failed_to_run; use inconclusive for script-level setup, result, or cleanup failures.\nStale cleanup locator."
  });
  rmSync(provisionalResultPath);
  assert.equal(readReproResult(provisionalResultPath).outcome, "failed_to_run");
  const preparedCursor = path.join(outputDir, "bugspray-video-cursor.mjs");
  assert.equal(existsSync(preparedCursor), true);
  const preparedCursorSource = readFileSync(preparedCursor, "utf8");
  assert.match(preparedCursorSource, /bugsprayVideoRipple/);
  assert.match(preparedCursorSource, /const VIDEO_CURSOR_CONFIG =/);
  assert.match(preparedCursorSource, /glideDurationMs: 1200/);
  assert.match(preparedCursorSource, /typing: \{\s+durationPerCharacterMs: 80,\s+maximumDurationMs: 2000/);
  assert.match(preparedCursorSource, /stroke-width="\$\{config\.cursor\.strokeWidth\}"/);
  assert.match(preparedCursorSource, /host\.popover = "manual"/);
  assert.match(preparedCursorSource, /host\.showPopover\(\)/);
  assert.match(preparedCursorSource, /bugsprayVideoTyping/);
  assert.match(preparedCursorSource, /bugsprayVideoCaption/);
  assert.match(preparedCursorSource, /installNonVisualPressCaptions/);
  assert.match(preparedCursorSource, /Enter: "↵ Enter"/);
  assert.match(preparedCursorSource, /Tab: "⇥ Tab"/);
  assert.match(preparedCursorSource, /Space: "␣ Space"/);
  assert.match(preparedCursorSource, /ArrowUp: "↑ Arrow Up"/);
  assert.match(preparedCursorSource, /ArrowDown: "↓ Arrow Down"/);
  assert.match(preparedCursorSource, /ArrowLeft: "← Arrow Left"/);
  assert.match(preparedCursorSource, /ArrowRight: "→ Arrow Right"/);
  assert.match(preparedCursorSource, /Control: "Ctrl"/);
  assert.match(preparedCursorSource, /ControlOrMeta: "Ctrl\/Cmd"/);
  assert.match(preparedCursorSource, /Meta: "Cmd"/);
  assert.match(preparedCursorSource, /const caption = captionForKey\(args\[keyIndex\]\)/);
  assert.match(preparedCursorSource, /await state\?\.showCaption\(caption\)/);
  assert.match(preparedCursorSource, /return press\.apply\(this, args\)/);
  assert.match(preparedCursorSource, /const destination = new URL\(page\.url\(\)\)/);
  assert.match(preparedCursorSource, /showCaption\(`↗ Navigated to \$\{destination\.origin\}\$\{destination\.pathname\}`\)/);
  assert.match(preparedCursorSource, /navigateWithCaption\("↻ Refresh"/);
  assert.match(preparedCursorSource, /navigateWithCaption\("← Back"/);
  assert.match(preparedCursorSource, /navigateWithCaption\("→ Forward"/);
  assert.match(preparedCursorSource, /title === CLEANUP_STEP_TITLE/);
  assert.match(preparedCursorSource, /\^Repro \(\[1-9\]/);
  assert.match(preparedCursorSource, /beginReproStep/);
  assert.match(preparedCursorSource, /await activeVideoState\?\.finishVideo\(\)/);
  assert.match(preparedCursorSource, /host\.dataset\.bugsprayVideoTyping = String\(\+\+typingCount\)/);
  assert.match(preparedCursorSource, /document\.addEventListener\("beforeinput"/);
  assert.match(preparedCursorSource, /overlay\.textContent = previousText/);
  assert.match(preparedCursorSource, /requestAnimationFrame\(animateScroll\)/);
  assert.doesNotMatch(preparedCursorSource, /scrollIntoView\(\{ behavior: "smooth"/);
  assert.match(preparedCursorSource, /visualActions\.then\(\(\) => scrollFinished\)/);
  assert.match(preparedCursorSource, /activateCursor\(\);\s+clearTimeout\(idleTimer\);\s+host\.dataset\.bugsprayVideoRipple/);
  assert.match(preparedCursorSource, /setTimeout\(resolve, config\.ripple\.durationMs\)/);
  assert.match(preparedCursorSource, /return runAction\(\)/);
  assert.match(preparedCursorSource, /return new Promise\(\(resolve\) => setTimeout\(resolve, config\.ripple\.durationMs\)\)/);
  assert.match(preparedCursorSource, /return typingFinished/);
  assert.match(preparedCursorSource, /Math\.min\(config\.typing\.maximumDurationMs, characters\.length \* config\.typing\.durationPerCharacterMs\)/);
  assert.match(preparedCursorSource, /will-change: transform, opacity/);
  assert.match(preparedCursorSource, /scale\(\$\{config\.ripple\.startSizePx \/ config\.ripple\.endSizePx\}\)/);
  assert.doesNotMatch(preparedCursorSource, /to \{ width: \$\{config\.ripple\.endSizePx\}px/);
  assert.match(preparedCursorSource, /}, config\.typing\.startDelayMs\)/);
  assert.match(preparedCursorSource, /const startTyping = prepareTyping\(target, text, previousText\)/);
  assert.match(preparedCursorSource, /queueVisualAction\(startTyping, undefined, config\.typing\.endDelayMs\)/);
  assert.match(preparedCursorSource, /}, config\.scrollSettleDelayMs\)/);
  assert.match(preparedCursorSource, /transition: transform \$\{config\.cursor\.glideDurationMs\}ms/);
  assert.match(preparedCursorSource, /transform: translate3d\(\$\{config\.cursor\.initialLeft\}, \$\{config\.cursor\.initialTop\}, 0\)/);
  assert.match(preparedCursorSource, /cursor\.style\.transform = `translate3d\(\$\{x\}px, \$\{y\}px, 0\)`/);
  assert.doesNotMatch(preparedCursorSource, /transition: left|cursor\.style\.(?:left|top)/);
  assert.match(preparedCursorSource, /openingHold \|\| 0, config\.cursor\.glideDurationMs/);
  assert.match(preparedCursorSource, /addInitScript\(installVideoCursor, VIDEO_CURSOR_CONFIG\)/);
  assert.match(preparedCursorSource, /document\.elementsFromPoint\(x, y\)/);
  assert.match(preparedCursorSource, /guardFocusAt\(event\.detail\.x, event\.detail\.y\)/);
  assert.match(preparedCursorSource, /document\.addEventListener\("focusin"/);
  assert.match(preparedCursorSource, /bugsprayVideoHiddenFocus/);
  assert.match(preparedCursorSource, /border-color: color-mix/);
  assert.match(preparedCursorSource, /cursorIsOver\(focused\)/);
  assert.match(preparedCursorSource, /document\.addEventListener\("scroll"/);
  assert.match(preparedCursorSource, /if \(actionTargetSent\) return/);
  assert.match(preparedCursorSource, /annotationNodeIds\.has\(nodeId\)/);
  assert.match(preparedCursorSource, /name === "style".*display:none!important/);
  assert.match(preparedCursorSource, /animation:none!important/);
  assert.match(preparedCursorSource, /NATIVE_ANNOTATION_MASK_CSS/);
  assert.match(preparedCursorSource, /showOverlay\(NATIVE_ANNOTATION_OVERLAY_HTML\)/);
  assert.match(preparedCursorSource, /DOM\.resolveNode/);
  assert.match(preparedCursorSource, /data-bugspray-native-annotation-mask/);
  assert.match(preparedCursorSource, /queueNativeAnnotationMask/);
  assert.match(preparedCursorSource, /NATIVE_ANNOTATION_MASK_STATES\.set\(page/);
  assert.match(preparedCursorSource, /page\.reload = \(\.\.\.args\) => navigateWithCaption/);
  const finishVideoSource = preparedCursorSource.slice(
    preparedCursorSource.indexOf("const finishVideo"),
    preparedCursorSource.indexOf("maskState = {")
  );
  const markVideoStartIndex = finishVideoSource.indexOf("markVideoStart()");
  const finalHoldIndex = finishVideoSource.indexOf("VIDEO_CURSOR_CONFIG.finalHoldDurationMs");
  const markVideoEndIndex = finishVideoSource.indexOf("markVideoEnd()");
  const finalHoldDuration = Number(preparedCursorSource.match(/finalHoldDurationMs:\s*(\d+)/)?.[1]);
  assert.equal(finalHoldDuration, EXPECTED_FINAL_HOLD_DURATION_MS);
  assert.ok(markVideoStartIndex >= 0 && markVideoStartIndex < finalHoldIndex, "actionless videos must start at the final visible hold");
  assert.ok(finalHoldIndex < markVideoEndIndex, "video end must be marked after the final hold");
  assert.match(preparedCursorSource, /await maskState\?\.finishVideo\(\)/);
  assert.doesNotMatch(preparedCursorSource, /bugsprayVideoCaptureHeartbeat|keepCaptureAwake|paintHeartbeat/);
  const reproStepTimingPath = path.join(outputDir, REPRO_STEP_TIMING_FILENAME);
  writeFileSync(reproStepTimingPath, JSON.stringify({ version: 1, steps: [{ index: 1, startMs: 0 }] }));
  assert.equal(artifactForFile(reproStepTimingPath)?.kind, "repro_step_timing");
  assert.match(preparedCursorSource, /requestAnimationFrame\(typeNext\)/);
  assert.match(preparedCursorSource, /openingHold: interactive \? \$\{openingHold\} : 0/);
  assert.equal(preparedCursorSource.match(/page\.screencast\.showActions/g)?.length, 1);
  assert.match(preparedCursorSource, /duration: VIDEO_CURSOR_CONFIG\.cursor\.glideDurationMs/);
  assert.doesNotMatch(preparedCursorSource, /initialActionAnnotationDurationMs/);
  assert.match(preparedCursorSource, /Browser\.getWindowForTarget/);
  assert.match(preparedCursorSource, /Browser\.setWindowBounds/);
  assert.match(preparedCursorSource, /windowState: "fullscreen"/);
  assert.match(preparedCursorSource, /fullscreenSettleDurationMs: 5000/);
  assert.doesNotMatch(preparedCursorSource, /actionAnnotationDurationMs/);
  assert.match(preparedCursorSource, /!firstAction \|\| !openingHoldUsed/);
  assert.match(preparedCursorSource, /setTimeout\(resolve, VIDEO_CURSOR_CONFIG\.finalHoldDurationMs\)/);
  const cursorImplementation = preparedCursorSource.slice(preparedCursorSource.indexOf("const installVideoCursor"));
  assert.doesNotMatch(cursorImplementation, /\b(?:160|500|600|900|1000|1200|1500|1800|2500)\b/);
  assert.match(preparedCursorSource, /sendActionTarget\(style, true\)/);
  assert.match(preparedCursorSource, /if \(target\) await queueFakeClick\(target\)/);
  assert.match(preparedCursorSource, /queueSyntheticTextClick\(target\)/);
  assert.match(preparedCursorSource, /typedWithKeyboard/);
  assert.doesNotMatch(preparedCursorSource, /fakeClickTimer|scheduleFakeClick/);
  assert.match(preparedCursorSource, /bugspray-video-action-click/);
  assert.match(preparedCursorSource, /QA_REPRO_VIDEO_START_PATH/);
  assert.match(preparedCursorSource, /videoTiming\.firstActionAt = Date\.now\(\)/);
  assert.match(preparedCursorSource, /videoTiming\.videoEndedAt = Date\.now\(\)/);
  assert.match(preparedCursorSource, /markVideoStart,\s+markVideoEnd,/);
  assert.match(preparedCursorSource, /context\.pages\(\)\.some\(\(candidate\) => !candidate\.isClosed\(\)\)/);
  assert.match(preparedCursorSource, /document\.readyState === "loading"/);
  assert.match(preparedCursorSource, /\[role="menuitem"\]/);
  assert.match(preparedCursorSource, /if \(interactive\) markVideoStart\(\)/);

  const frame = path.join(outputDir, "page_481cdd47bf8c056f189fa347050cd151-1784050928778.jpeg");
  const screenshot = path.join(outputDir, "final-state.jpeg");
  writeFileSync(frame, "frame");
  writeFileSync(screenshot, "screenshot");
  assert.equal(artifactForFile(frame), null);
  assert.equal(artifactForFile(screenshot)?.kind, "screenshot");

  const timingPath = path.join(outputDir, "video-timing.json");
  writeFileSync(timingPath, JSON.stringify({ firstActionAt: 15_000 }));
  recordVideoEnd(timingPath, 30_000);
  assert.deepEqual(JSON.parse(readFileSync(timingPath, "utf8")), { firstActionAt: 15_000, videoEndedAt: 30_000 });
  recordVideoEnd(timingPath, 40_000);
  assert.equal(JSON.parse(readFileSync(timingPath, "utf8")).videoEndedAt, 30_000);
} finally {
  rmSync(outputDir, { recursive: true, force: true });
}

const childProcessStartedAt = Date.now();
let beforeForceStopCalls = 0;
await assert.rejects(
  runChildProcess(
    [
      "-e",
      'const { spawn } = require("node:child_process"); spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "inherit" }); setInterval(() => {}, 1000);'
    ],
    {},
    {
      timeoutMs: CHILD_PROCESS_TIMEOUT_MS,
      maxBufferBytes: CHILD_PROCESS_MAX_BUFFER_BYTES,
      label: "Process tree self-check",
      beforeForceStop: () => {
        beforeForceStopCalls += 1;
        throw new Error("marker failed");
      }
    }
  ),
  /Process tree self-check timed out.*could not prepare for forced shutdown: marker failed/
);
assert.equal(beforeForceStopCalls, 1);
assert.ok(Date.now() - childProcessStartedAt < CHILD_PROCESS_MAX_ELAPSED_MS);

const credentialPostHosts: string[] = [];
const authServerHandler = (request: IncomingMessage, response: ServerResponse) => {
  const sessionCookie = "session=valid";
  const route = new URL(request.url || "/", "http://localhost");
  const raceStage = route.searchParams.get("stage") || "submit";
  const raceQuery = `?stage=${raceStage}`;
  if (request.url === "/denied-preview") {
    response.writeHead(403, { "Content-Type": "text/html" });
    response.end("<h1>Access denied</h1>");
    return;
  }
  if (request.url === "/unavailable-api") {
    request.socket.destroy();
    return;
  }
  if (request.url === "/outage-settings") {
    response.setHeader("Content-Type", "text/html");
    response.end('<script>fetch("/unavailable-api").catch(() => location.href = "/login")</script>');
    return;
  }
  if (request.url === "/delayed-settings" || route.pathname === "/navigation-race-settings") {
    const redirect = route.pathname === "/delayed-settings"
      ? 'setTimeout(() => location.href = "/delayed-login", 700)'
      : `location.href = "/navigation-race-login${raceQuery}"`;
    response.setHeader("Content-Type", "text/html");
    response.end(request.headers.cookie?.includes(sessionCookie)
      ? "<h1>Settings</h1>"
      : `<script>${redirect}</script>`);
    return;
  }
  if (request.url === "/delayed-login" && request.method !== "POST") {
    response.setHeader("Content-Type", "text/html");
    response.end(`<script>
      setTimeout(() => {
        const button = document.body.appendChild(document.createElement("button"));
        button.textContent = "Continue with Email";
        button.onclick = () => setTimeout(() => {
          document.body.innerHTML = '<form method="post"><input type="email" name="email"><input type="password" name="password"><button type="submit">Sign in</button></form>';
        }, 1500);
      }, 1500);
    </script>`);
    return;
  }
  if (request.url === "/hanging-settings") {
    response.setHeader("Content-Type", "text/html");
    response.end('<script>setTimeout(() => location.href = "/hanging-login", 700)</script>');
    return;
  }
  if (request.url === "/hanging-login" && request.method === "POST") return;
  if (request.url === "/hanging-login") {
    response.setHeader("Content-Type", "text/html");
    response.end('<form method="post"><input type="email" name="email"><input type="password" name="password"><button type="submit">Sign in</button></form>');
    return;
  }
  if (route.pathname === "/navigation-race-complete") {
    response.writeHead(302, {
      "Set-Cookie": `${sessionCookie}; Path=/; HttpOnly`,
      Location: `/navigation-race-settings${raceQuery}`
    }).end();
    return;
  }
  if (route.pathname === "/navigation-race-login") {
    response.setHeader("Content-Type", "text/html");
    const complete = `location.href = '/navigation-race-complete${raceQuery}'`;
    const onInput = `setTimeout(() => ${complete}, 50)`;
    response.end(raceStage === "chooser"
      ? `<button onclick="${complete}">Continue with Email</button>`
      : `<form>
      <input type="email" name="email" ${raceStage === "email" ? `oninput="${onInput}"` : ""}>
      <input type="password" name="password" ${raceStage === "email" ? "disabled" : `oninput="${onInput}"`}>
      <button disabled type="submit">Sign in</button>
    </form>`);
    return;
  }
  if (request.url === "/settings") {
    response.setHeader("Content-Type", "text/html");
    response.end(request.headers.cookie?.includes(sessionCookie)
      ? `<script>
          if (location.hostname === "localhost" && localStorage.getItem("session") !== "valid") {
            location.href = "/login";
          } else {
            localStorage.setItem("session", "valid");
            document.body.innerHTML = "<h1>Settings</h1>";
          }
        </script>`
      : '<script>setTimeout(() => location.href = "/login", 700)</script>');
    return;
  }
  if ((request.url === "/login" || request.url === "/delayed-login") && request.method === "POST") {
    credentialPostHosts.push(request.headers.host || "");
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    request.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      if (!body.includes("email=test%40example.com") || !body.includes("password=test-password")) {
        response.writeHead(401).end("Invalid credentials");
        return;
      }
      response.writeHead(302, {
        "Set-Cookie": `${sessionCookie}; Path=/; HttpOnly`,
        Location: request.url === "/delayed-login" ? "/delayed-settings" : "/settings"
      }).end();
    });
    return;
  }
  if (request.url === "/login") {
    response.setHeader("Content-Type", "text/html");
    response.end('<form method="post"><input type="email" name="email"><input type="password" name="password"><button type="submit">Sign in</button></form>');
    return;
  }
  response.writeHead(404).end();
};
const authServer = createServer(authServerHandler);
const previewAuthServer = createServer(authServerHandler);
authServer.listen(0, "127.0.0.1");
await once(authServer, "listening");
previewAuthServer.listen(0, "localhost");
await once(previewAuthServer, "listening");
const authAddress = authServer.address();
const previewAuthAddress = previewAuthServer.address();
assert.ok(authAddress && typeof authAddress === "object");
assert.ok(previewAuthAddress && typeof previewAuthAddress === "object");
const authStateDir = mkdtempSync(path.join(tmpdir(), "bugspray-auth-check-"));
const authStatePath = path.join(authStateDir, "storage-state.json");
writeFileSync(authStatePath, JSON.stringify({ cookies: [], origins: [] }));
try {
  const baseUrl = `http://127.0.0.1:${authAddress.port}`;
  const normalAuthInput = {
    statePath: authStatePath,
    loginUrl: `${baseUrl}/login`,
    verifyUrl: `${baseUrl}/settings`,
    timeoutSeconds: 10,
    automaticReauth: {
      username: "test@example.com",
      password: "test-password",
      allowedOrigins: []
    }
  };
  const result = await validateAuthInChild(normalAuthInput);
  assert.equal(result.valid, true, result.error || undefined);
  assert.equal(result.reauthenticated, true);
  assert.equal(
    (result.storageState?.cookies as Array<{ name: string }> | undefined)?.some(({ name }) => name === "session"),
    true
  );
  const previewResult = await validateAuthInChild({
    ...normalAuthInput,
    verifyUrl: `http://localhost:${previewAuthAddress.port}/settings`,
    authStateOrigin: new URL(baseUrl).origin,
  });
  assert.equal(previewResult.valid, true, previewResult.error || undefined);
  assert.equal(previewResult.reauthenticated, true, "a preview login must not pass authentication preflight");
  assert.equal(
    credentialPostHosts.includes(`localhost:${previewAuthAddress.port}`),
    false,
    "automatic reauthentication must not submit reusable credentials to preview code"
  );
  assert.equal(
    (previewResult.storageState?.cookies as Array<{ domain: string; name: string }> | undefined)
      ?.some(({ domain, name }) => domain === "localhost" && name === "session"),
    true
  );
  assert.deepEqual(
    (previewResult.storageState?.origins as Array<{
      origin: string;
      localStorage: Array<{ name: string; value: string }>;
    }> | undefined)?.find(({ origin }) => origin === `http://localhost:${previewAuthAddress.port}`)?.localStorage,
    [{ name: "session", value: "valid" }]
  );
  const delayedResult = await validateAuthInChild({
    ...normalAuthInput,
    loginUrl: `${baseUrl}/delayed-login`,
    verifyUrl: `${baseUrl}/delayed-settings`,
  });
  assert.equal(delayedResult.valid, true, delayedResult.error || undefined);
  for (const stage of ["submit", "email", "chooser"]) {
    const navigationRaceResult = await validateAuthInChild({
      ...normalAuthInput,
      loginUrl: `${baseUrl}/navigation-race-login?stage=${stage}`,
      verifyUrl: `${baseUrl}/navigation-race-settings?stage=${stage}`,
      timeoutSeconds: 2
    });
    assert.equal(navigationRaceResult.valid, true, `${stage}: ${navigationRaceResult.error || "invalid session"}`);
    assert.equal(navigationRaceResult.reauthenticated, true);
  }
  const outageResult = await validateAuthInChild({
    ...normalAuthInput,
    verifyUrl: `${baseUrl}/outage-settings`,
  });
  assert.equal(outageResult.valid, false);
  assert.match(outageResult.error || "", /^Application unavailable during authentication validation:/);
  const credentialPostsBeforeDenial = credentialPostHosts.length;
  const deniedResult = await validateAuthInChild({
    ...normalAuthInput, verifyUrl: `${baseUrl}/denied-preview`
  });
  assert.equal(deniedResult.valid, false, "a 403 document cannot prove authentication");
  assert.match(deniedResult.error || "", /^Application unavailable during authentication validation:.*HTTP 403/);
  assert.equal(credentialPostHosts.length, credentialPostsBeforeDenial, "do not reauthenticate on an unavailable preview");
  const failedResult = await validateAuthInChild({
    ...normalAuthInput,
    verifyUrl: `${baseUrl}/settings`,
    automaticReauth: { ...normalAuthInput.automaticReauth, password: "wrong-password" }
  });
  assert.equal(failedResult.valid, false);
  assert.match(failedResult.error || "", /^Automatic reauthentication failed:/);
  const hangingResult = await validateAuthInChild({
    ...normalAuthInput,
    loginUrl: `${baseUrl}/hanging-login`,
    verifyUrl: `${baseUrl}/hanging-settings`,
    timeoutSeconds: 2
  });
  assert.equal(hangingResult.valid, false);
  assert.match(hangingResult.error || "", /^Automatic reauthentication failed:/);
} finally {
  await Promise.all([authServer, previewAuthServer].map((server) => new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  })));
  rmSync(authStateDir, { recursive: true, force: true });
}

// --- route impact analysis bundles -------------------------------------------------------
// The changed-file list comes from a pull request diff, so on a public repository it is
// attacker-controlled text that this runner is about to join onto a filesystem path.

const analyze = parseBundle({
  mode: "analyze_routes",
  prRunId: "pr_run_123",
  changedFiles: ["src/views/Alpha.vue", "./src/views/Beta.vue"],
  timeoutSeconds: 120
});
assert.equal(analyze.mode, "analyze_routes");
assert.deepEqual(
  analyze.mode === "analyze_routes" ? analyze.changedFiles : [],
  ["src/views/Alpha.vue", "src/views/Beta.vue"],
  "a leading ./ is normalised away rather than reaching the filesystem"
);
assert.equal(analyze.mode === "analyze_routes" ? analyze.routesFile : "", "src/router/routes.ts");
assert.equal(analyze.mode === "analyze_routes" ? analyze.aliasesFile : "", "aliases.config.js");
assert.deepEqual(analyze.mode === "analyze_routes" ? analyze.roots : [], ["src"]);

for (const escape of ["../../etc/passwd", "/etc/passwd", "src/../../etc/passwd", "C:/Windows"]) {
  assert.throws(
    () => parseBundle({ mode: "analyze_routes", prRunId: "pr_run_123", changedFiles: [escape] }),
    /repository-relative path|parent-directory segment/,
    `${escape} must not be accepted as a changed file`
  );
}
assert.throws(
  () => parseBundle({ mode: "analyze_routes", prRunId: "pr_run_123", changedFiles: ["src/a.ts"], routesFile: "../secrets.ts" }),
  /parent-directory segment/,
  "the route table path is guarded too, not only the diff"
);
assert.throws(
  () => parseBundle({ mode: "analyze_routes", prRunId: "pr_run_123", changedFiles: [] , roots: [] }),
  /roots must be a non-empty array/
);
assert.throws(
  () => parseBundle({
    mode: "analyze_routes",
    prRunId: "pr_run_123",
    changedFiles: Array.from({ length: MAX_ANALYZE_CHANGED_FILES + 1 }, (_, index) => `src/f${index}.ts`)
  }),
  /changedFiles exceeds/,
  "an implausibly large diff is refused rather than scanned"
);
assert.throws(
  () => parseBundle({ mode: "analyze_routes", changedFiles: ["src/a.ts"] }),
  /prRunId/,
  "an analysis bundle without a run to report against is refused"
);
assert.equal(repoRelativePath("src//nested/./file.ts", "path"), "src/nested/file.ts");

// --- an analysis budget is not a repro budget --------------------------------------------
// A repro drives a browser; an analysis downloads a repository under one five-minute timeout
// and unpacks it under another, so it needs a budget longer than the repro cap. The gate sends
// exactly MAX_ANALYZE_TIMEOUT_SECONDS, and it used to be refused here.
assert.ok(MAX_ANALYZE_TIMEOUT_SECONDS > MAX_REPRO_TIMEOUT_SECONDS);
const gateBudgetBundle = parseBundle({
  mode: "analyze_routes",
  prRunId: "pr_run_123",
  changedFiles: ["src/a.ts"],
  timeoutSeconds: MAX_ANALYZE_TIMEOUT_SECONDS
});
assert.equal(
  gateBudgetBundle.mode === "analyze_routes" ? gateBudgetBundle.timeoutSeconds : 0,
  MAX_ANALYZE_TIMEOUT_SECONDS,
  "the analysis must accept the budget the gate sends"
);
assert.throws(
  () => parseBundle({
    mode: "analyze_routes",
    prRunId: "pr_run_123",
    changedFiles: ["src/a.ts"],
    timeoutSeconds: MAX_ANALYZE_TIMEOUT_SECONDS + 1
  }),
  /timeoutSeconds/
);
// The repro cap is unchanged: a longer analysis budget must not lengthen a browser run.
assert.throws(
  () => parseBundle({
    mode: "validate_auth",
    timeoutSeconds: MAX_REPRO_TIMEOUT_SECONDS + 1,
    storageState: { cookies: [] },
    loginUrl: "https://app.example.com/login",
    verifyUrl: "https://app.example.com/home"
  }),
  /timeoutSeconds must be an integer between 1 and 600/
);

// --- the analysis has to fit through the callback -----------------------------------------
// Reasons grow with the diff multiplied by the route table, not with either, so a large pull
// request against a large route table produced a body several times the gate's 8 MiB limit --
// which 413s, exits this process non-zero, and leaves the run in progress for six hours. The
// transported analysis keeps the most direct reasons and every changed file.
const wideAnalysis = {
  coverage: "covered",
  impactedRoutes: Array.from({ length: 107 }, (_, route) => ({
    path: `/route-${route}`,
    changedFiles: Array.from({ length: 200 }, (_, file) => `src/features/area/file${file}.ts`),
    reasons: Array.from({ length: 400 }, (_, file) => ({
      changedFile: `src/features/area/file${file}.ts`,
      componentFile: `src/views/View${route}.vue`,
      via: "import-chain",
      distance: file,
      chain: Array.from({ length: 6 }, (_, step) => `src/features/area/step${step}.ts`),
      specifiers: ["default"]
    }))
  }))
};
const transported = transportableImpact(wideAnalysis);
assert.ok(
  Buffer.byteLength(JSON.stringify(wideAnalysis)) > MAX_ANALYSIS_PAYLOAD_BYTES,
  "the fixture has to be big enough to be refused, or this proves nothing"
);
assert.ok(
  Buffer.byteLength(JSON.stringify(transported)) < MAX_ANALYSIS_PAYLOAD_BYTES,
  "the transported analysis must fit through the gate's analysis endpoint"
);
for (const [index, route] of transported.impactedRoutes.entries()) {
  assert.ok(route.reasons.length <= 8, "reasons are capped");
  assert.deepEqual(
    route.reasons,
    wideAnalysis.impactedRoutes[index].reasons.slice(0, route.reasons.length),
    "the reasons kept are the most direct ones, in order"
  );
  assert.deepEqual(
    route.changedFiles,
    wideAnalysis.impactedRoutes[index].changedFiles,
    "which changed files reached a route is evidence and is never trimmed"
  );
}
assert.equal(transported.coverage, wideAnalysis.coverage, "nothing else about the analysis changes");

console.log("repro runner self-check passed");
