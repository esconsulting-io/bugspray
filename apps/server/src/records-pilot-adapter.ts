import { z } from "zod";
import { isRecordsStandingJob, recordsApprovalArtifactSchema, recordsRunnerBindings, RECORDS_REPOSITORY, RECORDS_WORKFLOW, RECORDS_SUITES, type RecordsApprovalArtifact } from "../../shared/records-pilot.js";
import { suiteCiRequestSchema, suiteCiResultSchema, type SuiteCiRequest } from "../../shared/suite-ci.js";
import type { RegistryScope } from "../../shared/suite-registry.js";
import { planningDigest } from "./suite-planning.js";
import { suiteCiRequestId, suiteCiValueDigest } from "./suite-ci.js";
import type { SuitePlanCiAdapters } from "./suite-plan-bridge.js";
import type { RecordsActions } from "./records-github-actions.js";
import { boundedBytes } from "./github-actions-artifact.js";

const positive = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const runSchema = z.object({ id: positive, path: z.string(), event: z.string(), head_sha: z.string(), head_branch: z.string(),
  display_title: z.string(), status: z.string(), conclusion: z.string().nullable(), run_attempt: positive, created_at: z.iso.datetime(),
  actor: z.object({ login: z.string(), type: z.string() }), triggering_actor: z.object({ type: z.string() }),
  repository: z.object({ full_name: z.string() }) });
const runsSchema = z.object({ workflow_runs: z.array(runSchema).max(100) });
const artifactsSchema = z.object({ artifacts: z.array(z.object({ id: positive, name: z.string(), expired: z.boolean(), size_in_bytes: z.number().int().nonnegative() })).max(100) });
const jsonSchema = z.object({ text: z.string().max(768 * 1024) });
const equal = async (a: unknown, b: unknown) => {
  if (await planningDigest(a) !== await planningDigest(b)) throw new Error("records_immutable_binding_changed");
};
export async function validateRecordsControl(raw: unknown, scope: RegistryScope, time: number): Promise<RecordsApprovalArtifact> {
  const c = recordsApprovalArtifactSchema.parse(raw), { approval: a, policy: p, declaration: d, plan } = c;
  await equal(scope, a.identity.scope); await equal(plan.identity, a.identity); await equal(p.scope, scope);
  const { id, ...body } = plan;
  if (id !== await planningDigest(body) || id !== a.planId || p.revision !== c.runnerCommit || a.policyDigest !== await planningDigest(p) ||
      plan.identity.inputDigest !== await planningDigest(plan.input) || plan.identity.policyDigest !== await planningDigest(plan.policy) ||
      d.pr !== a.pullRequestNumber || d.candidate !== a.identity.candidate.headCommit || d.candidate !== a.identity.inventory.candidateCommit ||
      !p.pilotVerified || p.fullBaselineStatus !== "verified") throw new Error("records_control_identity_mismatch");
  await equal(p.changedServiceIds, ["web"]);
  // The approving runner binds the standing job its own manifest names: registered-suites, or records-preview before the rename.
  const job = p.runners[0]?.runner.job;
  if (!isRecordsStandingJob(job)) throw new Error("records_control_identity_mismatch");
  await equal(p.runners, recordsRunnerBindings(RECORDS_SUITES, job));
  await equal([...plan.observationSuiteIds].sort(), [...RECORDS_SUITES].sort());
  if (!plan.selectedSuites.some(s => s.suiteId === "syncly-smoke") || plan.selectedSuites.some(s => !RECORDS_SUITES.includes(s.suiteId))) throw new Error("records_selection_not_approved");
  await equal(p.compatibility, [{ service: "api", revision: c.preview.api.deployed.image_digest, evidenceDigest: await planningDigest(c.preview.api) }]);
  await equal(a.environment, { origin: d.origin, deploymentId: `records:${await planningDigest(c.preview)}`, services: [
    { service: "web", repository: RECORDS_REPOSITORY, revision: c.preview.publication.htmlDigest, servedCommit: d.candidate, source: "candidate" },
    { service: "api", repository: "synclyus/api", revision: c.preview.api.deployed.image_digest, servedCommit: d.apiCandidate, source: "compatible-baseline" }
  ], fixtures: [{ id: "records-preview-api-crud", version: "v1" }] });
  if (c.preview.publication.runId !== d.previewRunId || c.preview.publication.candidate !== d.candidate || c.preview.api.deployed.sha !== d.apiCandidate) throw new Error("records_preview_binding_mismatch");
  const start = Date.parse(a.approvedAt), end = Date.parse(a.expiresAt);
  if (start > time + 5000 || end <= time || end <= start || end - start > 300000) throw new Error("records_approval_expired");
  return c;
}
export async function validateRecordsRequest(raw: unknown, c: RecordsApprovalArtifact) {
  const request = suiteCiRequestSchema.parse(raw), { requestId, ...body } = request;
  if (requestId !== await suiteCiRequestId(body) || request.planId !== c.approval.planId || request.attempt !== c.approval.attempt ||
      request.pullRequestNumber !== c.approval.pullRequestNumber || request.trustedAdapterRevision !== c.runnerCommit || request.deliveryPolicyDigest !== c.approval.policyDigest) throw new Error("records_request_not_approved");
  await equal(request.identity, c.approval.identity); await equal(request.environment, c.approval.environment);
  await equal([...request.suiteIds].sort(), [...RECORDS_SUITES].sort());
  await equal(request.selectedSuiteIds, c.plan.selectedSuites.map(s => s.suiteId));
  return request;
}
function checkRun(raw: unknown, commit: string) {
  const run = runSchema.parse(raw);
  if (run.repository.full_name.toLowerCase() !== RECORDS_REPOSITORY || run.path !== RECORDS_WORKFLOW || run.event !== "workflow_dispatch" ||
      run.head_branch !== "main" || run.head_sha !== commit || run.run_attempt !== 1) throw new Error("records_untrusted_workflow_run");
  return run;
}

/** Concrete single-pilot provider. No credentials, workflow names, commands or URLs are accepted
 * from model/API dispatch inputs. Each instance is request-scoped; it caches immutable artifacts,
 * while current head, policy identity, preview readiness and expiry are still checked at delivery. */
export function createRecordsPilotAdapters(context: { scope: RegistryScope; actions: RecordsActions; now?: () => number; fetch?: typeof fetch }): SuitePlanCiAdapters | undefined {
  const { scope, actions } = context, now = context.now ?? Date.now, fetcher = context.fetch ?? fetch;
  if (scope.workspaceId !== "syncly" || scope.repository !== RECORDS_REPOSITORY || scope.productId !== "87f62a55-8d3a-4a29-bad8-bbf07da8328e") return undefined;
  const records = new Map<number, Promise<RecordsApprovalArtifact | null>>();
  const main = async (signal: AbortSignal) => z.object({ object: z.object({ sha: z.string().regex(/^[a-f0-9]{40}$/) }) }).parse(await actions({ kind: "main" }, signal)).object.sha;
  const artifact = async (runId: number, name: string, file: "approval.json" | "result.json", signal: AbortSignal) => {
    const matches = artifactsSchema.parse(await actions({ kind: "artifacts", runId }, signal)).artifacts.filter(a => a.name === name && !a.expired);
    if (matches.length !== 1 || matches[0].size_in_bytes > 1024 * 1024) throw new Error("records_artifact_absent_or_ambiguous");
    return JSON.parse(jsonSchema.parse(await actions({ kind: "artifact", runId, artifactId: matches[0].id, file }, signal)).text);
  };
  async function approvalRun(runId: number, commit: string, signal: AbortSignal, time: number) {
    const run = checkRun(await actions({ kind: "run", runId }, signal), commit);
    if (run.status !== "completed" || run.conclusion !== "success" || run.actor.type !== "User" || run.triggering_actor.type !== "User") throw new Error("records_independent_human_approval_missing");
    const control = await validateRecordsControl(await artifact(runId, "records-pilot-approval", "approval.json", signal), scope, time);
    if (control.runnerCommit !== commit || control.approvalRunId !== run.id || control.operator !== run.actor.login || run.display_title !== `Records approve PR ${control.declaration.pr}`) throw new Error("records_approval_run_mismatch");
    return control;
  }
  function control(pr: number, signal: AbortSignal) {
    let pending = records.get(pr);
    if (!pending) {
      pending = (async () => {
        const commit = await main(signal);
        const runs = runsSchema.parse(await actions({ kind: "runs" }, signal)).workflow_runs;
        const latest = runs.filter(r => r.display_title === `Records approve PR ${pr}`).sort((a, b) => b.id - a.id)[0];
        if (!latest) return null;
        return approvalRun(latest.id, commit, signal, now());
      })(); records.set(pr, pending);
    }
    return pending;
  }
  async function required(pr: number, signal: AbortSignal) {
    const c = await control(pr, signal); if (!c) throw new Error("records_operator_approval_missing");
    return validateRecordsControl(c, scope, now());
  }
  async function readPublic(url: string, signal: AbortSignal, limit = 1024 * 1024) {
    const response = await fetcher(url, { signal, redirect: "manual", cache: "no-store" });
    if (!response.ok) { await response.body?.cancel(); throw new Error("records_preview_unavailable"); }
    return boundedBytes(response, limit);
  }
  return {
    readApproval: async (pr, signal) => { const c = await control(pr, signal); return c?.approval ?? null; },
    readPolicy: async (signal, pr) => {
      const c = await required(pr, signal);
      const runs = runsSchema.parse(await actions({ kind: "baseline", candidate: c.declaration.candidate }, signal)).workflow_runs;
      const baseline = runs.filter(r => r.path === ".github/workflows/pr-build-main.yml" && ["pull_request", "workflow_dispatch"].includes(r.event) && r.head_sha === c.declaration.candidate && r.repository.full_name.toLowerCase() === RECORDS_REPOSITORY).sort((a, b) => b.id - a.id)[0];
      return { ...c.policy, fullBaselineStatus: baseline?.status === "completed" && baseline.conclusion === "success" ? "verified" : "unavailable" };
    },
    attest: async (request, signal) => {
      const c = await required(request.pullRequestNumber, signal); await validateRecordsRequest(request, c);
      if (await main(signal) !== c.runnerCommit) throw new Error("records_runner_main_changed");
      const d = c.declaration;
      const manifest = JSON.parse(new TextDecoder().decode(await readPublic(`${d.apiOrigin}/.well-known/syncly-preview.json`, signal, 128 * 1024)));
      if (manifest.schema_version !== 1 || manifest.repository !== "SynclyUS/api" || manifest.pr !== d.apiPr || manifest.available !== true || manifest.latest_ready !== true ||
          manifest.status !== "READY" || manifest.failure !== null || manifest.requested?.sha !== d.apiCandidate || manifest.deployed?.sha !== d.apiCandidate ||
          manifest.requested?.generation_id !== manifest.deployed?.generation_id || manifest.expires_at * 1000 <= now() ||
          !["core", "search"].every(v => manifest.deployed?.capabilities?.includes(v))) throw new Error("records_api_not_qualified");
      await equal({ sessionId: manifest.session_id, expiresAt: manifest.expires_at, deployed: manifest.deployed }, c.preview.api);
      const bytes = await readPublic(`${d.origin}/`, signal);
      const htmlDigest = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map(b => b.toString(16).padStart(2, "0")).join("");
      if (htmlDigest !== c.preview.publication.htmlDigest) throw new Error("records_served_publication_changed");
      // Approval workflow independently read the actual baseline and exact publication artifact.
      // Recheck authenticated run state here; runner repeats exact artifact/HTML checks pre/post.
      const published = z.object({ path: z.string(), status: z.string(), conclusion: z.string().nullable(), run_attempt: positive }).parse(await actions({ kind: "run", runId: d.previewRunId }, signal));
      if (published.path !== ".github/workflows/pr-preview-deploy.yml" || published.status !== "completed" || published.conclusion !== "success" || published.run_attempt !== c.preview.publication.attempt) throw new Error("records_publication_changed");
      return { observedAt: new Date(now()).toISOString(), expiresAt: new Date(now() + 60000).toISOString(), ready: true, environment: request.environment };
    },
    transport: {
      dispatch: async (request, signal) => {
        const c = await required(request.pullRequestNumber, signal); await validateRecordsRequest(request, c);
        if (await main(signal) !== c.runnerCommit) throw new Error("records_runner_main_changed");
        await actions({ kind: "dispatch", request, approvalRunId: c.approvalRunId }, signal);
      },
      readResult: async (request, signal) => {
        const runs = runsSchema.parse(await actions({ kind: "runs" }, signal)).workflow_runs.filter(r => r.display_title === `Records request ${request.requestId}`);
        if (!runs.length) return null;
        if (runs.length !== 1) throw new Error("records_duplicate_remote_runs");
        const run = checkRun(runs[0], request.trustedAdapterRevision);
        if (run.status !== "completed") return null;
        const envelope = z.object({ schemaVersion: z.literal(1), approvalRunId: positive, request: suiteCiRequestSchema, result: suiteCiResultSchema }).strict().parse(await artifact(run.id, `records-ci-${request.requestId}`, "result.json", signal));
        const original = await approvalRun(envelope.approvalRunId, request.trustedAdapterRevision, signal, Date.parse(run.created_at));
        await validateRecordsRequest(request, original);
        if (await suiteCiValueDigest(request) !== await suiteCiValueDigest(envelope.request)) throw new Error("records_result_request_mismatch");
        const result = envelope.result;
        if (result.runId !== String(run.id) || result.runAttempt !== run.run_attempt || result.requestId !== request.requestId || result.attempt !== request.attempt ||
            result.artifactUrl !== `https://github.com/SynclyUS/snc-spa/actions/runs/${run.id}/attempts/${run.run_attempt}` ||
            (run.conclusion !== "success" && result.outcomes.every(o => o.status === "passed") &&
              await suiteCiValueDigest(result.before) === await suiteCiValueDigest(request.environment) && await suiteCiValueDigest(result.after) === await suiteCiValueDigest(request.environment))) throw new Error("records_result_run_mismatch");
        return JSON.stringify(result);
      }
    }
  };
}
