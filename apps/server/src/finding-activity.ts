import type {
  FindingActivity,
  FindingActivityActor,
  FindingActivityKind,
  FindingStatus,
  ReproOutcome
} from "../../shared/types.js";
import { badRequest, HttpError } from "./validation.js";
import { makeId, nowIso } from "./utils.js";

const COMMENT_LIMIT = 10_000;
const FORBIDDEN_CONTROL_CHARACTERS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u;

export type FindingActivityInput = {
  findingId: string;
  kind: FindingActivityKind;
  actor: FindingActivityActor;
  fromValue?: string | null;
  toValue?: string | null;
  body?: string | null;
  dedupeKey?: string | null;
  createdAt?: string;
};

export function findingActivityValues(input: FindingActivityInput, id = makeId("activity")): Array<string | null> {
  return [
    id,
    input.findingId,
    input.kind,
    ...findingActivityActorValues(input.actor),
    input.fromValue ?? null,
    input.toValue ?? null,
    input.body ?? null,
    input.dedupeKey ?? null,
    input.createdAt || nowIso()
  ];
}

export function findingActivityActorValues(actor: FindingActivityActor) {
  return [actor.type, actor.id, actor.name] as const;
}

export function asFindingActivity(row: Record<string, unknown>): FindingActivity {
  return {
    id: String(row.id),
    findingId: String(row.finding_id),
    kind: String(row.kind) as FindingActivityKind,
    actorType: String(row.actor_type) as FindingActivity["actorType"],
    actorId: String(row.actor_id),
    actorName: String(row.actor_name),
    fromValue: row.from_value === null || row.from_value === undefined ? null : String(row.from_value),
    toValue: row.to_value === null || row.to_value === undefined ? null : String(row.to_value),
    body: row.body === null || row.body === undefined ? null : String(row.body),
    createdAt: String(row.created_at)
  };
}

export function parseFindingComment(value: unknown) {
  if (typeof value !== "string") throw badRequest("body must be a string.");
  const body = value.trim();
  if (!body) throw badRequest("Comment body must not be empty.");
  if (body.length > COMMENT_LIMIT) throw badRequest(`Comment body must be at most ${COMMENT_LIMIT.toLocaleString()} characters.`);
  if (FORBIDDEN_CONTROL_CHARACTERS.test(body)) throw badRequest("Comment body contains unsupported control characters.");
  return body;
}

export function parseFindingAssigneeEmail(value: unknown) {
  if (value === null) return null;
  if (typeof value !== "string" || !value.trim()) {
    throw badRequest("assigneeEmail must be an active member email or null.");
  }
  return value.trim().toLowerCase();
}

export function requireAssignableMember(email: string | null, role: unknown) {
  if (email && (!role || role === "read_only")) {
    throw badRequest("Assignee must be an active owner, admin, or reviewer.");
  }
  return email;
}

/** Ensures an assignment request still owns the finding after concurrent work. */
export function requireExpectedFindingAssignee(actual: string | null | undefined, expected: string | null | undefined) {
  if (actual !== expected) {
    throw new HttpError(409, "Finding assignment changed concurrently. Retry the assignment.");
  }
}

/** Ensures a status request still owns the finding after concurrent work. */
export function requireExpectedFindingStatus(actual: FindingStatus | undefined, expected: FindingStatus | undefined) {
  if (actual !== expected) {
    throw new HttpError(409, "Finding status changed concurrently. Retry the status update.");
  }
}

export function findingStatusAfterCanonicalRepro(
  status: FindingStatus,
  outcome: Extract<ReproOutcome, "reproduced" | "not_reproduced">,
  remediationMergeState: "none" | "unconfirmed" | "merged"
): FindingStatus {
  if (outcome === "not_reproduced") return "fixed";
  if (status === "fixed" && remediationMergeState !== "none") {
    return remediationMergeState === "merged" ? "in_progress" : "fixed";
  }
  return status === "in_progress" ? "in_progress" : "open";
}

export function findingActivityActor(locals: Record<string, unknown>): FindingActivityActor {
  const identity = locals.bugsprayIdentity as { id?: string; email?: string; name?: string | null } | undefined;
  if (identity) {
    const actorId = safeActorValue(identity.email || identity.id, "unknown-user");
    if (actorId === "password-admin") return { type: "user", id: actorId, name: "Local administrator" };
    return { type: "user", id: actorId, name: safeActorValue(identity.name || identity.email, actorId) };
  }
  const serviceToken = locals.bugsprayServiceToken as { id?: string; name?: string } | undefined;
  if (serviceToken) {
    const id = safeActorValue(serviceToken.id, "default-service-token");
    return { type: "service", id, name: safeActorValue(serviceToken.name, "Service token") };
  }
  const rawActor = safeActorValue(
    typeof locals.bugsprayActor === "string" ? locals.bugsprayActor : "",
    "local-user"
  );
  if (rawActor.startsWith("service-token:") || rawActor === "bootstrap-service-token") {
    return { type: "service", id: rawActor, name: "Service token" };
  }
  if (rawActor === "password-admin") {
    return { type: "user", id: rawActor, name: "Local administrator" };
  }
  return { type: "user", id: rawActor, name: rawActor === "local-user" ? "Local user" : rawActor };
}

export function identityDisplayName(
  identity: { email?: string; name?: string | null } | undefined,
  fallback = ""
) {
  const value = safeActorValue(identity?.name || identity?.email, fallback);
  return value === fallback && !identity?.name && !identity?.email ? undefined : value;
}

function safeActorValue(value: string | null | undefined, fallback: string) {
  const clean = (value || "").replace(/[\u0000-\u001f\u007f]/gu, " ").trim();
  return (clean || fallback).slice(0, 320);
}

export const reproActivityActor: FindingActivityActor = {
  type: "system",
  id: "bugspray-repro",
  name: "Bugspray repro"
};
