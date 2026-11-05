import { z } from "zod";
import { standingAuthorizationSchema, standingExecutionPolicySchema, automaticPrSnapshotSchema } from "../../shared/automatic-pr.js";
import { RECORDS_REPOSITORY, RECORDS_WORKFLOW, RECORDS_SUITES } from "../../shared/records-pilot.js";
import { suiteCiRequestSchema, suiteCiResultSchema, type SuiteCiRequest } from "../../shared/suite-ci.js";
import { planningDigest } from "./suite-planning.js";
import { boundedBytes } from "./github-actions-artifact.js";
import type { RecordsActions } from "./records-github-actions.js";
import { suiteCiRequestId } from "./suite-ci.js";

const positive = z.number().int().positive();
const runSchema = z.object({ id: positive, path: z.string(), event: z.string(), head_sha: z.string(), head_branch: z.string(), display_title: z.string(),
  status: z.string(), conclusion: z.string().nullable(), run_attempt: positive,
  repository: z.object({ id: positive, full_name: z.string() }),
  actor: z.object({ id: positive, login: z.string(), type: z.string() }), triggering_actor: z.object({ id: positive, login: z.string(), type: z.string() }) });
const equal = async (a: unknown, b: unknown) => { if (await planningDigest(a) !== await planningDigest(b)) throw new Error("standing_binding_changed"); };

// Tenant and broker independently read reviewed main policy, source state and preview before dispatch.
export function createAutomaticRecordsProvider(options: { actions: RecordsActions; now?: () => number; fetch?: typeof fetch }) {
  const actions = options.actions, now = options.now ?? Date.now, fetcher = options.fetch ?? fetch;
  const signal = () => AbortSignal.timeout(15000);
  async function loadPolicy() {
    const raw = z.object({ encoding: z.literal("base64"), content: z.string().max(32 * 1024) }).parse(await actions({ kind: "standing-policy" }, signal()));
    const p = standingExecutionPolicySchema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Uint8Array.from(atob(raw.content.replace(/\s/g,"")), c=>c.charCodeAt(0)))));
    return p;
  }
  async function policy() {
    const p = await loadPolicy();
    if (!p.enabled || !p.expiresAt || Date.parse(p.expiresAt) <= now() || !p.dispatcher || !p.defaultApiPr || !p.allowedApiPrs.includes(p.defaultApiPr)) throw new Error("standing_policy_disabled_or_incomplete");
    return p;
  }
  async function main() { return z.object({ object: z.object({ sha: z.string().regex(/^[a-f0-9]{40}$/) }) }).parse(await actions({ kind: "main" }, signal())).object.sha; }
  const runs = async () => z.object({ workflow_runs: z.array(runSchema).max(100) }).parse(await actions({ kind: "runs" }, signal())).workflow_runs;
  async function artifact(runId: number, name: string, file: "result.json" | "bugspray-preview.json" = "result.json") {
    const list = z.object({ artifacts: z.array(z.object({ id: positive, name: z.string(), expired: z.boolean(), size_in_bytes: z.number() })).max(100) }).parse(await actions({ kind: "artifacts", runId }, signal())).artifacts.filter(a => a.name === name && !a.expired);
    if (list.length !== 1 || list[0].size_in_bytes > 1024 * 1024) throw new Error("standing_artifact_missing_or_ambiguous");
    return JSON.parse(z.object({ text: z.string().max(768 * 1024) }).parse(await actions({ kind: "artifact", runId, artifactId: list[0].id, file }, signal())).text);
  }
  async function current(pr: number, candidate: string) {
    const v = automaticPrSnapshotSchema.parse(await actions({ kind: "pr", pr }, signal())), p = await policy();
    if (v.number !== pr || v.state !== "open" || v.draft || v.base.ref !== "main" || v.base.repo.id !== p.repositoryId || v.head.repo?.id !== p.repositoryId || v.head.sha !== candidate) throw new Error("standing_pr_not_current_or_eligible");
  }
  async function readPublic(url: string, max = 128 * 1024) {
    const response = await fetcher(url, { signal: signal(), redirect: "manual", cache: "no-store" });
    if (!response.ok) { await response.body?.cancel(); throw new Error("standing_preview_unavailable"); }
    return boundedBytes(response, max);
  }
  async function api(apiPr: number) {
    const m = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await readPublic(`https://api-pr-${apiPr}.syncly-dev.net/.well-known/syncly-preview.json`)));
    if (m.schema_version !== 1 || m.repository !== "SynclyUS/api" || m.pr !== apiPr || m.available !== true || m.latest_ready !== true || m.status !== "READY" || m.failure !== null ||
      !/^[a-f0-9]{40}$/.test(m.requested?.sha ?? "") || m.requested.sha !== m.deployed?.sha || m.requested?.generation_id !== m.deployed?.generation_id || m.expires_at * 1000 <= now() || !["core", "search"].every(v => m.deployed?.capabilities?.includes(v))) throw new Error("standing_api_not_qualified");
    return m;
  }
  async function preview(pr: number, candidate: string, revision: string) {
    const p = await policy(); await current(pr, candidate);
    if (await main() !== revision) throw new Error("standing_runner_main_changed");
    const publications = z.object({ workflow_runs: z.array(z.object({ id: positive, display_title: z.string(), path: z.string(), event: z.string(), status: z.string(), conclusion: z.string().nullable(), run_attempt: positive, repository: z.object({ id: positive, full_name: z.string() }) })).max(100) }).parse(await actions({ kind: "preview-runs" }, signal())).workflow_runs;
    const published = publications.filter(r => r.display_title === `SPA preview automatic PR ${pr}` && r.path === ".github/workflows/pr-preview-deploy.yml").sort((a,b)=>b.id-a.id)[0];
    if (!published || published.status !== "completed" || published.conclusion !== "success") return null;
    if (published.event !== "pull_request_target") throw new Error("standing_publication_event");
    // Authenticated attestation is emitted by trusted main publisher tooling after controller
    // activation. It is separate from candidate-controlled bundle bytes and requires no new host.
    if (published.repository.id !== p.repositoryId || published.repository.full_name.toLowerCase() !== RECORDS_REPOSITORY) throw new Error("standing_publication_repository");
    const origin = `https://pr-${pr}.next.syncly-dev.net`;
    const marker = z.object({ schemaVersion: z.literal(1), candidate: z.string().regex(/^[a-f0-9]{40}$/), pullRequestNumber: positive, previewRunId: positive, apiPr: positive }).strict().parse(await artifact(published.id, "bugspray-preview-publication", "bugspray-preview.json"));
    if (marker.candidate !== candidate || marker.pullRequestNumber !== pr || marker.previewRunId !== published.id || !p.allowedApiPrs.includes(marker.apiPr)) throw new Error("standing_preview_marker_changed");
    const apiPr = marker.apiPr, m = await api(apiPr);
    const bytes = await readPublic(`${origin}/`, 1024 * 1024);
    const htmlDigest = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map(v=>v.toString(16).padStart(2,"0")).join("");
    const preview = { publication: { candidate, runId: published.id, attempt: published.run_attempt, artifactId: 0, htmlDigest, url: `https://github.com/SynclyUS/snc-spa/actions/runs/${published.id}` }, api: { sessionId: m.session_id, expiresAt: m.expires_at, deployed: m.deployed } };
    // Read actual artifact metadata, matching the runner's independent publication observation.
    const artifacts = z.object({ artifacts: z.array(z.object({ id: positive, name: z.string(), expired: z.boolean() })).max(100) }).parse(await actions({ kind: "artifacts", runId: published.id }, signal())).artifacts.filter(a=>a.name === `spa-preview-${pr}-${published.id}` && !a.expired);
    if (artifacts.length !== 1) throw new Error("standing_publication_artifact_missing");
    preview.publication.artifactId = artifacts[0].id;
    const declaration = { schemaVersion: 3 as const, fixtureProfile: p.fixtureProfile, pr, apiPr, candidate, apiCandidate: m.deployed.sha,
      origin, apiOrigin: `https://api-pr-${apiPr}.syncly-dev.net`, graphqlUrl: `https://api-pr-${apiPr}.syncly-dev.net/graphql`,
      tenant: p.tenant, userId: p.userId, approvalReference: `standing-policy:${p.policyId}:${await planningDigest(p)}`, previewRunId: published.id };
    const authorization = standingAuthorizationSchema.parse({ kind: "standing-policy", schemaVersion: 1, policyId: p.policyId, policyDigest: await planningDigest(p), declaration });
    const environment = { origin, deploymentId: `records:${await planningDigest(preview)}`, services: [
      { service: "web", repository: RECORDS_REPOSITORY, revision: htmlDigest, servedCommit: candidate, source: "candidate" as const },
      { service: "api", repository: "synclyus/api", revision: String(m.deployed.image_digest), servedCommit: String(m.deployed.sha), source: "compatible-baseline" as const }
    ], fixtures: [{ id: "records-preview-api-crud", version: "v1" }] };
    const deliveryPolicy = { scope: p.scope, revision, pilotVerified: true, fullBaselineStatus: "verified" as const, changedServiceIds: ["web"],
      runners: RECORDS_SUITES.map(suiteId => ({ suiteId, runner: { provider: "github-actions" as const, workflow: RECORDS_WORKFLOW, job: "records-preview", suite: suiteId } })),
      compatibility: [{ service: "api", revision: String(m.deployed.image_digest), evidenceDigest: await planningDigest(preview.api) }] };
    const baseline = z.object({ workflow_runs: z.array(z.object({ id: positive, path: z.string(), head_sha: z.string(), status: z.string(), conclusion: z.string().nullable() })).max(100) }).parse(await actions({ kind: "baseline", candidate }, signal())).workflow_runs.filter(r=>r.path === ".github/workflows/pr-build-main.yml" && r.head_sha === candidate).sort((a,b)=>b.id-a.id)[0];
    if (!baseline || baseline.status !== "completed" || baseline.conclusion !== "success") return null;
    return { environment, policy: deliveryPolicy, authorization };
  }
  async function verify(request: SuiteCiRequest) {
    const { requestId, ...body } = suiteCiRequestSchema.parse(request);
    if (requestId !== await suiteCiRequestId(body) || request.attempt !== 1) throw new Error("standing_request_binding");
    const value = await preview(request.pullRequestNumber, request.identity.candidate.headCommit, request.trustedAdapterRevision);
    if (!value) throw new Error("standing_preview_not_ready");
    await equal(request.environment, value.environment);
    await equal(request.identity.scope, value.policy.scope); await equal(request.suiteIds, RECORDS_SUITES);
    if (request.deliveryPolicyDigest !== await planningDigest(value.policy) || !request.selectedSuiteIds.includes("syncly-smoke") || request.selectedSuiteIds.some(id=>!RECORDS_SUITES.includes(id))) throw new Error("standing_policy_or_selection_changed");
    return value;
  }
  const provider = {
    current, preview,
    async publish(pr: number, candidate: string, policyDigest: string, state: "pending" | "passed" | "failed", request?: SuiteCiRequest) {
      await current(pr, candidate);
      if (await planningDigest(await policy()) !== policyDigest) throw new Error("standing_policy_changed");
      if (state === "passed") {
        if (!request) throw new Error("standing_receipt_required");
        await verify(request);
        const json = await provider.transport.readResult(request);
        if (!json) throw new Error("standing_result_required");
        const result = suiteCiResultSchema.parse(JSON.parse(json));
        await equal(result.before, request.environment); await equal(result.after, request.environment);
        if (result.outcomes.length !== RECORDS_SUITES.length || RECORDS_SUITES.some(id=>!result.outcomes.some(o=>o.suiteId===id && o.status==="passed" && o.tests>0 && o.skipped===0))) throw new Error("standing_full_pass_required");
      }
      await actions({ kind: "suite-check", pr, candidate, policyDigest, state, ...(request ? { request } : {}) }, signal());
    },
    async readPolicy() { return { policy: await loadPolicy(), runnerCommit: await main() }; },
    readPr: (pr: number) => actions({ kind: "pr", pr }, signal()),
    async attest(request: SuiteCiRequest) { await verify(request); return { observedAt: new Date(now()).toISOString(), expiresAt: new Date(now()+60000).toISOString(), ready: true, environment: request.environment }; },
    transport: {
      dispatch: async (request: SuiteCiRequest, callerSignal: AbortSignal) => { const value = await verify(request); callerSignal.throwIfAborted(); await actions({ kind: "dispatch-standing", request, authorization: value.authorization }, AbortSignal.any([callerSignal, signal()])); },
      readResult: async (request: SuiteCiRequest) => {
        const matches = (await runs()).filter(r=>r.display_title === `Records request ${request.requestId}`);
        if (!matches.length) return null;
        if (matches.length !== 1) throw new Error("standing_duplicate_remote_runs");
        const r = matches[0], p = await policy();
        if (r.path !== RECORDS_WORKFLOW || r.event !== "workflow_dispatch" || r.head_branch !== "main" || r.head_sha !== request.trustedAdapterRevision || r.run_attempt !== 1 || r.repository.id !== p.repositoryId || r.repository.full_name.toLowerCase() !== RECORDS_REPOSITORY || [r.actor,r.triggering_actor].some(a=>a.id!==p.dispatcher!.id || a.login!==p.dispatcher!.login || a.type!==p.dispatcher!.type)) throw new Error("standing_untrusted_run");
        if (r.status !== "completed") return null;
        const envelope = z.object({ schemaVersion: z.literal(1), authorization: standingAuthorizationSchema, request: suiteCiRequestSchema, result: suiteCiResultSchema }).strict().parse(await artifact(r.id, `records-ci-${request.requestId}`));
        await equal(envelope.request, request); const value = await verify(request); await equal(envelope.authorization, value.authorization);
        const result = envelope.result;
        if (result.runId !== String(r.id) || result.runAttempt !== r.run_attempt || result.requestId !== request.requestId || result.attempt !== request.attempt || result.artifactUrl !== `https://github.com/SynclyUS/snc-spa/actions/runs/${r.id}/attempts/${r.run_attempt}` || (r.conclusion !== "success" && result.outcomes.every(o=>o.status === "passed"))) throw new Error("standing_result_binding");
        return JSON.stringify(result);
      }
    }
  };
  return provider;
}
