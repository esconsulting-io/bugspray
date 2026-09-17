import type { Finding, FindingStatus } from "../../shared/types.js";
import { badRequest, validateTags } from "./validation.js";

const findingStatuses = new Set<FindingStatus>(["needs_review", "open", "in_progress", "fixed", "dismissed", "duplicate"]);

/** Parses and validates the severity accepted by finding update boundaries. */
export function parseFindingSeverity(value: unknown) {
  const severity = Number(value);
  if (!Number.isFinite(severity) || severity < 1 || severity > 10) {
    throw badRequest("severity must be between 1.0 and 10.0.");
  }
  return severity;
}

export function optimisticFindingUpdateGuard(
  finding: Pick<Finding, "assigneeEmail" | "status">,
  includeAssignee: boolean,
  includeStatus: boolean
) {
  return {
    clause: `${includeAssignee ? " AND assignee_email IS ?" : ""}${includeStatus ? " AND status = ?" : ""}`,
    values: [
      ...(includeAssignee ? [finding.assigneeEmail] : []),
      ...(includeStatus ? [finding.status] : [])
    ]
  };
}

export function parseFindingFieldUpdates(body: Record<string, unknown>, finding: Finding, timestamp: string) {
  if (body.bulkDismiss !== undefined && (body.bulkDismiss !== true || body.status !== "dismissed")) {
    throw badRequest("bulkDismiss is only supported when dismissing findings.");
  }
  const updates: string[] = [];
  const values: Array<string | number | null> = [];
  const authUpdate = parseFindingAuthUpdate(body, finding);
  if (authUpdate) {
    updates.push("requires_auth = ?", "auth_profile_id = ?");
    values.push(authUpdate.requiresAuth ? 1 : 0, authUpdate.authProfileId);
  }
  let statusChange: { from: FindingStatus; to: FindingStatus } | null = null;
  if (body.status !== undefined) {
    if (typeof body.status !== "string" || !findingStatuses.has(body.status as FindingStatus)) {
      throw badRequest("Unsupported status.");
    }
    updates.push("status = ?");
    values.push(body.status);
    if (body.status !== finding.status) statusChange = { from: finding.status, to: body.status as FindingStatus };
  }
  let falsePositiveFeedback = finding.falsePositiveFeedback;
  const feedbackUpdate = parseFalsePositiveFeedbackUpdate(body, finding, timestamp);
  if (feedbackUpdate) {
    falsePositiveFeedback = feedbackUpdate.value;
    if (feedbackUpdate.value === null) {
      updates.push("false_positive_feedback_deleted_at = ?");
      values.push(feedbackUpdate.deletedAt);
    } else {
      updates.push("false_positive_feedback = ?", "false_positive_feedback_deleted_at = NULL");
      values.push(feedbackUpdate.value);
    }
  }
  if (body.status === "dismissed" && !falsePositiveFeedback && body.bulkDismiss !== true) {
    throw badRequest("falsePositiveFeedback is required when marking a finding as a false positive.");
  }
  let severityUpdate: number | null = null;
  let severityChange: { from: number; to: number } | null = null;
  if (body.severity !== undefined) {
    const severity = parseFindingSeverity(body.severity);
    updates.push("severity = ?");
    values.push(severity);
    severityUpdate = severity;
    if (severity !== finding.severity) severityChange = { from: finding.severity, to: severity };
  }
  if (body.title !== undefined) {
    if (typeof body.title !== "string" || !body.title.trim()) throw badRequest("title is required.");
    updates.push("title = ?");
    values.push(body.title.trim());
  }
  if (body.description !== undefined) {
    if (typeof body.description !== "string" || !body.description.trim()) throw badRequest("description is required.");
    updates.push("description = ?");
    values.push(body.description.trim());
  }
  if (body.tags !== undefined) {
    const details: string[] = [];
    const tags = validateTags(body.tags, details, "tags");
    if (details.length) throw badRequest("tags do not match the finding schema.", details);
    updates.push("tags = ?");
    values.push(JSON.stringify(tags));
  }
  return { updates, values, authUpdate, statusChange, severityUpdate, severityChange };
}

export function parseFindingAuthUpdate(body: Record<string, unknown>, finding: Finding) {
  if (body.requiresAuth === undefined && body.authProfileId === undefined) return null;
  let requiresAuth = finding.requiresAuth;
  let authProfileId = finding.authProfileId;
  if (body.requiresAuth !== undefined) {
    if (typeof body.requiresAuth !== "boolean") throw badRequest("requiresAuth must be a boolean.");
    requiresAuth = body.requiresAuth;
    if (!requiresAuth) authProfileId = null;
  }
  if (body.authProfileId !== undefined) {
    if (body.authProfileId !== null &&
      (typeof body.authProfileId !== "string" || !body.authProfileId.trim())) {
      throw badRequest("authProfileId must be a non-empty string or null.");
    }
    authProfileId = typeof body.authProfileId === "string" ? body.authProfileId.trim() : null;
    if (authProfileId) requiresAuth = true;
  }
  return { requiresAuth, authProfileId };
}

export function parseFalsePositiveFeedbackUpdate(
  body: Record<string, unknown>,
  finding: Finding,
  timestamp: string
) {
  if (body.falsePositiveFeedback === undefined) return null;
  if (body.falsePositiveFeedback === null) {
    if ((body.status ?? finding.status) === "dismissed") {
      throw badRequest("Move the finding out of dismissed status before withdrawing falsePositiveFeedback.");
    }
    return { value: null, deletedAt: timestamp };
  }
  if (typeof body.falsePositiveFeedback !== "string" || !body.falsePositiveFeedback.trim()) {
    throw badRequest("falsePositiveFeedback is required when marking a finding as a false positive.");
  }
  return { value: body.falsePositiveFeedback.trim(), deletedAt: null };
}
