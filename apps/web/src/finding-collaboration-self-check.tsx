import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import type { FindingActivity, TenantMember } from "@shared/types";
import { FindingCollaborationCard, findingActivityDescription } from "./components/finding-collaboration-card";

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
    body: "I am investigating this now.",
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
assert.match(interactive, /Tenant Owner/);
assert.match(interactive, /I am investigating this now/);
assert.doesNotMatch(interactive, /reader@example.com/);
assert.equal(findingActivityDescription(activity[1]), "changed status from In progress to Fixed");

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
