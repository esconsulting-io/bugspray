import { statement, type BugsprayBindings } from "./cloudflare-storage.js";
import { makeId, nowIso } from "./utils.js";

export function auditStatement(
  env: BugsprayBindings,
  actor: string,
  action: string,
  target: string,
  status: number,
  createdAt = nowIso()
) {
  return buildAuditStatement(env, actor, action, target, status, "", [], createdAt);
}

export function conditionalAuditStatement(
  env: BugsprayBindings,
  actor: string,
  action: string,
  target: string,
  status: number,
  conditionSql: string,
  conditionValues: Array<string | number | null>,
  createdAt = nowIso()
) {
  return buildAuditStatement(env, actor, action, target, status, ` WHERE ${conditionSql}`, conditionValues, createdAt);
}

function buildAuditStatement(
  env: BugsprayBindings,
  actor: string,
  action: string,
  target: string,
  status: number,
  conditionClause: string,
  conditionValues: Array<string | number | null>,
  createdAt: string
) {
  return statement(
    env.DB,
    `INSERT INTO audit_events (id, actor, action, target, status, created_at)
     SELECT ?, ?, ?, ?, ?, ?${conditionClause}`,
    [makeId("audit"), actor.slice(0, 320), action, target.slice(0, 1000), status, createdAt, ...conditionValues]
  );
}
