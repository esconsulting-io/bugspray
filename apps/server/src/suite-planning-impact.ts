import { HUB_MEDIATED_CLASSIFICATION } from "./changed-file-taxonomy.js";
import type { SuiteRegistryStore } from "./suite-registry-store.js";
import type { SuitePlanningInput } from "../../shared/suite-planning.js";

/** The planning summary embeds the stored payload verbatim, so it keeps a small budget. */
export const PLANNING_ROUTE_IMPACT_BYTES = 3500;

export type StoredRouteImpact =
  | { status: "missing" }
  | { status: "over_budget"; id: string; updatedAt: string; bytes: number }
  | { status: "stored"; id: string; updatedAt: string; payload: string };

/**
 * The newest route impact the PR gate stored for exactly this repository, pull request and head.
 * SQL bounds the returned payload before materializing it: a row over `maxBytes` comes back
 * without its payload. The payload is the gate's JSON, not yet parsed or trusted.
 */
export async function readStoredRouteImpact(store: SuiteRegistryStore, target: { repositoryId: number; repository: string; pr: number; head: string }, maxBytes: number): Promise<StoredRouteImpact> {
  const row = (await store.all(`SELECT id,updated_at,length(CAST(impacted_routes AS BLOB)) AS bytes,
    CASE WHEN length(CAST(impacted_routes AS BLOB)) <= ? THEN impacted_routes ELSE NULL END AS payload
    FROM pr_runs WHERE repository_id=? AND lower(repository)=? AND pull_request_number=? AND head_sha=? AND impacted_routes IS NOT NULL
    ORDER BY created_at DESC,id DESC LIMIT 1`, [maxBytes, target.repositoryId, target.repository.toLowerCase(), target.pr, target.head]))[0];
  if (!row) return { status: "missing" };
  const id = String(row.id), updatedAt = String(row.updated_at);
  return typeof row.payload === "string" ? { status: "stored", id, updatedAt, payload: row.payload } : { status: "over_budget", id, updatedAt, bytes: Number(row.bytes) };
}

// Read existing gate evidence only; never recompute routes or treat head-only route coverage
// as complete suite/cross-service impact.
export async function readStoredSuiteImpact(store: SuiteRegistryStore, repositoryId: number, repository: string, pr: number, head: string) {
  const evidence: SuitePlanningInput["evidence"] = [];
  const uncertainties: SuitePlanningInput["uncertainties"] = [];
  const gaps: string[] = [];
  const stored = await readStoredRouteImpact(store, { repositoryId, repository, pr, head }, PLANNING_ROUTE_IMPACT_BYTES);
  if (stored.status === "missing") { gaps.push("existing_route_impact_unavailable"); return { evidence, uncertainties, gaps }; }
  const provenance = `Existing head-bound route impact ${stored.id}, updated ${stored.updatedAt}; base commit unverified.`;
  gaps.push("existing_route_impact_base_unverified");
  if (stored.status === "over_budget") {
    gaps.push("existing_route_impact_budget_exhausted");
    evidence.push({ id: "stored-route-impact", summary: `${provenance} Payload exceeds ${PLANNING_ROUTE_IMPACT_BYTES} bytes (${stored.bytes}).` });
  } else {
    try {
      const payload = JSON.parse(stored.payload) as { uncoveredChanges?: { classification?: string }[] };
      if (!payload || typeof payload !== "object" || Array.isArray(payload) || !Array.isArray(payload.uncoveredChanges)) throw new Error("invalid_stored_impact");
      if (payload.uncoveredChanges.some(c => c?.classification === HUB_MEDIATED_CLASSIFICATION)) uncertainties.push("hub_barrier");
      evidence.push({ id: "stored-route-impact", summary: `${provenance}\n${stored.payload}` });
    } catch { gaps.push("existing_route_impact_invalid"); }
  }
  return { evidence, uncertainties, gaps };
}
