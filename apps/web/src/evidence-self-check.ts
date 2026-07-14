import assert from "node:assert/strict";
import type { Artifact, FindingDetail, ReproRun } from "@shared/types";
import { evidenceItems } from "./App.js";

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
  artifacts: [item]
});
const original = artifact("original", "video", "2026-07-14T10:00:00.000Z");
const olderRun = run("older", "2026-07-14T11:00:00.000Z", artifact("older-video", "video", "2026-07-14T13:00:00.000Z"));
const newerRun = run("newer", "2026-07-14T12:00:00.000Z", artifact("newer-video", "video", "2026-07-14T09:00:00.000Z"));
const detail = { artifacts: [original], reproRuns: [newerRun, olderRun] } as FindingDetail;

const items = evidenceItems(detail, "video");
assert.deepEqual(items.map((item) => item.artifact.id), ["original", "older-video", "newer-video"]);
assert.equal(items.at(-1)?.run?.id, "newer");

const frame = artifact("frame", "screenshot", "2026-07-14T13:00:00.000Z");
frame.filename = "page_481cdd47bf8c056f189fa347050cd151-1784050928778.jpeg";
const screenshot = artifact("final-state", "screenshot", "2026-07-14T13:00:01.000Z");
assert.deepEqual(evidenceItems({ artifacts: [frame, screenshot], reproRuns: [] } as unknown as FindingDetail, "screenshot").map((item) => item.artifact.id), ["final-state"]);

console.log("evidence self-check passed");
