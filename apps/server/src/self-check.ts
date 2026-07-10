import { strict as assert } from "node:assert";
import { descriptionSectionLabel, missingDescriptionSections } from "../../shared/descriptions.js";
import { GITHUB_ISSUE_DRAFT_URL_MAX_LENGTH, githubIssueDraftUrl, issueDescription } from "../../shared/issues.js";
import { formatVideoTime, videoShortcut } from "../../shared/video.js";
import { escapeLikePattern } from "./utils.js";
import { parseFindingMetadata } from "./validation.js";

assert.equal(escapeLikePattern("100%_done\\ok"), "100\\%\\_done\\\\ok");
assert.equal(issueDescription({
  description: "Save opens an empty modal",
  reproSteps: ["Click Save"],
  severity: 7.5,
  status: "open",
  tags: ["settings"],
  agentName: "codex-cli",
  url: "http://localhost:3737/settings",
  sourceRunId: null
}, "http://localhost:3737/findings/example"), [
  "Created from bugspray: http://localhost:3737/findings/example",
  "## Description",
  "Save opens an empty modal",
  "## Repro steps",
  "1. Click Save",
  "## Metadata",
  "- Severity: 7.5",
  "- Status: open",
  "- Tags: settings",
  "- Agent: codex-cli",
  "- URL: http://localhost:3737/settings"
].join("\n"));

const githubFinding = {
  title: "Save opens an empty modal",
  description: "Save opens an empty modal",
  reproSteps: ["Click Save"],
  severity: 7.5,
  status: "open" as const,
  tags: ["settings"],
  agentName: "codex-cli",
  url: "http://localhost:3737/settings",
  sourceRunId: null
};
const githubDraft = new URL(githubIssueDraftUrl("acme/widgets", githubFinding, "http://localhost:3737/findings/example"));
assert.equal(githubDraft.pathname, "/acme/widgets/issues/new");
assert.equal(githubDraft.searchParams.get("title"), githubFinding.title);
assert.equal(githubDraft.searchParams.get("body"), issueDescription(githubFinding, "http://localhost:3737/findings/example"));

const oversizedGithubDraft = new URL(githubIssueDraftUrl(
  "acme/widgets",
  { ...githubFinding, description: "x".repeat(GITHUB_ISSUE_DRAFT_URL_MAX_LENGTH) },
  "http://localhost:3737/findings/example"
));
assert.ok(oversizedGithubDraft.toString().length < GITHUB_ISSUE_DRAFT_URL_MAX_LENGTH);
assert.match(oversizedGithubDraft.searchParams.get("body") || "", /details were omitted/);
assert.match(oversizedGithubDraft.searchParams.get("body") || "", /http:\/\/localhost:3737\/findings\/example/);
assert.equal(formatVideoTime(65.9), "1:05");
assert.equal(formatVideoTime(3661), "1:01:01");
assert.equal(formatVideoTime(Infinity), "0:00");
assert.equal(videoShortcut("j"), -10);
assert.equal(videoShortcut("K"), "toggle");
assert.equal(videoShortcut("l"), 10);
assert.equal(videoShortcut("ArrowLeft"), -5);
assert.equal(videoShortcut("ArrowRight"), 5);
assert.equal(videoShortcut("x"), null);
assert.equal(descriptionSectionLabel("  ACTUAL BEHAVIOR: The modal is empty."), "Actual behavior");

const validDescription = [
  "What happened:\nSave opens an empty modal.",
  "Expected behavior:\nThe modal explains the result.",
  "Actual behavior:\nThe modal is empty.",
  "User impact:\nUsers cannot confirm the save.",
  "Evidence:\nSee the attached video."
].join("\n\n");
assert.deepEqual(missingDescriptionSections(validDescription), []);

const baseMetadata = {
  title: "Blank modal",
  description: validDescription,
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

assert.throws(
  () => parseFindingMetadata(JSON.stringify({
    ...baseMetadata,
    description: validDescription.replace(/\n\nEvidence:[\s\S]*$/, "")
  })),
  (error: unknown) => {
    assert.deepEqual((error as { details?: string[] }).details, [
      "metadata.description must include the \"Evidence:\" section."
    ]);
    return true;
  }
);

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
