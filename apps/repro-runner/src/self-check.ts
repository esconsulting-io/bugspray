import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  MAX_ARTIFACT_BYTES,
  MAX_TOTAL_ARTIFACT_BYTES,
  artifactForFile,
  decorateReproScript,
  discoveryNavigationAllowed,
  enforceOutputCaps,
  parseBundle,
  prepareReproScript,
  videoStartOffset
} from "./index.js";

const repro = parseBundle({
  findingId: "finding-1",
  appBaseUrl: "https://example.com/app",
  timeoutSeconds: 120,
  script: { filename: "repro.spec.ts", contentBase64: Buffer.from("// repro").toString("base64") },
  storageState: { cookies: [], origins: [] },
  loginUrl: "https://example.com/login",
  verifyUrl: "https://example.com/settings"
});
assert.equal(repro.mode, "repro");
assert.equal(repro.script.content.toString(), "// repro");
assert.equal(
  decorateReproScript(Buffer.from("// repro")).toString(),
  'import "./bugspray-video-cursor.mjs";\n// repro'
);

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
  storageState: { cookies: [], origins: [] },
  loginUrl: "https://example.com/login",
  verifyUrl: "https://example.com/settings",
  allowedOrigin: "https://example.com",
  automaticReauth: {
    username: "test@example.com",
    password: "test-password",
    allowedOrigins: ["https://auth.example.com", "https://auth.example.com"]
  }
});
assert.equal(discovery.mode, "discovery");
assert.equal(discovery.allowedOrigin, "https://example.com");
assert.deepEqual(discovery.automaticReauth?.allowedOrigins, ["https://auth.example.com"]);
assert.equal(discoveryNavigationAllowed("https://example.com/account", discovery.allowedOrigin), true);
assert.equal(
  discoveryNavigationAllowed("https://auth.example.com/authorize", [
    discovery.allowedOrigin,
    ...(discovery.automaticReauth?.allowedOrigins || [])
  ]),
  true
);
assert.equal(discoveryNavigationAllowed("https://attacker.example/account", discovery.allowedOrigin), false);
assert.throws(() => parseBundle({
  mode: "discovery",
  storageState: { cookies: [], origins: [] },
  loginUrl: "https://example.com/login",
  verifyUrl: "https://example.com/settings",
  allowedOrigin: "https://example.com",
  automaticReauth: {
    username: "test@example.com",
    password: "test-password",
    allowedOrigins: ["http://auth.example.com"]
  }
}), /HTTPS origins/);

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
assert.throws(() => parseBundle({ mode: "future" }), /mode must be repro, validate_auth, or discovery/);
assert.equal(videoStartOffset(23_000, { firstActionAt: 15_000, videoEndedAt: 30_000 }), 8_000);
assert.equal(videoStartOffset(10_000, { firstActionAt: 15_000, videoEndedAt: 30_000 }), 0);

const outputDir = mkdtempSync(path.join(tmpdir(), "bugspray-runner-check-"));
try {
  const preparedScript = prepareReproScript(Buffer.from("// repro"), "uploaded.ts", outputDir);
  assert.equal(path.basename(preparedScript), "repro.spec.ts");
  assert.equal(readFileSync(preparedScript, "utf8"), 'import "./bugspray-video-cursor.mjs";\n// repro');
  const preparedCursor = path.join(outputDir, "bugspray-video-cursor.mjs");
  assert.equal(existsSync(preparedCursor), true);
  const preparedCursorSource = readFileSync(preparedCursor, "utf8");
  assert.match(preparedCursorSource, /bugsprayVideoRipple/);
  assert.match(preparedCursorSource, /const VIDEO_CURSOR_CONFIG =/);
  assert.match(preparedCursorSource, /glideDurationMs: 900/);
  assert.match(preparedCursorSource, /stroke-width="\$\{config\.cursor\.strokeWidth\}"/);
  assert.match(preparedCursorSource, /host\.popover = "manual"/);
  assert.match(preparedCursorSource, /host\.showPopover\(\)/);
  assert.match(preparedCursorSource, /bugsprayVideoTyping/);
  assert.match(preparedCursorSource, /waitForTyping = typingFinished/);
  assert.match(preparedCursorSource, /waitForRipple = rippleFinished/);
  assert.match(preparedCursorSource, /setTimeout\(resolve, config\.ripple\.durationMs\)/);
  assert.match(preparedCursorSource, /}, config\.typing\.startDelayMs\)/);
  assert.match(preparedCursorSource, /}, config\.scrollSettleDelayMs\)/);
  assert.match(preparedCursorSource, /transition: left \$\{config\.cursor\.glideDurationMs\}ms/);
  assert.match(preparedCursorSource, /openingHold \|\| 0, config\.cursor\.glideDurationMs/);
  assert.match(preparedCursorSource, /addInitScript\(installVideoCursor, VIDEO_CURSOR_CONFIG\)/);
  assert.match(preparedCursorSource, /document\.elementsFromPoint\(x, y\)/);
  assert.match(preparedCursorSource, /guardFocusAt\(event\.detail\.x, event\.detail\.y\)/);
  assert.match(preparedCursorSource, /document\.addEventListener\("focusin"/);
  assert.match(preparedCursorSource, /bugsprayVideoHiddenFocus/);
  assert.match(preparedCursorSource, /border-color: color-mix/);
  assert.match(preparedCursorSource, /cursorIsOver\(focused\)/);
  assert.match(preparedCursorSource, /Promise\.all\(\[waitForTyping, scrollFinished\]\)/);
  assert.match(preparedCursorSource, /document\.addEventListener\("scroll"/);
  assert.match(preparedCursorSource, /if \(actionTargetSent\) return/);
  assert.match(preparedCursorSource, /annotationNodeIds\.has\(nodeId\)/);
  assert.match(preparedCursorSource, /name === "style".*display:none!important/);
  assert.match(preparedCursorSource, /animation:none!important/);
  assert.match(preparedCursorSource, /requestAnimationFrame\(typeNext\)/);
  assert.match(preparedCursorSource, /openingHold: interactive \? \$\{openingHold\} : 0/);
  assert.match(preparedCursorSource, /showActions\(\{ cursor: "none", duration: VIDEO_CURSOR_CONFIG\.cursor\.glideDurationMs \}\)/);
  assert.doesNotMatch(preparedCursorSource, /actionAnnotationDurationMs/);
  assert.match(preparedCursorSource, /!firstAction \|\| !openingHoldUsed/);
  assert.match(preparedCursorSource, /setTimeout\(resolve, VIDEO_CURSOR_CONFIG\.finalHoldDurationMs\)/);
  const cursorImplementation = preparedCursorSource.slice(preparedCursorSource.indexOf("const installVideoCursor"));
  assert.doesNotMatch(cursorImplementation, /\b(?:160|500|600|900|1000|1500|1800|2500)\b/);
  assert.match(preparedCursorSource, /sendActionTarget\(style, true\)/);
  assert.match(preparedCursorSource, /if \(target\) await queueFakeClick\(target\)/);
  assert.doesNotMatch(preparedCursorSource, /fakeClickTimer|scheduleFakeClick/);
  assert.match(preparedCursorSource, /bugspray-video-action-click/);
  assert.match(preparedCursorSource, /QA_REPRO_VIDEO_START_PATH/);
  assert.match(preparedCursorSource, /page\.once\("close"/);
  assert.match(preparedCursorSource, /videoEndedAt: Date\.now\(\)/);
  assert.match(preparedCursorSource, /document\.readyState === "loading"/);
  assert.match(preparedCursorSource, /\[role="menuitem"\]/);
  assert.match(preparedCursorSource, /interactive && !videoStartMarked/);

  const frame = path.join(outputDir, "page_481cdd47bf8c056f189fa347050cd151-1784050928778.jpeg");
  const screenshot = path.join(outputDir, "final-state.jpeg");
  writeFileSync(frame, "frame");
  writeFileSync(screenshot, "screenshot");
  assert.equal(artifactForFile(frame), null);
  assert.equal(artifactForFile(screenshot)?.kind, "screenshot");
} finally {
  rmSync(outputDir, { recursive: true, force: true });
}

console.log("repro runner self-check passed");
