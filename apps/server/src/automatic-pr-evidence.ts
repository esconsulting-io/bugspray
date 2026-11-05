export type AutomaticPrFailure = "candidate_inventory_missing_or_invalid" | "baseline_missing_or_failed" | "current_evidence_unavailable_or_invalid" | "ci_failed_or_missing_evidence";
export class AutomaticPrEvidenceError extends Error {
  constructor(public readonly code: AutomaticPrFailure | "selection_pending") { super(code); }
}
