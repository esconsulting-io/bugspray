import { strict as assert } from "node:assert";
import {
  descriptionDisplayLines,
  descriptionSectionLabel,
  missingDescriptionSections
} from "../../shared/descriptions.js";
import { issueDescription } from "../../shared/issues.js";
import {
  activeReproStepIndex,
  formatVideoTime,
  nextVideoPlaybackRate,
  parseReproStepTimingArtifact,
  shouldPauseCanonicalRepro,
  shouldRetainReproVideo,
  videoShortcut
} from "../../shared/video.js";
import { FINDING_ANALYSIS_CONFIDENCES } from "../../shared/types.js";
import { findingStatusAfterCanonicalRepro } from "./finding-activity.js";
import { escapeLikePattern, findingSearchPattern, findingSearchPatterns } from "./utils.js";
import { parseFindingMetadata } from "./validation.js";

assert.equal(escapeLikePattern("100%_done\\ok"), "100\\%\\_done\\\\ok");
assert.ok(findingSearchPattern("a".repeat(48)));
assert.equal(findingSearchPattern("a".repeat(49)), null);
assert.ok(findingSearchPattern("%".repeat(24)));
assert.equal(findingSearchPattern("%".repeat(25)), null);
assert.deepEqual(findingSearchPatterns("unassociated Emails Account"), {
  exact: "%unassociated Emails Account%",
  tokens: ["%unassociated%", "%Emails%", "%Account%"]
});
assert.deepEqual(findingSearchPatterns("Account  account emails"), {
  exact: "%Account account emails%",
  tokens: ["%account%", "%emails%"]
});
assert.deepEqual(new Set(findingSearchPatterns("Ä ä Ä")?.tokens), new Set(["%Ä%", "%ä%"]));
assert.deepEqual(new Set(findingSearchPatterns("ä Ä ä")?.tokens), new Set(["%Ä%", "%ä%"]));
assert.deepEqual(findingSearchPatterns("one two three four five six seven eight nine"), {
  exact: "%one two three four five six seven eight nine%",
  tokens: []
});
assert.equal(findingSearchPatterns("a".repeat(49)), null);
assert.equal(findingStatusAfterCanonicalRepro("fixed", "reproduced", "unconfirmed"), "fixed");
assert.equal(findingStatusAfterCanonicalRepro("fixed", "reproduced", "merged"), "in_progress");
assert.equal(findingStatusAfterCanonicalRepro("fixed", "reproduced", "none"), "open");
assert.equal(findingStatusAfterCanonicalRepro("open", "not_reproduced", "none"), "fixed");
assert.equal(issueDescription({
  description: "Save opens an empty modal",
  reproSteps: ["Type [`Sam Rivera`](copy) into `Name`", "Click Save"],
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
  "1. Type `Sam Rivera` into `Name`",
  "2. Click Save",
  "## Metadata",
  "- Severity: 7.5",
  "- Status: open",
  "- Tags: settings",
  "- Agent: codex-cli",
  "- URL: http://localhost:3737/settings"
].join("\n"));
assert.match(issueDescription({
  description: "Save opens an empty modal",
  reproSteps: ["Click Save"],
  severity: 7.5,
  status: "open",
  tags: [],
  agentName: null,
  url: null,
  sourceRunId: null
}, "http://localhost:3737/findings/example", "Alice Example"), /- Created by: Alice Example via Bugspray/);

assert.equal(formatVideoTime(65.9), "1:05");
assert.equal(formatVideoTime(3661), "1:01:01");
assert.equal(formatVideoTime(Infinity), "0:00");
assert.equal(nextVideoPlaybackRate(1.99905, 0.25), 2.25);
assert.equal(nextVideoPlaybackRate(2.15, -0.25), 2);
assert.equal(nextVideoPlaybackRate(3, 0.25), 3);
assert.equal(nextVideoPlaybackRate(0.5, -0.25), 0.5);
assert.equal(videoShortcut("j"), -10);
assert.equal(videoShortcut("K"), "toggle");
assert.equal(videoShortcut(" "), "toggle");
assert.equal(videoShortcut("l"), 10);
assert.equal(videoShortcut("D"), null);
assert.equal(videoShortcut("F"), "fullscreen");
assert.equal(videoShortcut("m"), "mute");
assert.equal(videoShortcut("s"), null);
assert.equal(videoShortcut("T"), "theater");
assert.equal(videoShortcut("ArrowLeft"), -5);
assert.equal(videoShortcut("ArrowRight"), 5);
assert.equal(videoShortcut("x"), null);
const reproStepTimings = parseReproStepTimingArtifact({
  version: 1,
  steps: [
    { index: 1, startMs: 0 },
    { index: 2, startMs: 2_500 },
    { index: 3, startMs: 6_000 }
  ]
});
assert.deepEqual(reproStepTimings.map(({ index }) => index), [1, 2, 3]);
assert.equal(activeReproStepIndex(reproStepTimings, 0), 1);
assert.equal(activeReproStepIndex(reproStepTimings, 5.9), 2);
assert.equal(activeReproStepIndex(reproStepTimings, 6), 3);
assert.deepEqual(parseReproStepTimingArtifact({
  version: 1,
  steps: [{ index: 2, startMs: 0 }]
}), []);
assert.deepEqual(parseReproStepTimingArtifact({
  version: 1,
  steps: [{ index: 1, startMs: -1 }]
}), []);
const repeatedRepro = {
  outcome: "not_reproduced" as const,
  summary: "The bug is absent.",
  error: null,
  reproScriptArtifactId: "artifact_script",
  validationPurpose: null,
  verificationPullRequestUrl: null,
  verificationCommitSha: null,
  verificationTargetUrl: null
};
assert.equal(shouldRetainReproVideo(repeatedRepro, repeatedRepro), false);
assert.equal(shouldPauseCanonicalRepro(repeatedRepro, repeatedRepro), false);
const repeatedInconclusive = {
  ...repeatedRepro,
  outcome: "inconclusive" as const,
  summary: "Could not verify the settled state.",
  error: "Timed out waiting for locator."
};
assert.equal(shouldPauseCanonicalRepro(repeatedInconclusive, repeatedInconclusive), true);
assert.equal(shouldPauseCanonicalRepro(
  { ...repeatedInconclusive, error: "A different timeout." },
  repeatedInconclusive
), false);
assert.equal(shouldPauseCanonicalRepro({ ...repeatedInconclusive, error: null }, repeatedInconclusive), false);
assert.equal(shouldRetainReproVideo({ ...repeatedRepro, outcome: "reproduced" }, repeatedRepro), true);
assert.equal(shouldRetainReproVideo({ ...repeatedRepro, summary: "A different result." }, repeatedRepro), true);
assert.equal(shouldRetainReproVideo({ ...repeatedRepro, reproScriptArtifactId: "artifact_new" }, repeatedRepro), true);
assert.equal(shouldRetainReproVideo({ ...repeatedRepro, validationPurpose: "replacement" }, repeatedRepro), true);
const repeatedValidation = { ...repeatedRepro, validationPurpose: "submission" as const };
assert.equal(shouldRetainReproVideo(repeatedValidation, repeatedValidation), false);
const repeatedReplacement = { ...repeatedRepro, validationPurpose: "replacement" as const };
assert.equal(shouldRetainReproVideo(repeatedReplacement, repeatedReplacement), false);
const fixVerification = { ...repeatedRepro, verificationPullRequestUrl: "https://github.com/SynclyUS/bugspray/pull/1" };
assert.equal(shouldRetainReproVideo(fixVerification, fixVerification), true);
assert.equal(shouldRetainReproVideo(repeatedRepro, null), true);
assert.equal(descriptionSectionLabel("  ACTUAL BEHAVIOR: The modal is empty."), "Actual behavior");
assert.deepEqual(descriptionDisplayLines("What happened:\n \t\nSave opens an empty modal."), [
  "What happened:",
  "Save opens an empty modal."
]);
assert.deepEqual(descriptionDisplayLines("What happened: Save opens an empty modal.\n\nExpected behavior:"), [
  "What happened: Save opens an empty modal.",
  "",
  "Expected behavior:"
]);
assert.deepEqual(descriptionDisplayLines("What happened:\nFirst paragraph.\n\nSecond paragraph."), [
  "What happened:",
  "First paragraph.",
  "",
  "Second paragraph."
]);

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
  analysis: "The settled UI contradicts the documented save contract; request and implementation details were not inspected.",
  analysisConfidence: "medium",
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
assert.equal(valid.analysis, baseMetadata.analysis);
assert.equal(valid.analysisConfidence, "medium");
assert.deepEqual(valid.reproSteps, ["Open settings", "Click Save"]);
assert.deepEqual(valid.tags, ["UI", "settings"]);
assert.equal(valid.notifySlack, null);
for (const analysisConfidence of FINDING_ANALYSIS_CONFIDENCES) {
  assert.equal(
    parseFindingMetadata(JSON.stringify({ ...baseMetadata, analysisConfidence })).analysisConfidence,
    analysisConfidence
  );
}
assert.equal(parseFindingMetadata(JSON.stringify({ ...baseMetadata, notifySlack: true })).notifySlack, true);
assert.equal(parseFindingMetadata(JSON.stringify({ ...baseMetadata, notifySlack: false })).notifySlack, false);
assert.throws(
  () => parseFindingMetadata(JSON.stringify({ ...baseMetadata, notifySlack: "false" })),
  (error: unknown) => {
    assert.deepEqual((error as { details?: string[] }).details, [
      "metadata.notifySlack must be a boolean when provided."
    ]);
    return true;
  }
);
assert.equal(valid.requiresAuth, false);
assert.equal(valid.authProfileId, null);

assert.throws(
  () => parseFindingMetadata(JSON.stringify({ ...baseMetadata, analysis: undefined })),
  (error: unknown) => {
    assert.deepEqual((error as { details?: string[] }).details, [
      "metadata.analysis is required and must be a non-empty string."
    ]);
    return true;
  }
);
assert.throws(
  () => parseFindingMetadata(JSON.stringify({ ...baseMetadata, analysisConfidence: "certain" })),
  (error: unknown) => {
    assert.deepEqual((error as { details?: string[] }).details, [
      "metadata.analysisConfidence must be one of: low, medium, high."
    ]);
    return true;
  }
);
assert.throws(
  () => parseFindingMetadata(JSON.stringify({ ...baseMetadata, analysisConfidence: undefined })),
  (error: unknown) => {
    assert.deepEqual((error as { details?: string[] }).details, [
      "metadata.analysisConfidence must be one of: low, medium, high."
    ]);
    return true;
  }
);

const protectedFinding = parseFindingMetadata(JSON.stringify({
  ...baseMetadata,
  requiresAuth: true,
  authProfileId: "auth_member"
}));
assert.equal(protectedFinding.requiresAuth, true);
assert.equal(protectedFinding.authProfileId, "auth_member");

assert.throws(
  () => parseFindingMetadata(JSON.stringify({ ...baseMetadata, requiresAuth: true })),
  (error: unknown) => {
    assert.deepEqual((error as { details?: string[] }).details, [
      "metadata.authProfileId is required when metadata.requiresAuth is true."
    ]);
    return true;
  }
);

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
  () => parseFindingMetadata(JSON.stringify({ ...baseMetadata, requiresAuth: false, authProfileId: "auth_member" })),
  (error: unknown) => {
    assert.deepEqual((error as { details?: string[] }).details, [
      "metadata.authProfileId requires metadata.requiresAuth to be true."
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
  () => parseFindingMetadata(JSON.stringify({ ...baseMetadata, tags: ["triage\n- Status: fixed"] })),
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
    "metadata.extra is not allowed. Allowed fields: title, description, analysis, analysisConfidence, url, severity, reproSteps, tags, agentName, sourceRunId, appBaseUrl, requiresAuth, authProfileId, notifySlack, reproValidationRequired.",
    "metadata.title must not be empty.",
    "metadata.description is required and must be a non-empty string.",
    "metadata.analysis is required and must be a non-empty string.",
    "metadata.analysisConfidence must be one of: low, medium, high.",
    "metadata.url is required and must be a non-empty string.",
    "metadata.severity must be a number from 1.0 to 10.0.",
    "metadata.reproSteps[0] must be a string."
  ]);
}

console.log("self-check passed");
