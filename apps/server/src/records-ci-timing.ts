// Trusted composition budgets only; never selected by workflow/request JSON.
export const RECORDS_CI_LEAF_MS = 15_000;
export const RECORDS_CI_READINESS_MS = 45_000;
export const RECORDS_CI_RESULT_MS = 60_000;
export const RECORDS_CI_DISPATCH_MS = 105_000;
export function recordsBrokerOperationMs(operation: { kind: string; state?: string }) {
  if (operation.kind === "registered-preflight-key" || operation.kind === "publish-registered-preflight") return 60_000;
  if (operation.kind === "dispatch-standing" || operation.kind === "dispatch-registered") return 60_000; // independent preview + dispatch
  if (operation.kind === "suite-check" && operation.state === "passed") return 120_000; // preview + result + check
  return RECORDS_CI_LEAF_MS;
}
