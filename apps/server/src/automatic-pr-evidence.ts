export type AutomaticPrFailure = "candidate_inventory_missing_or_invalid" | "baseline_missing_or_failed" | "current_evidence_unavailable_or_invalid" | "ci_failed_or_missing_evidence";
export class AutomaticPrEvidenceError extends Error {
  constructor(public readonly code: AutomaticPrFailure | "selection_pending") { super(code); }
}

/** What the published check shows a PR author. Codes only: never messages, URLs or tokens. */
export type AutomaticPrCheckDetail = { cause?: string; blockers?: string[]; suites?: { suiteId: string; status: string }[]; runUrl?: string; reportUrl?: string };

const CODE = /^[a-z0-9_:.-]{1,120}$/;
export const isFailureCode = (value: string) => CODE.test(value);
// Internal errors are thrown as stable snake_case codes; anything else is collapsed so
// provider messages (which can echo URLs or bodies) never reach a public check run.
export function failureCode(error: unknown) {
  if (error instanceof Error && CODE.test(error.message)) return error.message;
  if (error instanceof Error && error.name === "ZodError") return "invalid_provider_response";
  if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) return "provider_timeout";
  return "unexpected_error";
}
