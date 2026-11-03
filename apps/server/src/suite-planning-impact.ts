import { HUB_MEDIATED_CLASSIFICATION } from "./changed-file-taxonomy.js";
import type { SuiteRegistryStore } from "./suite-registry-store.js";
import type { SuitePlanningInput } from "../../shared/suite-planning.js";

// Read existing gate evidence only; never recompute routes or treat head-only route coverage
// as complete suite/cross-service impact. SQL bounds the returned payload before materializing it.
export async function readStoredSuiteImpact(store: SuiteRegistryStore, repositoryId: number, repository: string, pr: number, head: string) {
  const evidence: SuitePlanningInput["evidence"] = [];
  const uncertainties: SuitePlanningInput["uncertainties"] = [];
  const gaps: string[] = [];
  const row = (await store.all(`SELECT id,updated_at,length(CAST(impacted_routes AS BLOB)) AS bytes,
    CASE WHEN length(CAST(impacted_routes AS BLOB)) <= 3500 THEN impacted_routes ELSE NULL END AS payload
    FROM pr_runs WHERE repository_id=? AND lower(repository)=? AND pull_request_number=? AND head_sha=? AND impacted_routes IS NOT NULL
    ORDER BY created_at DESC,id DESC LIMIT 1`, [repositoryId, repository, pr, head]))[0];
  if (!row) { gaps.push("existing_route_impact_unavailable"); return { evidence, uncertainties, gaps }; }
  const provenance = `Existing head-bound route impact ${row.id}, updated ${row.updated_at}; base commit unverified.`;
  gaps.push("existing_route_impact_base_unverified");
  if (typeof row.payload !== "string") {
    gaps.push("existing_route_impact_budget_exhausted");
    evidence.push({ id: "stored-route-impact", summary: `${provenance} Payload exceeds 3500 bytes (${row.bytes}).` });
  } else {
    try {
      const payload = JSON.parse(row.payload) as { uncoveredChanges?: { classification?: string }[] };
      if (!payload || typeof payload !== "object" || Array.isArray(payload) || !Array.isArray(payload.uncoveredChanges)) throw new Error("invalid_stored_impact");
      if (payload.uncoveredChanges.some(c => c?.classification === HUB_MEDIATED_CLASSIFICATION)) uncertainties.push("hub_barrier");
      evidence.push({ id: "stored-route-impact", summary: `${provenance}\n${row.payload}` });
    } catch { gaps.push("existing_route_impact_invalid"); }
  }
  return { evidence, uncertainties, gaps };
}
