import type { AuthProfile, Finding, ReproRun, ReproRunStatus, Settings, TenantMember } from "@shared/types";
import { api } from "./api";
import { authStatusLabel } from "./auth-profile-status";

export function isVisibleReproRun(run: ReproRun) {
  return !(run.verificationPullRequestUrl && run.outcome === "not_run") &&
    (run.validationPurpose !== "submission" || !run.finishedAt || run.outcome === run.validationExpectedOutcome);
}

export function pendingReproLabel(status?: ReproRunStatus) {
  if (status === "queued") return "Queued";
  if (status === "starting") return "Starting";
  return "Running";
}

export function formatRunDuration(start: string, finished: string | null, now: number) {
  const end = finished ? new Date(finished).getTime() : now;
  const seconds = Math.max(0, Math.round((end - new Date(start).getTime()) / 1000));
  return `${seconds}s`;
}

export function reproExecutionUnavailableReason(settings: Settings | null) {
  if (!settings) return "Checking repro availability";
  if (!settings.reproExecutionAvailable) return "Repro execution is disabled for this deployment";
  return null;
}

/** Why the finding's authentication profile blocks a repro, or null when it does not. */
export function authProfileUnavailableReason(
  finding: Finding,
  profiles: AuthProfile[],
  notReady = (profile: AuthProfile) => `${profile.name} is ${authStatusLabel(profile.status).toLowerCase()}`
) {
  if (!finding.requiresAuth) return null;
  if (!finding.authProfileId) return "Assign an authentication profile";
  const profile = profiles.find((candidate) => candidate.id === finding.authProfileId);
  if (!profile) return "Assigned authentication profile is missing";
  if (profile.status !== "ready") return notReady(profile);
  return null;
}

export function reproUnavailableReason(finding: Finding, profiles: AuthProfile[], settings: Settings | null) {
  return reproExecutionUnavailableReason(settings) || authProfileUnavailableReason(finding, profiles);
}

/** Members who can be assigned, plus a current assignee who no longer can, after an "Unassigned" choice. */
export function assigneeOptions(members: TenantMember[], assigneeEmail: string | null, unassignedValue: string) {
  const assignable = members.filter(({ role }) => role !== "read_only");
  const unavailable = assigneeEmail && !assignable.some(({ email }) => email.toLowerCase() === assigneeEmail.toLowerCase())
    ? assigneeEmail
    : null;
  return [
    { value: unassignedValue, label: "Unassigned" },
    ...(unavailable ? [{ value: unavailable, label: `${unavailable} (not assignable)` }] : []),
    ...assignable.map(({ email }) => ({ value: email, label: email }))
  ];
}

export function patchFinding(findingId: string, update: Partial<Finding>) {
  return api<Finding>(`/api/findings/${findingId}`, { method: "PATCH", body: JSON.stringify(update) });
}

export function addFindingComment(findingId: string, body: string) {
  return api(`/api/findings/${findingId}/comments`, { method: "POST", body: JSON.stringify({ body }) });
}

export function startReproRun(findingId: string) {
  return api<{ reproRunId: string }>(`/api/findings/${findingId}/repro`, { method: "POST" });
}

export function cancelReproRun(runId: string) {
  return api<{ cancelled: boolean }>(`/api/repro-runs/${runId}`, { method: "DELETE" });
}
