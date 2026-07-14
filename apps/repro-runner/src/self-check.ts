import assert from "node:assert/strict";
import {
  MAX_ARTIFACT_BYTES,
  MAX_TOTAL_ARTIFACT_BYTES,
  decorateReproScript,
  enforceOutputCaps,
  parseBundle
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
assert.throws(() => parseBundle({ mode: "future" }), /mode must be repro or validate_auth/);

console.log("repro runner self-check passed");
