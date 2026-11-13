import { z } from "zod";
import { SUITE_CI_MAX_BYTES, suiteCiRequestSchema, suiteCiResultSchema, type SuiteCiRequest, type SuiteCiEnvironment } from "../../shared/suite-ci.js";
import { suitePlanSchema } from "../../shared/suite-planning.js";
import { registryDigest } from "./suite-registry.js";

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).sort().join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value).sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}
// All arrays in this contract represent sets; canonical ordering keeps CI retries stable.
export async function suiteCiRequestId(request: Omit<SuiteCiRequest, "requestId">) {
  return registryDigest(canonical(request));
}
export function parseSuiteCiArtifact<T>(schema: z.ZodType<T>, json: string): T {
  if (new TextEncoder().encode(json).byteLength > SUITE_CI_MAX_BYTES) throw new Error("CI artifact exceeds 256 KiB.");
  return schema.parse(JSON.parse(json));
}

// Deliberately consumes the merged planner contract, whose plans are ALL blocked.
// A future integration must verify catalog, current PR authorization and environment before dispatch.
export function prepareSuiteCiHandoff(rawPlan: unknown) {
  const plan = suitePlanSchema.parse(rawPlan);
  return { status: "blocked" as const, planId: plan.id, blockers: [...new Set([...plan.blockers,
    "trusted_ci_adapter_not_configured", "real_pilot_suites_and_fixtures_unverified"])], request: null };
}

// This is an offline CI artifact verifier, with no HTTP endpoint, provider launch or persistence.
// The caller supplies a previously authorized request plus CURRENT trusted CI/repository state.
// Never accept either of these arguments as authority from a candidate or callback.
export type SuiteCiCurrent = {
    identity: SuiteCiRequest["identity"]; pullRequestNumber: number; planId: string; requestId: string;
    environment: SuiteCiEnvironment; trustedAdapterRevision: string;
    observationSuiteIds: string[]; requiredSuiteIds: string[];
};
export async function suiteCiValueDigest(value: unknown) { return registryDigest(canonical(value)); }

export async function checkSuiteCiRequest(request: SuiteCiRequest, current: SuiteCiCurrent) {
  const { requestId, ...body } = request;
  const reject = (reason: string) => ({ status: "rejected" as const, reason });
  if (requestId !== await suiteCiRequestId(body)) return reject("request_binding_mismatch");
  if (canonical(request.identity.scope) !== canonical(current.identity.scope) || request.pullRequestNumber !== current.pullRequestNumber) return reject("unauthorized_scope_or_pr");
  if (requestId !== current.requestId || canonical(request.identity) !== canonical(current.identity) || request.identity.inventory.candidateCommit !== current.identity.candidate.headCommit || request.planId !== current.planId) return { status: "superseded" as const, reason: "candidate_plan_or_inventory_changed" };
  if (request.trustedAdapterRevision !== current.trustedAdapterRevision) return reject("unapproved_adapter");
  if (!current.requiredSuiteIds.length || canonical(request.suiteIds) !== canonical(current.observationSuiteIds) || current.requiredSuiteIds.some(id => !request.selectedSuiteIds.includes(id))) return reject("incomplete_observation_or_mandatory_selection");
  if (canonical(request.environment) !== canonical(current.environment)) return { status: "invalidated" as const, reason: "approved_environment_changed" };
  const candidateServices = request.environment.services.filter(s => s.source === "candidate");
  if (!candidateServices.length || candidateServices.some(s => s.repository !== request.identity.scope.repository || s.servedCommit !== request.identity.candidate.headCommit)) return reject("candidate_service_unverified");
  return { status: "current" as const };
}

export async function correlateSuiteCiResult(args: {
  request: string; result: string; current: SuiteCiCurrent; previousResult?: string;
}) {
  const request = parseSuiteCiArtifact(suiteCiRequestSchema, args.request);
  const result = parseSuiteCiArtifact(suiteCiResultSchema, args.result);
  const requestId = request.requestId;
  const reject = (reason: string) => ({ status: "rejected" as const, reason });
  if (result.requestId !== requestId) return reject("request_binding_mismatch");
  if (result.attempt !== request.attempt) return reject("attempt_mismatch");
  const artifact = new URL(result.artifactUrl);
  const prefix = `/${request.identity.scope.repository}/actions/runs/`;
  if (artifact.origin !== "https://github.com" || artifact.username || artifact.password || artifact.search || artifact.hash || !artifact.pathname.toLowerCase().startsWith(prefix) || !new RegExp(`^${result.runId}(?:/attempts/${result.runAttempt})?$`).test(artifact.pathname.slice(prefix.length))) return reject("unapproved_ci_artifact_link");
  if (result.outcomes.some(o => !request.suiteIds.includes(o.suiteId)) || request.selectedSuiteIds.some(id => !request.suiteIds.includes(id))) return reject("unknown_suite");
  const binding = await checkSuiteCiRequest(request, args.current);
  if (binding.status !== "current") return binding;
  if (canonical(request.environment) !== canonical(result.before)) return { status: "blocked" as const, reason: "preview_service_or_fixture_not_ready" };
  if (canonical(request.environment) !== canonical(result.after)) return { status: "invalidated" as const, reason: "deployment_service_or_fixture_changed" };
  if (args.previousResult) {
    const previous = parseSuiteCiArtifact(suiteCiResultSchema, args.previousResult);
    if (canonical(previous) !== canonical(result)) return reject("conflicting_callback");
    return { status: "duplicate" as const, requestId };
  }
  // The plan's selection is what CI must execute; unselected inventory stays reported as not_run.
  const missingSuiteIds = request.selectedSuiteIds.filter(id => !result.outcomes.some(o => o.suiteId === id));
  const status = result.outcomes.some(o => o.status === "failed") ? "failed" : result.outcomes.some(o => o.status === "blocked") ? "blocked" : missingSuiteIds.length ? "partial" : "passed";
  return { status: status as "failed" | "blocked" | "partial" | "passed", requestId, missingSuiteIds, result };
}
