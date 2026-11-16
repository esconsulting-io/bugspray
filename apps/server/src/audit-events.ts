import { statement, type BugsprayBindings, type SqlValue } from "./cloudflare-storage.js";
import { makeId, nowIso } from "./utils.js";

export type AuditCommand = { sql: string; values: SqlValue[] };

export function auditStatement(
  env: BugsprayBindings,
  actor: string,
  action: string,
  target: string,
  status: number,
  createdAt = nowIso()
) {
  return toStatement(env, auditCommand(actor, action, target, status, createdAt));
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
  return toStatement(env, conditionalAuditCommand(actor, action, target, status, conditionSql, conditionValues, createdAt));
}

/** Store-agnostic form, for writers that batch through a SQLite or D1 store rather than `env.DB`. */
export function auditCommand(actor: string, action: string, target: string, status: number, createdAt = nowIso()): AuditCommand {
  return buildAuditCommand(actor, action, target, status, "", [], createdAt);
}

/** Inserts the audit row only when `conditionSql` holds, so it can share a batch with the change it records. */
export function conditionalAuditCommand(
  actor: string,
  action: string,
  target: string,
  status: number,
  conditionSql: string,
  conditionValues: Array<string | number | null>,
  createdAt = nowIso()
): AuditCommand {
  return buildAuditCommand(actor, action, target, status, ` WHERE ${conditionSql}`, conditionValues, createdAt);
}

function buildAuditCommand(
  actor: string,
  action: string,
  target: string,
  status: number,
  conditionClause: string,
  conditionValues: Array<string | number | null>,
  createdAt: string
): AuditCommand {
  return {
    sql: `INSERT INTO audit_events (id, actor, action, target, status, created_at)
     SELECT ?, ?, ?, ?, ?, ?${conditionClause}`,
    values: [makeId("audit"), actor.slice(0, 320), action, target.slice(0, 1000), status, createdAt, ...conditionValues]
  };
}

function toStatement(env: BugsprayBindings, command: AuditCommand) {
  return statement(env.DB, command.sql, command.values);
}
