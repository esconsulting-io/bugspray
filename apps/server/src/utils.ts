import type { DatabaseSync } from "node:sqlite";

/** The operation must be synchronous so it finishes before the transaction commits. */
export function inTransaction<T>(db: Pick<DatabaseSync, "exec">, operation: () => T, begin: "BEGIN" | "BEGIN IMMEDIATE" = "BEGIN"): T {
  db.exec(begin);
  try {
    const result = operation();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function nowIso() {
  return new Date().toISOString();
}

export function urlWithSearchParams(baseUrl: string, params: Record<string, string>) {
  const url = new URL(baseUrl);
  url.search = new URLSearchParams(params).toString();
  return url.toString();
}

export function makeId(prefix: string) {
  return `${prefix}_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
}

export function parseJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== "string" || value.length === 0) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (match) => `\\${match}`);
}

export function findingSearchPattern(value: string): string | null {
  const pattern = `%${escapeLikePattern(value)}%`;
  return new TextEncoder().encode(pattern).byteLength <= 50 ? pattern : null;
}

export function findingSearchPatterns(value: string): { exact: string; tokens: string[] } | null {
  const query = value.trim().replace(/\s+/gu, " ");
  const exact = findingSearchPattern(query);
  if (!exact) return null;
  const tokens = [...new Map(query.split(" ").map((token) => [
    /^[\x00-\x7f]+$/.test(token) ? token.toLowerCase() : token,
    token
  ])).values()];
  // Preserve the former exact-phrase search when token expansion would exceed its bounded ceiling.
  if (tokens.length > 8) return { exact, tokens: [] };
  return { exact, tokens: tokens.map((token) => `%${escapeLikePattern(token)}%`) };
}

export const FINDING_LIST_COLUMNS = `
  f.id,
  f.public_number,
  f.title,
  f.description,
  f.url,
  f.severity,
  f.status,
  f.assignee_email,
  f.repro_validation_status,
  f.active_repro_script_artifact_id,
  f.false_positive_feedback,
  f.false_positive_feedback_deleted_at,
  f.repro_steps,
  f.tags,
  f.agent_name,
  f.source_run_id,
  f.app_base_url,
  f.requires_auth,
  f.auth_profile_id,
  f.notify_slack,
  f.created_at,
  f.updated_at,
  f.archived_at,
  f.last_repro_run_id,
  f.linear_issue_id,
  f.linear_issue_identifier,
  f.linear_issue_url,
  f.cursor_agent_id,
  f.cursor_agent_url,
  f.cursor_agent_error,
  f.github_issue_number,
  f.github_issue_url`;

export const FINDING_SEARCH_MATCH_SQL = `NOT EXISTS (
  SELECT 1 FROM json_each(?) AS search
  WHERE NOT COALESCE(f.title LIKE search.value ESCAPE '\\'
    OR f.description LIKE search.value ESCAPE '\\'
    OR f.url LIKE search.value ESCAPE '\\'
    OR EXISTS (SELECT 1 FROM json_each(f.tags) AS tag WHERE tag.value LIKE search.value ESCAPE '\\'), 0)
)`;
export const FINDING_SEARCH_EXACT_MATCH_SQL = `(f.title LIKE ? ESCAPE '\\'
  OR f.description LIKE ? ESCAPE '\\'
  OR f.url LIKE ? ESCAPE '\\'
  OR EXISTS (SELECT 1 FROM json_each(f.tags) AS tag
    WHERE tag.value LIKE ? ESCAPE '\\'))`;
