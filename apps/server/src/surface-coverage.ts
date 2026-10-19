import { z } from "zod";
import { all, first, statement, type SqlValue } from "./cloudflare-storage.js";
import { makeId, parseJson } from "./utils.js";
import { badRequest, HttpError } from "./validation.js";

export const SURFACE_SCOPE_CAPACITY = 5_000;
export const surfaceRouteSchema = z.string().trim().min(1).max(240).regex(/^\/(?!\/)[^?#\s]*$/);
export const surfaceScopeSchema = z.object({
  profileId: z.string().trim().min(1).max(200),
  applicationUrl: z.url().max(2048).optional()
}).strict();
export const surfaceReadSchema = surfaceScopeSchema.extend({
  routePrefix: surfaceRouteSchema.optional(), query: z.string().trim().min(1).max(120).optional(),
  limit: z.number().int().min(2).max(100).default(20)
});
export const surfaceEntrySchema = z.object({
  route: surfaceRouteSchema,
  workflowKey: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
  workflowLabel: z.string().trim().min(1).max(200),
  depth: z.enum(["observed", "exercised", "verified"]),
  outcome: z.enum(["healthy", "finding", "blocked", "inconclusive"]),
  findingIds: z.array(z.string().trim().min(1).max(200)).max(10).default([]),
  notes: z.string().trim().max(1000).optional()
}).strict().refine((entry) => entry.depth !== "verified" || ["healthy", "finding"].includes(entry.outcome), {
  message: "Verified coverage requires a healthy or finding outcome."
});
export const surfaceRecordSchema = z.object({
  sessionId: z.string().trim().min(1).max(200), entries: z.array(surfaceEntrySchema).min(1).max(50)
}).strict();
export const surfaceForgetSchema = surfaceScopeSchema.extend({
  ids: z.array(z.string().trim().min(1).max(200)).min(1).max(50)
});
export type SurfaceScope = { profileId: string; applicationOrigin: string };
export type SurfaceEntry = z.infer<typeof surfaceEntrySchema>;
export type SurfaceEvidence = SurfaceEntry & SurfaceScope & {
  firstSeenAt: string; lastAttemptAt: string; lastVerifiedAt: string | null; sessionId: string | null;
};

/** Validate the shared MCP/API contract and keep rejection details useful to agents. */
export function parseSurfaceInput<T>(schema: z.ZodType<T>, raw: unknown): T {
  const result = schema.safeParse(raw);
  if (!result.success) throw badRequest(result.error.issues.map((issue) =>
    `${issue.path.join(".") || "coverage"}: ${issue.message}`).join("; "));
  return result.data;
}

/** Collapse recognizable record identifiers; unknown dynamic slugs require explicit parameters. */
export function canonicalSurfaceRoute(route: string) {
  const identifier = /^(?:\d+|[0-9a-f]{24}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[0-9A-HJKMNP-TV-Z]{26}|[a-z][a-z0-9]*_[a-z0-9]{8,}|:[a-z][a-z0-9_]*)$/i;
  const segments = parseSurfaceInput(surfaceRouteSchema, route).split("/").filter(Boolean);
  return `/${segments.map((segment) => identifier.test(segment) ? ":id" : segment).join("/")}`;
}

function asSurface(row: Record<string, unknown>) {
  return {
    id: String(row.id), route: String(row.route), workflowKey: String(row.workflow_key),
    workflowLabel: String(row.workflow_label), depth: String(row.depth), outcome: String(row.outcome),
    firstSeenAt: String(row.first_seen_at), lastAttemptAt: String(row.last_attempt_at),
    lastVerifiedAt: row.last_verified_at ? String(row.last_verified_at) : null,
    findingIds: parseJson<string[]>(row.finding_ids, []), notes: row.notes ? String(row.notes) : null
  };
}

/** Read only the selected environment and give gaps and verified rechecks their own slots. */
export async function readSurfaceCoverage(db: D1Database, scope: SurfaceScope,
  options: { limit: number; routePrefix?: string; query?: string }) {
  const { limit } = options;
  const normalizedPrefix = options.routePrefix ? canonicalSurfaceRoute(options.routePrefix) : null;
  const prefix = normalizedPrefix === "/" ? null : normalizedPrefix;
  const where = "auth_profile_id = ? AND application_origin = ?" + (prefix
    ? " AND (route = ? OR substr(route, 1, length(?) + 1) = ? || '/')" : "") + (options.query
    ? " AND (instr(lower(workflow_label), lower(?)) > 0 OR instr(workflow_key, lower(?)) > 0)" : "");
  const values: SqlValue[] = [scope.profileId, scope.applicationOrigin, ...(prefix ? [prefix, prefix, prefix] : []),
    ...(options.query ? [options.query, options.query] : [])];
  const gap = "last_verified_at IS NULL";
  const query = (suffix: string) => all(db, `SELECT * FROM surface_coverage_state WHERE ${where} ${suffix} LIMIT ?`, [...values, limit]);
  const [gaps, rechecks, recent, count] = await Promise.all([
    query(`AND ${gap} ORDER BY last_attempt_at, id`),
    query(`AND NOT (${gap}) ORDER BY CASE WHEN outcome IN ('blocked', 'inconclusive')
      THEN last_attempt_at ELSE last_verified_at END, id`),
    query("ORDER BY last_attempt_at DESC, id"),
    first<{ count: number }>(db, `SELECT COUNT(*) AS count FROM surface_coverage_state WHERE ${where}`, values)
  ]);
  const nextTargets = [];
  for (let index = 0; nextTargets.length < limit && index < Math.max(gaps.length, rechecks.length); index++) {
    for (const [rows, reason] of [[gaps, "coverage_gap"], [rechecks, "recheck"]] as const) {
      if (rows[index] && nextTargets.length < limit) nextTargets.push({ ...asSurface(rows[index]), reason });
    }
  }
  return { scope, knownSurfaceCount: Number(count?.count || 0), capacity: SURFACE_SCOPE_CAPACITY,
    recent: recent.map(asSurface), nextTargets };
}

const latestColumns = ["workflow_label", "depth", "outcome", "finding_ids", "notes", "discovery_session_id"];

/**
 * Admit each new identity atomically inside its INSERT. A full scope returns zero changes,
 * allowing valid updates and other scopes in the batch to commit without silent eviction.
 * Older evidence may enrich verification history, but cannot replace newer attempt details.
 */
export async function saveSurfaceEvidence(db: D1Database, entries: SurfaceEvidence[]) {
  if (!entries.length) return { recorded: 0, rejected: [] };
  const results = await db.batch(entries.map((entry) => statement(db, `INSERT INTO surface_coverage_state
    (id, auth_profile_id, application_origin, route, workflow_key, workflow_label, first_seen_at,
     last_attempt_at, last_verified_at, depth, outcome, finding_ids, notes, discovery_session_id)
    SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
    WHERE (SELECT COUNT(*) FROM surface_coverage_state WHERE auth_profile_id = ? AND application_origin = ?) < ${SURFACE_SCOPE_CAPACITY}
       OR EXISTS (SELECT 1 FROM surface_coverage_state WHERE auth_profile_id = ? AND application_origin = ? AND route = ? AND workflow_key = ?)
    ON CONFLICT(auth_profile_id, application_origin, route, workflow_key) DO UPDATE SET
      ${latestColumns.map((column) => `${column} = CASE WHEN excluded.last_attempt_at >= surface_coverage_state.last_attempt_at
        THEN excluded.${column} ELSE surface_coverage_state.${column} END`).join(",\n      ")},
      first_seen_at = MIN(first_seen_at, excluded.first_seen_at),
      last_attempt_at = MAX(last_attempt_at, excluded.last_attempt_at),
      last_verified_at = NULLIF(MAX(COALESCE(last_verified_at, ''), COALESCE(excluded.last_verified_at, '')), '')`, [
    makeId("surface"), entry.profileId, entry.applicationOrigin, entry.route, entry.workflowKey,
    entry.workflowLabel, entry.firstSeenAt, entry.lastAttemptAt, entry.lastVerifiedAt,
    entry.depth, entry.outcome, JSON.stringify(entry.findingIds), entry.notes || null, entry.sessionId,
    entry.profileId, entry.applicationOrigin, entry.profileId, entry.applicationOrigin, entry.route, entry.workflowKey
  ])));
  const rejected = entries.filter((_entry, index) => !results[index].meta.changes).map((entry) => ({
    route: entry.route, workflowKey: entry.workflowKey, reason: "scope_capacity"
  }));
  return { recorded: entries.length - rejected.length, rejected };
}

/** Use browser-action time; retries from a completed session cannot refresh its old evidence. */
export async function recordSurfaceCoverage(db: D1Database, raw: unknown) {
  const input = parseSurfaceInput(surfaceRecordSchema, raw);
  const session = await first(db, "SELECT * FROM discovery_sessions WHERE id = ?", [input.sessionId]);
  if (!session) throw new HttpError(404, "Discovery session not found.");
  if (!["running", "finished"].includes(String(session.status)) || !session.started_at) {
    throw badRequest("Coverage requires a discovery session that actually started.");
  }
  if (!session.application_origin) throw badRequest("Restart discovery to pin its application origin before recording coverage.");
  const timestamp = Date.parse(String(session.last_active_at));
  const startedAt = Date.parse(String(session.started_at));
  if (!Number.isFinite(timestamp) || !Number.isFinite(startedAt) || timestamp < startedAt || timestamp > Date.now()) {
    throw badRequest("Discovery session has an invalid coverage timestamp.");
  }
  const coveredAt = new Date(timestamp).toISOString();
  const unique = new Map<string, SurfaceEvidence>();
  for (const entry of input.entries) {
    const route = canonicalSurfaceRoute(entry.route);
    const key = JSON.stringify([route, entry.workflowKey]);
    unique.set(key, { ...entry, route,
      profileId: String(session.auth_profile_id), applicationOrigin: String(session.application_origin),
      firstSeenAt: coveredAt, lastAttemptAt: coveredAt,
      lastVerifiedAt: entry.depth === "verified" ? coveredAt : unique.get(key)?.lastVerifiedAt || null,
      sessionId: input.sessionId
    });
  }
  return { ...await saveSurfaceEvidence(db, [...unique.values()]), sessionId: input.sessionId };
}

/** Forget only explicitly selected QA metadata inside the authorized profile/origin scope. */
export async function forgetSurfaceCoverage(db: D1Database, scope: SurfaceScope, ids: string[]) {
  const unique = [...new Set(ids)];
  const result = await db.prepare(`DELETE FROM surface_coverage_state WHERE auth_profile_id = ?
    AND application_origin = ? AND id IN (${unique.map(() => "?").join(",")})`)
    .bind(scope.profileId, scope.applicationOrigin, ...unique).run();
  return { forgotten: Number(result.meta.changes || 0), scope };
}
