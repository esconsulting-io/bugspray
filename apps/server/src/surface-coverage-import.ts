import { createHash } from "node:crypto";
import {
  canonicalSurfaceRoute, parseSurfaceInput, saveSurfaceEvidence, surfaceEntrySchema,
  SURFACE_SCOPE_CAPACITY, type SurfaceEvidence
} from "./surface-coverage.js";
import { all, first } from "./cloudflare-storage.js";

function normalizedWorkflow(value: string) {
  return value.normalize("NFKC").trim().toLowerCase().replace(/\s+/g, " ");
}

function importedWorkflowKey(label: string) {
  const normalized = normalizedWorkflow(label);
  let slug = normalized.replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "workflow";
  if (!/^[a-z]/.test(slug)) slug = `workflow-${slug}`;
  return `${slug.slice(0, 50)}-${createHash("sha256").update(normalized).digest("hex").slice(0, 12)}`;
}

/**
 * Convert the earlier append-only ledger once, without making it a runtime read dependency.
 * Preflight every scope before writing; preserve the source ledger and refuse ambiguous or
 * over-capacity imports. Stop old coverage writers before applying to hold the source stable.
 */
export async function importLegacySurfaceCoverage(db: D1Database, options: { apply: boolean }) {
  const source = await first(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'surface_coverage'");
  if (!source) return { sourceRows: 0, surfaces: 0, applied: false };
  const scopes = await all(db, "SELECT DISTINCT auth_profile_id, application_origin FROM surface_coverage");
  const evidence: SurfaceEvidence[] = [];
  let sourceRows = 0;
  for (const scope of scopes) {
    const profileId = String(scope.auth_profile_id);
    const applicationOrigin = String(scope.application_origin);
    if (!URL.canParse(applicationOrigin) || new URL(applicationOrigin).origin !== applicationOrigin) {
      throw new Error("Legacy coverage contains a noncanonical application origin; review before import.");
    }
    const existing = await all(db, `SELECT route, workflow_key, workflow_label FROM surface_coverage_state
      WHERE auth_profile_id = ? AND application_origin = ?`, [profileId, applicationOrigin]);
    const labels = new Map<string, string>();
    for (const row of existing) {
      const labelKey = JSON.stringify([row.route, normalizedWorkflow(String(row.workflow_label))]);
      if (labels.has(labelKey) && labels.get(labelKey) !== row.workflow_key) {
        throw new Error("Current coverage has ambiguous workflow labels; resolve duplicates before import.");
      }
      labels.set(labelKey, String(row.workflow_key));
    }
    const surfaces = new Map<string, SurfaceEvidence>();
    for (let offset = 0; ; offset += 200) {
      const rows = await all(db, `SELECT * FROM surface_coverage WHERE auth_profile_id = ?
        AND application_origin = ? ORDER BY id LIMIT 200 OFFSET ?`, [profileId, applicationOrigin, offset]);
      for (const row of rows) {
        sourceRows++;
        const route = canonicalSurfaceRoute(String(row.route));
        const label = String(row.workflow);
        const workflowKey = labels.get(JSON.stringify([route, normalizedWorkflow(label)])) || importedWorkflowKey(label);
        let findingIds: unknown;
        try { findingIds = JSON.parse(String(row.finding_ids)); }
        catch { throw new Error("Legacy coverage has malformed finding references; review before import."); }
        const entry = parseSurfaceInput(surfaceEntrySchema, { route, workflowKey, workflowLabel: label,
          depth: row.depth, outcome: row.outcome, findingIds,
          ...(row.notes ? { notes: String(row.notes) } : {}) });
        const time = Date.parse(String(row.covered_at));
        if (!Number.isFinite(time) || time > Date.now()) throw new Error("Legacy coverage has an invalid timestamp.");
        const coveredAt = new Date(time).toISOString();
        const key = JSON.stringify([route, workflowKey]);
        const previous = surfaces.get(key);
        const verifiedAt = entry.depth === "verified" ? coveredAt : null;
        const current: SurfaceEvidence = { ...entry, profileId, applicationOrigin,
          firstSeenAt: coveredAt, lastAttemptAt: coveredAt, lastVerifiedAt: verifiedAt,
          sessionId: row.discovery_session_id ? String(row.discovery_session_id) : null };
        if (previous) {
          if (previous.lastAttemptAt > coveredAt) Object.assign(current, previous);
          current.firstSeenAt = [previous.firstSeenAt, coveredAt].sort()[0];
          current.lastVerifiedAt = [previous.lastVerifiedAt, verifiedAt].filter((value): value is string => Boolean(value)).sort().at(-1) || null;
        }
        surfaces.set(key, current);
      }
      if (surfaces.size > SURFACE_SCOPE_CAPACITY) throw new Error("Legacy scope exceeds coverage capacity; import refused without truncation.");
      if (rows.length < 200) break;
    }
    const identities = new Set(existing.map((row) => JSON.stringify([row.route, row.workflow_key])));
    for (const key of surfaces.keys()) identities.add(key);
    if (identities.size > SURFACE_SCOPE_CAPACITY) throw new Error("Combined scope exceeds coverage capacity; import refused without truncation.");
    evidence.push(...surfaces.values());
  }
  if (options.apply) {
    for (let offset = 0; offset < evidence.length; offset += 50) {
      const result = await saveSurfaceEvidence(db, evidence.slice(offset, offset + 50));
      if (result.rejected.length) throw new Error("Coverage capacity changed during import; stop and review. The source ledger is preserved.");
    }
  }
  return { sourceRows, surfaces: evidence.length, applied: options.apply };
}
