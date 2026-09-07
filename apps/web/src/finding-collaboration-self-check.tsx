import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import type { FindingActivity, TenantMember } from "@shared/types";
import {
  FindingCollaborationCard,
  findingActivityDescription,
  formatActivityTime
} from "./components/finding-collaboration-card";
import { findingStatusPresentation } from "./finding-status";
import { runFormSubmissionOnce, submitFormOnCommandOrControlEnter } from "./form-shortcuts";

function shortcutEvent({
  key = "Enter",
  ctrlKey = false,
  metaKey = false,
  shiftKey = false,
  altKey = false,
  repeat = false
} = {}) {
  let prevented = false;
  let submitted = false;
  const event = {
    key,
    ctrlKey,
    metaKey,
    shiftKey,
    altKey,
    repeat,
    preventDefault: () => { prevented = true; },
    currentTarget: { form: { requestSubmit: () => { submitted = true; } } }
  };
  submitFormOnCommandOrControlEnter(event);
  return { prevented, submitted };
}

assert.deepEqual(shortcutEvent({ ctrlKey: true }), { prevented: true, submitted: true });
assert.deepEqual(shortcutEvent({ metaKey: true }), { prevented: true, submitted: true });
assert.deepEqual(shortcutEvent(), { prevented: false, submitted: false });
assert.deepEqual(shortcutEvent({ ctrlKey: true, shiftKey: true }), { prevented: false, submitted: false });
assert.deepEqual(shortcutEvent({ ctrlKey: true, repeat: true }), { prevented: true, submitted: false });

const submissionLock = { current: false };
let releaseSubmission = () => {};
const pendingSubmission = new Promise<void>((resolve) => { releaseSubmission = resolve; });
let submissionCount = 0;
const firstSubmission = runFormSubmissionOnce(submissionLock, async () => {
  submissionCount += 1;
  await pendingSubmission;
});
await runFormSubmissionOnce(submissionLock, async () => { submissionCount += 1; });
assert.equal(submissionCount, 1);
releaseSubmission();
await firstSubmission;
await runFormSubmissionOnce(submissionLock, async () => { submissionCount += 1; });
assert.equal(submissionCount, 2);
await assert.rejects(runFormSubmissionOnce(submissionLock, async () => { throw new Error("expected"); }));
assert.equal(submissionLock.current, false);

const members: TenantMember[] = [
  { email: "owner@example.com", role: "owner", createdAt: "2026-01-01", updatedAt: "2026-01-01" },
  { email: "reader@example.com", role: "read_only", createdAt: "2026-01-01", updatedAt: "2026-01-01" }
];
const activity: FindingActivity[] = [
  {
    id: "activity_comment",
    findingId: "finding_1",
    kind: "comment",
    actorType: "user",
    actorId: "owner@example.com",
    actorName: "Tenant Owner",
    fromValue: null,
    toValue: null,
    body: "Review (https://example.com/checkout-total), https://en.wikipedia.org/wiki/Function_(mathematics), and http://[::1]. javascript:alert(1) https:// <script>alert(1)</script>.",
    createdAt: "2026-01-01T12:00:00.000Z"
  },
  {
    id: "activity_status",
    findingId: "finding_1",
    kind: "status_changed",
    actorType: "system",
    actorId: "bugspray-repro",
    actorName: "Bugspray repro",
    fromValue: "in_progress",
    toValue: "fixed",
    body: null,
    createdAt: "2026-01-01T11:00:00.000Z"
  },
  {
    id: "activity_status_triage",
    findingId: "finding_1",
    kind: "status_changed",
    actorType: "user",
    actorId: "owner@example.com",
    actorName: "Tenant Owner",
    fromValue: "needs_review",
    toValue: "open",
    body: null,
    createdAt: "2026-01-01T10:50:00.000Z"
  },
  {
    id: "activity_status_resolution",
    findingId: "finding_1",
    kind: "status_changed",
    actorType: "user",
    actorId: "owner@example.com",
    actorName: "Tenant Owner",
    fromValue: "dismissed",
    toValue: "duplicate",
    body: null,
    createdAt: "2026-01-01T10:40:00.000Z"
  },
  {
    id: "activity_severity",
    findingId: "finding_1",
    kind: "severity_changed",
    actorType: "user",
    actorId: "owner@example.com",
    actorName: "Tenant Owner",
    fromValue: "6",
    toValue: "8",
    body: null,
    createdAt: "2026-01-01T10:30:00.000Z"
  },
  {
    id: "activity_assignee",
    findingId: "finding_1",
    kind: "assignee_changed",
    actorType: "user",
    actorId: "owner@example.com",
    actorName: "Tenant Owner",
    fromValue: null,
    toValue: "owner@example.com",
    body: null,
    createdAt: "2026-01-01T10:00:00.000Z"
  },
  {
    id: "activity_unassigned",
    findingId: "finding_1",
    kind: "assignee_changed",
    actorType: "user",
    actorId: "owner@example.com",
    actorName: "Tenant Owner",
    fromValue: "owner@example.com",
    toValue: null,
    body: null,
    createdAt: "2026-01-01T09:00:00.000Z"
  },
  {
    id: "activity_reassigned",
    findingId: "finding_1",
    kind: "assignee_changed",
    actorType: "user",
    actorId: "owner@example.com",
    actorName: "Tenant Owner",
    fromValue: "owner@example.com",
    toValue: "shane@example.com",
    body: null,
    createdAt: "2026-01-01T08:00:00.000Z"
  }
];

const interactive = renderToStaticMarkup(<FindingCollaborationCard
  activity={activity}
  members={members}
  assigneeEmail="owner@example.com"
  canContribute
  onAssign={async () => {}}
  onComment={async () => {}}
/>);
assert.match(interactive, /data-testid="finding-assignee-select"/);
assert.match(interactive, /data-testid="finding-comment-input"/);
assert.match(interactive, /aria-keyshortcuts="Control\+Enter Meta\+Enter"/);
assert.match(interactive, /Tenant Owner/);
assert.match(interactive, /href="https:\/\/example\.com\/checkout-total"/);
assert.match(interactive, /href="https:\/\/en\.wikipedia\.org\/wiki\/Function_\(mathematics\)"/);
assert.match(interactive, /href="http:\/\/\[::1\]"/);
assert.match(interactive, /target="_blank"/);
assert.match(interactive, /rel="noreferrer noopener"/);
assert.doesNotMatch(interactive, /href="javascript:/);
assert.doesNotMatch(interactive, /href="https:\/\/"/);
assert.match(interactive, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
assert.doesNotMatch(interactive, /<script>/);
assert.match(interactive, /data-testid="finding-activity-timeline"/);
assert.match(interactive, /data-activity-kind="comment"/);
assert.match(interactive, /data-activity-kind="status_changed"/);
assert.match(interactive, /data-activity-kind="severity_changed"/);
assert.match(interactive, /data-activity-kind="assignee_changed"/);
assert.match(interactive, /<article\b/);
assert.match(interactive, /commented/);
assert.match(interactive, /changed status/);
for (const [label, color] of [
  ["Untriaged", "amber"],
  ["Open", "red"],
  ["In progress", "blue"],
  ["Fixed", "emerald"],
  ["False positive", "violet"],
  ["Duplicate", "sky"]
] as const) {
  assert.match(interactive, new RegExp(`class="[^"]*!border-${color}-200[^"]*!bg-${color}-50[^"]*!text-${color}-800[^"]*"[^>]*>${label}`));
}
assert.match(interactive, /changed severity/);
assert.match(interactive, />Medium \(6\.0\)</);
assert.match(interactive, />High \(8\.0\)</);
assert.match(interactive, /class="[^"]*!border-amber-200[^"]*!bg-amber-50[^"]*!text-amber-800[^"]*"[^>]*>Medium \(6\.0\)</);
assert.match(interactive, /class="[^"]*!border-orange-200[^"]*!bg-orange-50[^"]*!text-orange-800[^"]*"[^>]*>High \(8\.0\)</);
assert.match(interactive, /aria-label="Tenant Owner changed severity from Medium \(6\.0\) to High \(8\.0\)"/);
assert.match(interactive, /aria-label="Tenant Owner assigned owner@example.com"/);
assert.match(interactive, /aria-label="Tenant Owner unassigned owner@example.com"/);
assert.match(interactive, /aria-label="Tenant Owner reassigned from owner@example.com to shane@example.com"/);
assert.doesNotMatch(interactive, /reader@example.com/);
assert.equal(findingActivityDescription(activity[1]), "changed status from In progress to Fixed");
assert.equal(findingActivityDescription(activity[4]), "changed severity from Medium (6.0) to High (8.0)");
assert.deepEqual(findingStatusPresentation("legacy_status"), {
  label: "legacy_status",
  classes: "border-slate-200 bg-slate-50 text-slate-700"
});
assert.deepEqual(findingStatusPresentation(null), {
  label: "Unassigned",
  classes: "border-slate-200 bg-slate-50 text-slate-700"
});
assert.equal(formatActivityTime("2026-01-01T12:00:00.000Z", Date.parse("2026-01-01T12:05:00.000Z")), "5 minutes ago");
assert.equal(formatActivityTime("2026-01-01T12:04:30.000Z", Date.parse("2026-01-01T12:05:00.000Z")), "just now");
assert.equal(formatActivityTime("2026-01-01T10:05:00.000Z", Date.parse("2026-01-01T12:05:00.000Z")), "2 hours ago");
assert.equal(formatActivityTime("2025-12-30T12:05:00.000Z", Date.parse("2026-01-01T12:05:00.000Z")), "2 days ago");
assert.equal(formatActivityTime("2026-01-01T12:10:00.000Z", Date.parse("2026-01-01T12:05:00.000Z")), "in 5 minutes");
assert.equal(formatActivityTime("not-a-date", Date.parse("2026-01-01T12:05:00.000Z")), "not-a-date");

const readOnly = renderToStaticMarkup(<FindingCollaborationCard
  activity={[]}
  members={members}
  assigneeEmail={null}
  canContribute={false}
  onAssign={async () => {}}
  onComment={async () => {}}
/>);
assert.match(readOnly, /No activity yet/);
assert.match(readOnly, /disabled=""/);
assert.doesNotMatch(readOnly, /finding-comment-input/);

console.log("finding collaboration self-check passed");
