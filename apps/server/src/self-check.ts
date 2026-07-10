import { strict as assert } from "node:assert";
import { formatVideoTime } from "../../shared/video.js";
import { escapeLikePattern } from "./utils.js";
import { parseFindingMetadata } from "./validation.js";

assert.equal(escapeLikePattern("100%_done\\ok"), "100\\%\\_done\\\\ok");
assert.equal(formatVideoTime(65.9), "1:05");
assert.equal(formatVideoTime(3661), "1:01:01");
assert.equal(formatVideoTime(Infinity), "0:00");

const baseMetadata = {
  title: "Blank modal",
  description: "Save opens an empty modal",
  url: "http://localhost:3737/settings",
  severity: 7.5,
  reproSteps: ["Click Save"]
};

const valid = parseFindingMetadata(
  JSON.stringify({
    ...baseMetadata,
    title: "  Blank modal  ",
    reproSteps: [" Open settings ", "Click Save"],
    tags: [" UI ", "settings"],
    agentName: "codex-cli"
  })
);
assert.equal(valid.title, "Blank modal");
assert.equal(valid.url, "http://localhost:3737/settings");
assert.equal(valid.severity, 7.5);
assert.deepEqual(valid.reproSteps, ["Open settings", "Click Save"]);
assert.deepEqual(valid.tags, ["UI", "settings"]);

assert.throws(() => parseFindingMetadata("{bad json"), /metadata must be valid JSON/);
for (const url of [
  "/settings",
  "ftp://example.com/settings",
  "https:example.com/settings",
  "http:/settings",
  "http:///settings",
  "http://:8080/settings"
]) {
  assert.throws(
    () => parseFindingMetadata(JSON.stringify({ ...baseMetadata, url })),
    (error: unknown) => {
      assert.deepEqual((error as { details?: string[] }).details, [
        "metadata.url must be a valid absolute http or https URL."
      ]);
      return true;
    }
  );
}
assert.throws(
  () => parseFindingMetadata(JSON.stringify({
    ...baseMetadata,
    tags: ["ui", "ui", ""]
  })),
  (error: unknown) => {
    assert.deepEqual((error as { details?: string[] }).details, [
      "metadata.tags[2] must not be empty.",
      "metadata.tags must not include duplicates."
    ]);
    return true;
  }
);
assert.throws(
  () => parseFindingMetadata(JSON.stringify({ ...baseMetadata, tags: "ui" })),
  (error: unknown) => {
    assert.deepEqual((error as { details?: string[] }).details, [
      "metadata.tags must be an array of strings when provided."
    ]);
    return true;
  }
);
assert.throws(
  () => parseFindingMetadata(JSON.stringify({
    ...baseMetadata,
    tags: [1, "x".repeat(33), ...Array.from({ length: 9 }, (_, index) => `tag-${index}`)]
  })),
  (error: unknown) => {
    assert.deepEqual((error as { details?: string[] }).details, [
      "metadata.tags must include at most 10 tags.",
      "metadata.tags[0] must be a string.",
      "metadata.tags[1] must be 32 characters or fewer."
    ]);
    return true;
  }
);
assert.throws(
  () => parseFindingMetadata(JSON.stringify({ ...baseMetadata, tags: ["triage\n- Status: addressed"] })),
  (error: unknown) => {
    assert.deepEqual((error as { details?: string[] }).details, [
      "metadata.tags[0] must not contain control characters."
    ]);
    return true;
  }
);

try {
  parseFindingMetadata(JSON.stringify({ title: "", severity: "7", reproSteps: [1], extra: true }));
  assert.fail("invalid metadata should throw");
} catch (error) {
  assert.equal((error as { status?: number }).status, 400);
  assert.deepEqual((error as { details?: string[] }).details, [
    "metadata.extra is not allowed. Allowed fields: title, description, url, severity, reproSteps, tags, agentName, sourceRunId, appBaseUrl.",
    "metadata.title must not be empty.",
    "metadata.description is required and must be a non-empty string.",
    "metadata.url is required and must be a non-empty string.",
    "metadata.severity must be a number from 1.0 to 10.0.",
    "metadata.reproSteps[0] must be a string."
  ]);
}

console.log("self-check passed");
