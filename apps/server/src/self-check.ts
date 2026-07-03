import { strict as assert } from "node:assert";
import { escapeLikePattern } from "./utils.js";
import { parseFindingMetadata } from "./validation.js";

assert.equal(escapeLikePattern("100%_done\\ok"), "100\\%\\_done\\\\ok");

const valid = parseFindingMetadata(
  JSON.stringify({
    title: "  Blank modal  ",
    description: "Save opens an empty modal",
    severity: 7.5,
    reproSteps: [" Open settings ", "Click Save"],
    url: "http://localhost:3737/settings",
    agentName: "codex-cli"
  })
);
assert.equal(valid.title, "Blank modal");
assert.equal(valid.severity, 7.5);
assert.deepEqual(valid.reproSteps, ["Open settings", "Click Save"]);

assert.throws(() => parseFindingMetadata("{bad json"), /metadata must be valid JSON/);

try {
  parseFindingMetadata(JSON.stringify({ title: "", severity: "7", reproSteps: [1], extra: true }));
  assert.fail("invalid metadata should throw");
} catch (error) {
  assert.equal((error as { status?: number }).status, 400);
  assert.deepEqual((error as { details?: string[] }).details, [
    "metadata.extra is not allowed. Allowed fields: title, description, url, severity, reproSteps, agentName, sourceRunId, appBaseUrl.",
    "metadata.title must not be empty.",
    "metadata.description is required and must be a non-empty string.",
    "metadata.severity must be a number from 1.0 to 10.0.",
    "metadata.reproSteps[0] must be a string."
  ]);
}

console.log("self-check passed");
