import assert from "node:assert/strict";
import type { Artifact, FindingDetail, ReproRun } from "@shared/types";
import { activeReproScript, blobToBase64, evidenceGroupLabel, evidenceGroups, hasFixVerifications, isVisibleReproRun } from "./App.js";

const artifact = (id: string, kind: "video" | "screenshot", createdAt: string): Artifact => ({
  id,
  findingId: null,
  reproRunId: null,
  kind,
  filename: `${id}.webm`,
  mimeType: null,
  sizeBytes: 1,
  storagePath: id,
  createdAt,
  url: `/api/artifacts/${id}`
});
const run = (id: string, startedAt: string, item: Artifact): ReproRun => ({
  id,
  findingId: "finding_1",
  startedAt,
  finishedAt: startedAt,
  outcome: "reproduced",
  summary: id,
  exitCode: 0,
  error: null,
  createdArtifacts: [item.id],
  reproScriptArtifactId: null,
  validationAttempt: null,
  validationPurpose: null,
  validationExpectedOutcome: null,
  platformRetry: 0,
  verificationPullRequestUrl: null,
  verificationCommitSha: null,
  verificationTargetUrl: null,
  artifacts: [item]
});
const firstScreenshot = artifact("first-screenshot", "screenshot", "2026-07-14T10:00:00.000Z");
const secondScreenshot = artifact("second-screenshot", "screenshot", "2026-07-14T10:01:00.000Z");
const olderVideo = artifact("older-video", "video", "2026-07-14T13:00:00.000Z");
const olderRun = run("older", "2026-07-14T11:00:00.000Z", olderVideo);
olderRun.artifacts = [olderVideo, artifact("older-screenshot", "screenshot", "2026-07-14T13:01:00.000Z")];
const newerRun = run("newer", "2026-07-14T12:00:00.000Z", artifact("newer-video", "video", "2026-07-14T09:00:00.000Z"));
const emptyRun = run("empty", "2026-07-14T13:00:00.000Z", artifact("unused", "video", "2026-07-14T13:00:00.000Z"));
emptyRun.artifacts = [];
const detail = { id: "finding_1", createdAt: "2026-07-14T10:00:00.000Z", artifacts: [secondScreenshot, firstScreenshot], reproRuns: [emptyRun, newerRun, olderRun] } as FindingDetail;

assert.equal(hasFixVerifications(detail.reproRuns), false);
const groups = evidenceGroups(detail);
assert.deepEqual(groups.map((group) => group.id), ["original:finding_1", "run:older", "run:newer"]);
assert.deepEqual(groups[0].artifacts.map((item) => item.id), ["first-screenshot", "second-screenshot"]);
assert.deepEqual(groups[1].artifacts.map((item) => item.id), ["older-video", "older-screenshot"]);
assert.equal(groups.at(-1)?.run?.id, "newer");
newerRun.verificationPullRequestUrl = "https://github.com/SynclyUS/bugspray/pull/123";
newerRun.verificationCommitSha = "0123456789abcdef0123456789abcdef01234567";
newerRun.verificationTargetUrl = "https://pr-123.example.com";
assert.equal(hasFixVerifications(detail.reproRuns), true);
assert.equal(evidenceGroupLabel(groups.at(-1)!), "Fix verification for PR #123");

const frame = artifact("frame", "screenshot", "2026-07-14T13:00:00.000Z");
frame.filename = "page_481cdd47bf8c056f189fa347050cd151-1784050928778.jpeg";
const screenshot = artifact("final-state", "screenshot", "2026-07-14T13:00:01.000Z");
assert.deepEqual(evidenceGroups({ id: "finding_2", createdAt: frame.createdAt, artifacts: [frame, screenshot], reproRuns: [] } as unknown as FindingDetail)[0].artifacts.map((item) => item.id), ["final-state"]);
assert.deepEqual(evidenceGroups({ id: "finding_3", createdAt: frame.createdAt, artifacts: [frame], reproRuns: [emptyRun] } as unknown as FindingDetail), []);

const failedValidation = run("failed-validation", "2026-07-14T14:00:00.000Z", artifact("failed-validation-video", "video", "2026-07-14T14:00:00.000Z"));
failedValidation.outcome = "inconclusive";
failedValidation.validationAttempt = 1;
failedValidation.validationPurpose = "submission";
failedValidation.validationExpectedOutcome = "reproduced";
const manualInconclusive = run("manual-inconclusive", "2026-07-14T15:00:00.000Z", artifact("manual-inconclusive-video", "video", "2026-07-14T15:00:00.000Z"));
manualInconclusive.outcome = "inconclusive";
assert.equal(isVisibleReproRun(failedValidation), false);
assert.equal(isVisibleReproRun(manualInconclusive), true);
assert.deepEqual(evidenceGroups({
  id: "finding_4",
  createdAt: failedValidation.startedAt,
  artifacts: [],
  reproRuns: [manualInconclusive, failedValidation]
} as unknown as FindingDetail).map((group) => group.id), ["run:manual-inconclusive"]);

const originalScript = { ...screenshot, id: "script-original", kind: "repro_script" as const };
const candidateScript = { ...screenshot, id: "script-candidate", kind: "repro_script" as const };
assert.equal(activeReproScript({
  activeReproScriptArtifactId: originalScript.id,
  artifacts: [candidateScript, originalScript]
} as unknown as FindingDetail)?.id, originalScript.id);
assert.equal(await blobToBase64(new Blob(["repro script"])), Buffer.from("repro script").toString("base64"));

console.log("evidence self-check passed");
