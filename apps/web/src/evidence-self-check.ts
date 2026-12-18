import { VideoPlayer } from "./components/video-player.js";
import { EvidenceSourceButton } from "./components/evidence-source-button.js";
import assert from "node:assert/strict";
import { register } from "node:module";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Artifact, FindingDetail, ReproRun } from "@shared/types";
import { activeReproScript, EvidenceDetails, EvidenceStrip, evidenceGroupLabel, evidenceGroups, formatRelativeDate, hasFixVerifications, InlineCodeText, isVisibleReproRun, pendingReproLabel, queueStatusDetails, RelativeTimestamp, ReproHistoryTable, ReproStepText } from "./App.js";
import { parseReproInputs, reproStepMarkdown } from "@shared/repro-inputs";

assert.equal(
  renderToStaticMarkup(createElement(InlineCodeText, { children: "Click `Save` on `/settings`." })),
  '<span class="[overflow-wrap:anywhere]">Click <code class="rounded bg-slate-200 px-1 py-0.5 font-mono text-[0.9em] text-slate-950 ring-1 ring-inset ring-slate-300">Save</code> on <code class="rounded bg-slate-200 px-1 py-0.5 font-mono text-[0.9em] text-slate-950 ring-1 ring-inset ring-slate-300">/settings</code>.</span>'
);
assert.equal(renderToStaticMarkup(createElement(InlineCodeText, { children: "Click `Save." })), '<span class="[overflow-wrap:anywhere]">Click `Save.</span>');
assert.equal(renderToStaticMarkup(createElement(InlineCodeText, { children: "\u001b[2mexpect(\u001b[22m\u001b[31mlocator\u001b[39m) failed" })), '<span class="[overflow-wrap:anywhere]">expect(locator) failed</span>');
const inputStep = "Type [`Quarterly renewal review`](copy) into `Name`, then select `Active`.";
const inputMarkup = renderToStaticMarkup(createElement(ReproStepText, { children: inputStep }));
assert.equal((inputMarkup.match(/data-testid="repro-input-copy"/g) || []).length, 1);
assert.match(inputMarkup, /aria-label="Copy input text"/);
assert.doesNotMatch(inputMarkup, /\(copy\)/);
assert.equal(reproStepMarkdown(inputStep), "Type `Quarterly renewal review` into `Name`, then select `Active`.");
for (const value of ["  Keep spaces  ", "First line\nSecond line", "Use `customerName`", "<script>alert('test')</script>", "a ](copy) b", "Describe the customer’s renewal 📝"]) {
  const delimiter = value.includes("`") ? "``" : "`";
  const step = `Enter [${delimiter}${value}${delimiter}](copy).`;
  assert.deepEqual(parseReproInputs(step).filter((part) => part.kind === "input").map((part) => part.text), [value]);
  const markup = renderToStaticMarkup(createElement(ReproStepText, { children: step }));
  assert.doesNotMatch(markup, /<script>/);
}
const twoInputs = "Fill [`Sam Rivera`](copy) and [`sam@example.com`](copy).";
assert.equal(parseReproInputs(twoInputs).filter((part) => part.kind === "input").length, 2);
for (const step of ["Select `Active`.", "Type [`unfinished](copy).", "Click `Save`.", "Enter text."]) {
  assert.equal(parseReproInputs(step).some((part) => part.kind === "input"), false);
  assert.equal(reproStepMarkdown(step), step);
}
assert.equal(pendingReproLabel("starting"), "Starting");
assert.equal(formatRelativeDate("2026-08-21T11:59:00.000Z", Date.parse("2026-08-21T12:00:00.000Z")), "1 minute ago");
assert.equal(formatRelativeDate("2026-08-21T10:00:00.000Z", Date.parse("2026-08-21T12:00:00.000Z")), "2 hours ago");
assert.equal(formatRelativeDate("2026-08-18T12:00:00.000Z", Date.parse("2026-08-21T12:00:00.000Z")), "3 days ago");
assert.equal(
  renderToStaticMarkup(createElement(RelativeTimestamp, { timestamp: "2026-08-21T11:59:00.000Z", now: Date.parse("2026-08-21T12:00:00.000Z") })),
  '<time dateTime="2026-08-21T11:59:00.000Z" title="2026-08-21T11:59:00.000Z">1 minute ago</time>'
);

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
  queuedAt: startedAt,
  startedAt,
  finishedAt: startedAt,
  outcome: "reproduced",
  queuePosition: null,
  activeWorkers: null,
  workerCapacity: null,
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
const queuedRetry = run("queued-retry", "2026-07-14T10:00:00.000Z", artifact("unused-retry", "video", "2026-07-14T10:00:00.000Z"));
queuedRetry.runnerStatus = "queued";
queuedRetry.retryAt = "2026-07-14T10:02:00.000Z";
queuedRetry.platformRetry = 1;
assert.match(queueStatusDetails(queuedRetry, Date.parse("2026-07-14T10:01:00.000Z")) || "", /scheduled for/);
assert.equal(queueStatusDetails(queuedRetry, Date.parse("2026-07-14T10:03:00.000Z")), "Automatic retry is ready; waiting for a runner");
const secondScreenshot = artifact("second-screenshot", "screenshot", "2026-07-14T10:01:00.000Z");
const olderVideo = artifact("older-video", "video", "2026-07-14T13:00:00.000Z");
const olderRun = run("older", "2026-07-14T11:00:00.000Z", olderVideo);
olderRun.artifacts = [olderVideo, artifact("older-screenshot", "screenshot", "2026-07-14T13:01:00.000Z")];
const newerRun = run("newer", "2026-07-14T12:00:00.000Z", artifact("newer-video", "video", "2026-07-14T09:00:00.000Z"));
const newestRun = run("newest", "2026-07-14T14:00:00.000Z", artifact("newest-video", "video", "2026-07-14T14:00:00.000Z"));
const hiddenExitCodeRun = run("hidden-exit-code", "2026-07-14T15:00:00.000Z", artifact("hidden-exit-code-video", "video", "2026-07-14T15:00:00.000Z"));
hiddenExitCodeRun.exitCode = 97;
const [hiddenExitCodeGroup] = evidenceGroups({
  id: "finding_hidden_exit_code",
  createdAt: hiddenExitCodeRun.startedAt!,
  artifacts: [],
  reproRuns: [hiddenExitCodeRun]
} as unknown as FindingDetail);
assert.ok(hiddenExitCodeGroup);
const reproHistoryMarkup = renderToStaticMarkup(createElement(ReproHistoryTable, { runs: [hiddenExitCodeRun], showFixVerifications: false, now: Date.parse(hiddenExitCodeRun.startedAt!) }));
const evidenceDetailsMarkup = renderToStaticMarkup(createElement(EvidenceDetails, { group: hiddenExitCodeGroup, now: Date.parse(hiddenExitCodeRun.startedAt!) }));
const hiddenExitCodeMarkup = [
  reproHistoryMarkup,
  evidenceDetailsMarkup
];
assert.equal(hiddenExitCodeRun.exitCode, 97);
assert.match(
  evidenceDetailsMarkup,
  /xl:grid-cols-\[1fr_1fr_1fr_2fr\]/
);
assert.match(evidenceDetailsMarkup, /xl:gap-x-5/);
assert.ok(
  evidenceDetailsMarkup.indexOf(">Duration</dt>") < evidenceDetailsMarkup.indexOf(">Summary</dt>")
);
hiddenExitCodeMarkup.forEach((markup) => {
  assert.doesNotMatch(markup, /Exit code/);
  assert.equal(markup.includes(">97<"), false);
});
olderRun.error = "\u001b[31mrun/runner_old-AbCd/repro.spec.ts:17:1\u001b[39m\nPlaywright repro timed out.\nSignal: SIGKILL";
newerRun.summary = olderRun.summary;
newerRun.error = "Locator: getByRole('tab', { name: 'Runs' })\nError: element(s) not found";
newestRun.summary = olderRun.summary;
newestRun.error = "run/runner_new-EfGh/repro.spec.ts:18:2\nPlaywright repro timed out.\nSignal: SIGKILL";
newestRun.reproScriptArtifactId = "replacement-script";
newestRun.validationPurpose = "replacement";
const healthyRun = run("healthy", "2026-07-14T13:30:00.000Z", artifact("healthy-video", "video", "2026-07-14T13:30:00.000Z"));
healthyRun.outcome = "not_reproduced";
const emptyRun = run("empty", "2026-07-14T13:00:00.000Z", artifact("unused", "video", "2026-07-14T13:00:00.000Z"));
emptyRun.artifacts = [];
const detail = { id: "finding_1", createdAt: "2026-07-14T10:00:00.000Z", artifacts: [secondScreenshot, firstScreenshot], reproRuns: [emptyRun, newestRun, healthyRun, newerRun, olderRun] } as FindingDetail;

assert.equal(hasFixVerifications(detail.reproRuns), false);
const groups = evidenceGroups(detail);
assert.deepEqual(groups.map((group) => group.id), ["run:healthy", "run:newest"]);
assert.deepEqual(groups.at(-1)?.artifacts.map((item) => item.id), ["newest-video"]);
newerRun.verificationPullRequestUrl = "https://github.com/SynclyUS/bugspray/pull/123";
newerRun.verificationCommitSha = "0123456789abcdef0123456789abcdef01234567";
newerRun.verificationTargetUrl = "https://pr-123.example.com";
assert.equal(hasFixVerifications(detail.reproRuns), true);
const verificationHistoryMarkup = renderToStaticMarkup(createElement(ReproHistoryTable, {
  runs: [newerRun],
  showFixVerifications: true,
  pullRequestStatuses: { [newerRun.id]: "merged" },
  now: Date.parse(newerRun.startedAt!)
}));
assert.match(
  verificationHistoryMarkup,
  />Merged</
);
assert.match(verificationHistoryMarkup, /class="inline-flex items-center gap-2 whitespace-nowrap"/);
assert.match(verificationHistoryMarkup, /<col style="width:12rem"\/><col style="width:10rem"\/><col style="width:10.5rem"\/>/);
const verificationGroups = evidenceGroups(detail);
assert.deepEqual(verificationGroups.map((group) => group.id), ["run:newer", "run:healthy", "run:newest"]);
assert.equal(evidenceGroupLabel(verificationGroups[0]!), "Fix verification for PR #123");
// A PR link identifies the build; the recorded outcome determines its meaning.
for (const [outcome, label, color] of [
  ["not_reproduced", "Passed", "emerald"],
  ["reproduced", "Still failing", "red"],
  ["inconclusive", "Inconclusive", "amber"],
  ["failed_to_run", "Failed to run", "orange"],
  ["cancelled", "Cancelled", "slate"],
  ["queued", "Queued", "blue"],
  ["starting", "Starting", "cyan"],
  ["running", "Running", "cyan"]
] as const) {
  const active = outcome === "queued" || outcome === "starting" || outcome === "running";
  const group = {
    ...verificationGroups[0]!,
    run: { ...newerRun, outcome: active ? null : outcome, runnerStatus: active ? outcome : "finished" as const }
  };
  const strip = renderToStaticMarkup(createElement(EvidenceStrip, {
    groups: [group, groups[0]!], selectedId: group.id, onSelect: () => {}
  }));
  const button = strip.match(/<button[^>]*>[\s\S]*?<\/button>/)![0];
  assert.match(button, new RegExp(`>${label}</`));
  assert.match(button, new RegExp(`border-${color}-200 bg-${color}-50`));
  assert.match(button, new RegExp(`aria-label="Show fix verification for pr #123 evidence · ${label} from `));
  assert.match(button, /PR #123 verification/);
  assert.match(button, /aria-pressed="true"/);
  const details = renderToStaticMarkup(createElement(EvidenceDetails, { group, now: Date.parse(newerRun.startedAt!) }));
  assert.match(details, new RegExp(`border-${color}-200 bg-${color}-50`));
  assert.match(details, new RegExp(`>${label}<`));
  const sourceButton = renderToStaticMarkup(createElement(EvidenceSourceButton, {
    label: "Attempt 1", run: group.run, timestamp: group.timestamp,
    available: true, selected: true, onSelect: () => {}
  }));
  assert.match(sourceButton, new RegExp(`>${label}</`));
  assert.match(sourceButton, new RegExp(`border-${color}-200 bg-${color}-50`));
  assert.match(sourceButton, /Attempt 1/);
  assert.match(sourceButton, /Fix verification · PR #123/);
  assert.match(sourceButton, /aria-pressed="true"/);
}
const originalGroup = { id: "original", artifacts: [healthyRun.artifacts![0]!], run: null, timestamp: healthyRun.startedAt! };
const originalStrip = renderToStaticMarkup(createElement(EvidenceStrip, {
  groups: [originalGroup, groups[0]!], selectedId: originalGroup.id, onSelect: () => {}
}));
const originalButton = originalStrip.match(/<button[^>]*>[\s\S]*?<\/button>/)![0];
assert.match(originalButton, />Original</);
assert.match(originalButton, /border-slate-200 bg-slate-50/);
assert.doesNotMatch(originalButton, /Passed|Fix verification/);
const originalSource = renderToStaticMarkup(createElement(EvidenceSourceButton, {
  label: "Original report", run: null, timestamp: originalGroup.timestamp,
  available: false, selected: false, onSelect: () => {}
}));
assert.match(originalSource, /disabled=""/);
assert.match(originalSource, /Original report/);
assert.doesNotMatch(originalSource, /Passed|Fix verification|bg-emerald/);
const ordinarySource = renderToStaticMarkup(createElement(EvidenceSourceButton, {
  label: "Attempt 2", run: { ...newerRun, outcome: "reproduced", verificationPullRequestUrl: null },
  timestamp: originalGroup.timestamp, available: true, selected: true, onSelect: () => {}
}));
assert.match(ordinarySource, />Still failing</);
assert.doesNotMatch(ordinarySource, /Fix verification|PR #/);
const unselectedSource = renderToStaticMarkup(createElement(EvidenceSourceButton, {
  label: "Attempt 1", run: { ...newerRun, outcome: "not_reproduced" },
  timestamp: originalGroup.timestamp, available: true, selected: false, onSelect: () => {}
}));
assert.match(unselectedSource, />Passed</);
assert.match(unselectedSource, /title="Attempt 1 · Passed · Fix verification · PR #123/);
assert.doesNotMatch(unselectedSource, />Fix verification/);
// Vite supplies this static sprite URL in the browser; it has no bearing on evidence state.
register('data:text/javascript,' + encodeURIComponent(`
  export async function resolve(specifier, context, nextResolve) {
    if (specifier.endsWith('.svg?url&no-inline')) return {
      url: 'data:text/javascript,export default "sprite.svg";', shortCircuit: true
    };
    return nextResolve(specifier, context);
  }
`), import.meta.url);
const { EvidenceTab } = await import("./next/finding-review.js");
const newViewMarkup = renderToStaticMarkup(createElement(EvidenceTab, {
  detail: { ...detail, description: "Expected behavior: Retain the filter.", reproSteps: [],
    artifacts: [], reproRuns: [healthyRun, { ...newerRun, outcome: "reproduced" }] },
  attempts: new Map([[healthyRun.id, 1], [newerRun.id, 2]]),
  selectedEvidenceId: `run:${healthyRun.id}`, reproError: "", onDismissReproError: () => {},
  videoRef: { current: null }, controlsRequest: 0, onActiveStep: () => {},
  onSelectEvidence: () => {}, activeStep: null, onSeek: () => {}
}));
assert.match(newViewMarkup, />Attempt 1</);
assert.match(newViewMarkup, />Passed</);
assert.match(newViewMarkup, />Attempt 2</);
assert.match(newViewMarkup, />Still failing</);
assert.match(newViewMarkup, /bg-emerald-50/);
assert.match(newViewMarkup, /bg-red-50/);
const verificationDetailsMarkup = renderToStaticMarkup(createElement(EvidenceDetails, {
  group: verificationGroups[0]!,
  now: Date.parse(newerRun.startedAt!)
}));
assert.match(
  verificationDetailsMarkup,
  /xl:grid-cols-\[1fr_1fr_1fr_1fr_2fr\]/
);
assert.match(verificationDetailsMarkup, /xl:gap-x-5/);
assert.match(
  verificationDetailsMarkup,
  /<code class="mt-1 block text-xs" title="0123456789abcdef0123456789abcdef01234567">0123456<\/code>/
);
assert.match(
  verificationDetailsMarkup,
  /<div class="sm:col-span-2 sm:row-start-3 xl:col-span-1 xl:col-start-auto xl:row-start-auto"><dt[^>]*>Summary<\/dt>/
);
assert.match(
  verificationDetailsMarkup,
  /<div class="sm:col-start-2 sm:row-start-2 xl:col-start-auto xl:row-start-auto"><dt[^>]*>Duration<\/dt>/
);
assert.ok(
  verificationDetailsMarkup.indexOf(">Duration</dt>") < verificationDetailsMarkup.indexOf(">Summary</dt>")
);
assert.match(
  verificationDetailsMarkup,
  /<div class="sm:col-span-2 xl:col-span-full"><dt[^>]*>Error<\/dt>/
);
newerRun.outcome = "not_run";
assert.equal(isVisibleReproRun(newerRun), false);

const screenshot = artifact("final-state", "screenshot", "2026-07-14T13:00:01.000Z");
assert.deepEqual(evidenceGroups({ id: "finding_2", createdAt: screenshot.createdAt, artifacts: [screenshot], reproRuns: [] } as unknown as FindingDetail), []);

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
  createdAt: failedValidation.startedAt!,
  artifacts: [],
  reproRuns: [manualInconclusive, failedValidation]
} as unknown as FindingDetail).map((group) => group.id), ["run:manual-inconclusive"]);

const originalScript = { ...screenshot, id: "script-original", kind: "repro_script" as const };
const candidateScript = { ...screenshot, id: "script-candidate", kind: "repro_script" as const };
assert.equal(activeReproScript({
  activeReproScriptArtifactId: originalScript.id,
  artifacts: [candidateScript, originalScript]
} as unknown as FindingDetail)?.id, originalScript.id);
console.log("evidence self-check passed");

const referencePlayer = renderToStaticMarkup(createElement(VideoPlayer, { artifact: { id: "reference", url: "/api/artifacts/reference" } }));
assert.match(referencePlayer, /aria-label="Video progress"/);
assert.match(referencePlayer, /aria-label="Playback speed slider"/);
assert.doesNotMatch(referencePlayer, /data-repro-step-marker|Jump to repro step|Enter theater mode/);
