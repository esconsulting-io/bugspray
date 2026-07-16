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
  prepareReproScript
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

const outputDir = mkdtempSync(path.join(tmpdir(), "bugspray-runner-check-"));
try {
  const preparedScript = prepareReproScript(Buffer.from("// repro"), "uploaded.ts", outputDir);
  assert.equal(path.basename(preparedScript), "repro.spec.ts");
  assert.equal(readFileSync(preparedScript, "utf8"), 'import "./bugspray-video-cursor.mjs";\n// repro');
  assert.equal(existsSync(path.join(outputDir, "bugspray-video-cursor.mjs")), true);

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
