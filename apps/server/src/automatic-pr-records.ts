import { isNoSuitesNeededPass } from "./suite-check-output.js";
import { recordsBrokerOperationMs } from "./records-ci-timing.js";
import { AutomaticPrEvidenceError, type AutomaticPrCheckDetail, type AutomaticPrFailure } from "./automatic-pr-evidence.js";
import { defaultPublicationSchema, devNextDeploymentSchema, DEV_NEXT_ORIGIN, selectedBackendSchema, sharedFixtureEnvelopeSchema } from "../../shared/devnext-default.js";
import { requireReadonlySharedFixtureCleanup } from "./shared-fixture-evidence.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { z } from "zod";
import { standingAuthorizationSchema, standingExecutionPolicySchema, standingPolicyReady, automaticPrSnapshotSchema } from "../../shared/automatic-pr.js";
import { RECORDS_REPOSITORY, RECORDS_WORKFLOW, recordsRunnerBindings, standingRecordsJob, type RecordsStandingJob } from "../../shared/records-pilot.js";
import { suiteManifestSchema } from "../../shared/suite-registry.js";
import { suiteCiRequestSchema, suiteCiResultSchema, type SuiteCiRequest } from "../../shared/suite-ci.js";
import { planningDigest } from "./suite-planning.js";
import { matchesSelectionPath } from "../../shared/suite-planning.js";
import { boundedBytes } from "./github-actions-artifact.js";
import type { RecordsActions } from "./records-github-actions.js";
import { suiteCiRequestId } from "./suite-ci.js";
import { recordsRunTitle, type AutomaticCheckRequest } from "../../shared/automatic-check.js";
import { equal, latestRunsByTitle, suiteCheckRequest, verifiedAttestation } from "./github-suite-actions.js";

const positive = z.number().int().positive();
const runSchema = z.object({ id: positive, path: z.string(), event: z.string(), created_at: z.iso.datetime(), head_sha: z.string(), head_branch: z.string(), display_title: z.string(),
  status: z.string(), conclusion: z.string().nullable(), run_attempt: positive, pull_requests: z.array(z.object({number:positive})).max(100).optional(),
  repository: z.object({ id: positive, full_name: z.string() }),
  actor: z.object({ id: positive, login: z.string(), type: z.string() }), triggering_actor: z.object({ id: positive, login: z.string(), type: z.string() }) });
const publicationSchema=z.union([defaultPublicationSchema,z.object({schemaVersion:z.literal(1),candidate:z.string().regex(/^[a-f0-9]{40}$/),pullRequestNumber:positive,previewRunId:positive,apiPr:positive}).strict()]);
// One evaluation pass verifies the same preview a dozen times (readiness, attestation, collection,
// report, publication), and each verification was ~11 serial broker reads. Inside a pass:
// - evidence lookups (run listings, artifacts, the selection comment, the baseline) are read once
//   and shared, until a barrier: the verifications that dispatch a run or publish a passed check
//   drop them and read everything first-hand again;
// - main, the PR and the standing policy are never reused once settled, so every verification still
//   sees a merge, a push or a policy edit. Concurrent identical reads share one request, which
//   observes the same moment either read would have;
// - the served preview (HTML, API manifest, Dev Next proof) is plain fetch, never shared.
// Writes always go straight through and drop shared evidence; the broker re-verifies on its own before each.
const EVIDENCE_READS = new Set(["preview-runs", "selection", "artifacts", "artifact", "baseline", "runs"]);
const HEAD_READS = new Set(["main", "pr", "standing-policy"]);
type PassReads = { evidence: Map<string, Promise<unknown>>; inFlight: Map<string, Promise<unknown>> };
const passReads = new AsyncLocalStorage<PassReads>();
function shared(actions: RecordsActions): RecordsActions {
  return (operation, signal) => {
    const pass = passReads.getStore(), memo = !pass ? undefined : EVIDENCE_READS.has(operation.kind) ? pass.evidence : HEAD_READS.has(operation.kind) ? pass.inFlight : undefined;
    if (!memo) {
      // A write changes what the listings show (a dispatched run appears), so nothing read before it is reused.
      // (The runner commit's manifest is immutable and cached by the provider itself, see `standingJob`.)
      if (pass && !HEAD_READS.has(operation.kind) && !["run", "open-prs", "standing-manifest"].includes(operation.kind)) pass.evidence.clear();
      return actions(operation, signal);
    }
    const key = JSON.stringify(operation), found = memo.get(key);
    if (found) return found;
    const read = actions(operation, signal);
    memo.set(key, read);
    // A failed read is never reused, and a head read is only shared while it is in flight.
    const forget = () => { if (memo.get(key) === read) memo.delete(key); };
    read.then(memo === pass!.inFlight ? forget : () => {}, forget);
    return read;
  };
}
/** Drop shared evidence: what follows dispatches a run or publishes success, so it reads first-hand. */
function firstHand() { passReads.getStore()?.evidence.clear(); }

// Tenant and broker independently read reviewed main policy, source state and preview before dispatch.
export function createAutomaticRecordsProvider(options: { actions: RecordsActions; now?: () => number; fetch?: typeof fetch; signal?: AbortSignal; reportUrl?: (pr: number, candidate: string) => string | undefined }) {
  const actions = shared(options.actions), now = options.now ?? Date.now, fetcher = options.fetch ?? fetch;
  const signal = () => AbortSignal.any([AbortSignal.timeout(15000), ...(options.signal ? [options.signal] : [])]);
  const operationSignal = (operation: {kind:string;state?:string}) => AbortSignal.any([AbortSignal.timeout(recordsBrokerOperationMs(operation)), ...(options.signal ? [options.signal] : [])]);
  const contents = (raw: unknown, max: number) => {
    const value = z.object({ encoding: z.literal("base64"), content: z.string().max(max) }).parse(raw);
    return JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Uint8Array.from(atob(value.content.replace(/\s/g,"")), c=>c.charCodeAt(0))));
  };
  async function loadPolicy() {
    return standingExecutionPolicySchema.parse(contents(await actions({ kind: "standing-policy" }, signal()), 32 * 1024));
  }
  // The runner commit's manifest names the standing job its runner verifies. A commit's file never
  // changes, so each commit is read once per provider; a failed read is retried.
  const standingJobs = new Map<string, Promise<RecordsStandingJob>>();
  function standingJob(commit: string) {
    let found = standingJobs.get(commit);
    if (!found) {
      found = (async () => {
        const manifest = suiteManifestSchema.parse(contents(await actions({ kind: "standing-manifest", commit }, signal()), 512 * 1024));
        if (manifest.repository.toLowerCase() !== RECORDS_REPOSITORY) throw new Error("standing_manifest_repository");
        return standingRecordsJob(manifest);
      })();
      standingJobs.set(commit, found);
      found.catch(() => { if (standingJobs.get(commit) === found) standingJobs.delete(commit); });
    }
    return found;
  }
  async function policy() {
    const p = await loadPolicy();
    if (!standingPolicyReady(p, now())) throw new Error("standing_policy_disabled_or_incomplete");
    return p;
  }
  async function main() { return z.object({ object: z.object({ sha: z.string().regex(/^[a-f0-9]{40}$/) }) }).parse(await actions({ kind: "main" }, signal())).object.sha; }
  const runs = async () => z.object({ workflow_runs: z.array(runSchema).max(100) }).parse(await actions({ kind: "runs" }, signal())).workflow_runs;
  async function artifact(runId: number, name: string, file: "result.json" | "bugspray-preview.json" = "result.json", optional = false) {
    const list = z.object({ artifacts: z.array(z.object({ id: positive, name: z.string(), expired: z.boolean(), size_in_bytes: z.number() })).max(100) }).parse(await actions({ kind: "artifacts", runId }, signal())).artifacts.filter(a => a.name === name && !a.expired);
    if (optional && list.length===0) return null;
    if (list.length !== 1 || list[0].size_in_bytes > 1024 * 1024) throw new Error("standing_artifact_missing_or_ambiguous");
    return JSON.parse(z.object({ text: z.string().max(768 * 1024) }).parse(await actions({ kind: "artifact", runId, artifactId: list[0].id, file }, signal())).text);
  }
  // Concurrent reads, checked in the order the serial chain used, so a refusal keeps its code.
  const settled = async <T extends readonly unknown[]>(reads: { [K in keyof T]: Promise<T[K]> }) => {
    const results = await Promise.allSettled(reads);
    return results.map(r => { if (r.status === "rejected") throw r.reason; return r.value; }) as unknown as T;
  };
  async function current(pr: number, candidate: string, policyRead: Promise<z.infer<typeof standingExecutionPolicySchema>> = policy()) {
    const [raw, p] = await settled<[unknown, z.infer<typeof standingExecutionPolicySchema>]>([actions({ kind: "pr", pr }, signal()), policyRead]);
    const v = automaticPrSnapshotSchema.parse(raw);
    if (v.number !== pr || v.state !== "open" || v.draft || v.base.ref !== "main" || v.base.repo.id !== p.repositoryId || v.head.repo?.id !== p.repositoryId || v.head.sha !== candidate) throw new Error("standing_pr_not_current_or_eligible");
  }
  // The one pass without a suite run: GitHub's own diff of the exact candidate must touch only the reviewed
  // main policy's nonRuntimePaths. Any doubt (no list, truncated or oversized diff) refuses the pass.
  async function verifyNoRuntimeChange(candidate: string, policyRead: Promise<z.infer<typeof standingExecutionPolicySchema>>) {
    const p = await policyRead, patterns = p.schemaVersion === 2 ? p.nonRuntimePaths ?? [] : [];
    if (!patterns.length) throw new Error("standing_non_runtime_policy_missing");
    const files = z.object({ files: z.array(z.object({ filename: z.string(), previous_filename: z.string().optional() })).max(300) })
      .parse(await actions({ kind: "candidate-files", candidate }, signal())).files;
    if (!files.length || files.length >= 300) throw new Error("standing_non_runtime_unverified");
    if (files.some(f => [f.filename, ...(f.previous_filename ? [f.previous_filename] : [])].some(path => !patterns.some(pattern => matchesSelectionPath(path, pattern)))))
      throw new Error("standing_non_runtime_unverified");
  }
  async function readPublic(url: string, max = 128 * 1024) {
    const response = await fetcher(url, { signal: signal(), redirect: "manual", cache: "no-store" });
    if (!response.ok) { await response.body?.cancel(); throw new Error("standing_preview_unavailable"); }
    return boundedBytes(response, max);
  }
  async function selection(pr: number) {
    return z.object({ commentId: positive.nullable(), createdAt:z.iso.datetime().nullable().optional(), backend: selectedBackendSchema }).strict().parse(await actions({ kind: "selection", pr }, signal()));
  }
  async function api(apiPr: number) {
    const m = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await readPublic(`https://api-pr-${apiPr}.syncly-dev.net/.well-known/syncly-preview.json`)));
    if (m.schema_version !== 1 || m.repository !== "SynclyUS/api" || m.pr !== apiPr || m.available !== true || m.latest_ready !== true || m.status !== "READY" || m.failure !== null ||
      !/^[a-f0-9]{40}$/.test(m.requested?.sha ?? "") || m.requested.sha !== m.deployed?.sha || m.requested?.generation_id !== m.deployed?.generation_id || m.expires_at * 1000 <= now() || !["core", "search"].every(v => m.deployed?.capabilities?.includes(v))) throw new Error("standing_api_not_qualified");
    return m;
  }
  async function preview(pr: number, candidate: string, revision: string, requireRemaining = false) {
    // Only runs on the candidate (automatic) or on the current main (comment requests) can qualify. Asking for
    // exactly those keeps old previews visible however many other PRs deployed since, and keeps stale runs out.
    const previewRuns = async (headSha: string) => z.object({ workflow_runs: z.array(z.object({ id: positive, display_title: z.string(), path: z.string(), event: z.string(), created_at: z.iso.datetime(), head_sha: z.string().regex(/^[a-f0-9]{40}$/), head_branch: z.string(), status: z.string(), conclusion: z.string().nullable(), run_attempt: positive, repository: z.object({ id: positive, full_name: z.string() }) })).max(100) }).parse(await actions({ kind: "preview-runs", headSha }, signal())).workflow_runs;
    const policyRead = policy();
    const [p, , head, candidateRuns, revisionRuns] = await settled<[z.infer<typeof standingExecutionPolicySchema>, void, string, Awaited<ReturnType<typeof previewRuns>>, Awaited<ReturnType<typeof previewRuns>>]>(
      [policyRead, current(pr, candidate, policyRead), main(), previewRuns(candidate), previewRuns(revision)]);
    if (head !== revision) throw new Error("standing_runner_main_changed");
    const publications = [...new Map([...candidateRuns, ...revisionRuns].map(r=>[r.id, r])).values()];
    const intent=p.schemaVersion===2?await selection(pr):null;
    let published: typeof publications[number] | undefined, marker: z.infer<typeof publicationSchema> | undefined, newerInFlight = false;
    for (const run of publications.filter(r=>[`SPA preview automatic PR ${pr}`,`SPA preview request PR ${pr}`,`SPA preview refresh PR ${pr}`].includes(r.display_title)&&r.path===".github/workflows/pr-preview-deploy.yml").sort((a,b)=>b.id-a.id)) {
      const automatic=run.display_title===`SPA preview automatic PR ${pr}`;
      if (automatic ? run.event!=="pull_request_target" : !(run.event==="pull_request_target" || (["issue_comment","workflow_dispatch"].includes(run.event)&&run.head_branch==="main"&&run.head_sha===revision))) throw new Error("standing_publication_event");
      if (run.repository.id!==p.repositoryId || run.repository.full_name.toLowerCase()!==RECORDS_REPOSITORY) throw new Error("standing_publication_repository");
      if (intent?.createdAt && Date.parse(run.created_at)<Date.parse(intent.createdAt)) continue;
      if (run.status!=="completed") { newerInFlight=true; continue; }
      // A failed automatic deployment of this commit will not be retried by itself: say so now, not after the wait.
      if (["failure","timed_out","cancelled","startup_failure"].includes(String(run.conclusion)) && automatic && run.head_sha===candidate && !newerInFlight) throw new Error("standing_preview_failed");
      if (run.conclusion!=="success") continue;
      const raw=await artifact(run.id,"bugspray-preview-publication","bugspray-preview.json",true);
      // The automatic publisher always uploads its marker, so a successful run without one means GitHub's
      // artifact retention removed it. Nothing will bring it back: fail with a code instead of waiting forever.
      if (!raw && automatic && !newerInFlight) throw new Error("standing_preview_publication_expired");
      if (!raw) continue; // ignored/unprivileged comments may create workflow runs, never controller evidence
      const value=publicationSchema.parse(raw);
      if (value.candidate!==candidate || value.pullRequestNumber!==pr || value.previewRunId!==run.id) continue;
      published=run;marker=value;break;
    }
    if (!published || !marker) return null;
    const origin = `https://pr-${pr}.next.syncly-dev.net`;
    const selected = marker.schemaVersion === 1 ? { kind: "api-pr" as const, apiPr: marker.apiPr, origin: `https://api-pr-${marker.apiPr}.syncly-dev.net` } : marker.backend;
    if (p.schemaVersion === 2) {
      if (!intent || await planningDigest(selected) !== await planningDigest(intent.backend)) throw new AutomaticPrEvidenceError("selection_pending");
    }
    // The backend proof, the served HTML, the publication artifact and the baseline are independent reads.
    const backendRead = (async () => {
      if (selected.kind === "dev-next") {
        if (p.schemaVersion !== 2) throw new Error("standing_default_backend_not_authorized");
        const [proofBytes, healthBytes] = await settled<[Uint8Array, Uint8Array]>([readPublic(`${DEV_NEXT_ORIGIN}/.well-known/syncly-deployment.json`), readPublic(`${DEV_NEXT_ORIGIN}/health`)]);
        const proof = devNextDeploymentSchema.parse(JSON.parse(new TextDecoder().decode(proofBytes)));
        const observed = Date.parse(proof.observedAt), deployed = Date.parse(proof.deployedAt);
        if (observed > now()+5000 || now()-observed > 60000 || deployed > observed) throw new Error("standing_deployment_proof_stale");
        z.object({ message: z.literal("OK"), redis: z.literal("PONG") }).parse(JSON.parse(new TextDecoder().decode(healthBytes)));
        const { observedAt: _observedAt, ...deployment } = proof;
        return { observation: { kind: "dev-next", origin: DEV_NEXT_ORIGIN, deployment } as unknown, apiRevision: await planningDigest(deployment), servedCommit: proof.servedCommit };
      }
      if (!(p.allowedApiPrs === "selected-ready" || p.allowedApiPrs.includes(selected.apiPr))) throw new Error("standing_pair_not_authorized");
      const m = await api(selected.apiPr);
      if (p.schemaVersion === 2 && requireRemaining && (m.expires_at*1000-now() < p.minimumApiPrRemainingSeconds*1000)) throw new Error("standing_pair_remaining_lifetime_insufficient");
      return { observation: { sessionId: m.session_id, expiresAt: m.expires_at, deployed: m.deployed } as unknown, apiRevision: String(m.deployed.image_digest), servedCommit: String(m.deployed.sha) };
    })();
    // Read actual artifact metadata, matching the runner's independent publication observation.
    const artifactsRead = (async () => z.object({ artifacts: z.array(z.object({ id: positive, name: z.string(), expired: z.boolean() })).max(100) }).parse(await actions({ kind: "artifacts", runId: published.id }, signal())).artifacts.filter(a=>a.name === `spa-preview-${pr}-${published.id}` && !a.expired))();
    const baselineRead = (async () => z.object({ workflow_runs: z.array(z.object({ id: positive, path: z.string(), head_sha: z.string(), status: z.string(), conclusion: z.string().nullable() })).max(100) }).parse(await actions({ kind: "baseline", candidate }, signal())).workflow_runs.filter(r=>r.path === ".github/workflows/pr-build-main.yml" && r.head_sha === candidate).sort((a,b)=>b.id-a.id)[0])();
    const [{ observation, apiRevision, servedCommit }, bytes, artifacts, baseline, job] = await settled<[Awaited<typeof backendRead>, Uint8Array, Awaited<typeof artifactsRead>, Awaited<typeof baselineRead>, RecordsStandingJob]>([backendRead, readPublic(`${origin}/`, 1024 * 1024), artifactsRead, baselineRead, standingJob(revision)]);
    const htmlDigest = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map(v=>v.toString(16).padStart(2,"0")).join("");
    const preview = { publication: { candidate, runId: published.id, attempt: published.run_attempt, artifactId: 0, htmlDigest, url: `https://github.com/SynclyUS/snc-spa/actions/runs/${published.id}` }, api: observation };
    if (artifacts.length !== 1) throw new Error("standing_publication_artifact_missing");
    preview.publication.artifactId = artifacts[0].id;
    const commonDeclaration = { pr, candidate, origin, apiOrigin: selected.origin, graphqlUrl: `${selected.origin}/graphql`,
      tenant: z.string().parse(p.tenant), userId: z.string().parse(p.userId), approvalReference: `standing-policy:${p.policyId}:${await planningDigest(p)}`, previewRunId: published.id };
    const declaration = selected.kind === "api-pr"
      ? { ...commonDeclaration, schemaVersion: 3 as const, fixtureProfile: p.schemaVersion === 1 ? p.fixtureProfile : p.apiPrFixtureProfile, apiPr: selected.apiPr, apiCandidate: servedCommit }
      : { ...commonDeclaration, schemaVersion: 4 as const, fixtureProfile: p.schemaVersion === 2 ? p.defaultBackend.fixtureProfile : "shared-dev-next-existing-records/v1",
        backend: { kind: "dev-next", deployment: devNextDeploymentSchema.omit({ observedAt: true }).parse((observation as { deployment: unknown }).deployment) } };
    const authorization = standingAuthorizationSchema.parse({ kind: "standing-policy", schemaVersion: p.schemaVersion, policyId: p.policyId, policyDigest: await planningDigest(p), declaration });
    const environment = { origin, deploymentId: `records:${await planningDigest(preview)}`, services: [
      { service: "web", repository: RECORDS_REPOSITORY, revision: htmlDigest, servedCommit: candidate, source: "candidate" as const },
      { service: "api", repository: "synclyus/api", revision: apiRevision, servedCommit, source: "compatible-baseline" as const }
    ], fixtures: [{ id: "records-preview-api-crud", version: "v1" }, ...(selected.kind === "dev-next" ? [{ id: "shared-dev-next-existing-records", version: "v1" }] : [])] };
    // One standing-job runner binding per suite the reviewed main policy observes, in policy order. The job
    // is the one the runner commit's manifest declares (registered-suites, or records-preview before the rename).
    const deliveryPolicy = { scope: p.scope, revision, pilotVerified: true, fullBaselineStatus: "verified" as const, changedServiceIds: ["web"],
      runners: recordsRunnerBindings([...p.observationSuiteIds], job),
      compatibility: [{ service: "api", revision: apiRevision, evidenceDigest: await planningDigest(preview.api) }] };
    if (!baseline || (baseline.status === "completed" && baseline.conclusion !== "success")) throw new AutomaticPrEvidenceError("baseline_missing_or_failed");
    if (baseline.status !== "completed") return null;
    return { environment, policy: deliveryPolicy, authorization };
  }
  async function verify(request: SuiteCiRequest, requireRemaining = false) {
    const { requestId, ...body } = suiteCiRequestSchema.parse(request);
    if (requestId !== await suiteCiRequestId(body) || request.attempt !== 1) throw new Error("standing_request_binding");
    const value = await preview(request.pullRequestNumber, request.identity.candidate.headCommit, request.trustedAdapterRevision, requireRemaining);
    if (!value) throw new Error("standing_preview_not_ready");
    await equal(request.environment, value.environment);
    const observed: string[] = value.policy.runners.map(r => r.suiteId);
    await equal(request.identity.scope, value.policy.scope); await equal(request.suiteIds, observed);
    if (request.deliveryPolicyDigest !== await planningDigest(value.policy) || !request.selectedSuiteIds.includes("syncly-smoke") || request.selectedSuiteIds.some(id=>!observed.includes(id)) || new Set(request.selectedSuiteIds).size !== request.selectedSuiteIds.length) throw new Error("standing_policy_or_selection_changed");
    return value;
  }
  const provider = {
    /** Runs one evaluation pass with its own shared evidence reads (see `shared`). */
    pass: <T>(evaluate: () => Promise<T>) => passReads.run({ evidence: new Map(), inFlight: new Map() }, evaluate),
    // A signed workflow_run delivery already carries the run, so a wake needs no GitHub read
    // (a rate-limited read used to drop the wake, leaving dispatch to the cron rotation).
    workflowReference: async (runId: number, delivered?: unknown) => {
      const r = runSchema.parse(delivered ?? await actions({kind:"run",runId},signal()));
      if (r.id!==runId || r.repository.id!==341532874 || r.repository.full_name.toLowerCase()!==RECORDS_REPOSITORY) return null;
      if (r.path===".github/workflows/pr-build-main.yml" && r.event==="pull_request" && r.pull_requests?.length===1) return {pullRequestNumber:r.pull_requests[0].number};
      if (r.path===RECORDS_WORKFLOW && r.event==="workflow_dispatch" && r.head_branch==="main") {
        const match=/^Records request ([a-f0-9]{64})$/.exec(r.display_title);return match?{requestId:match[1]}:null;
      }
      if (r.path!==".github/workflows/pr-preview-deploy.yml" || !["pull_request_target","issue_comment","workflow_dispatch"].includes(r.event)) return null;
      const match=/^SPA preview (automatic|request|refresh) PR ([1-9][0-9]*)$/.exec(r.display_title);
      if (!match || (match[1]==="automatic"&&r.event!=="pull_request_target") || (r.event!=="pull_request_target"&&r.head_branch!=="main")) return null;
      return {pullRequestNumber:Number(match[2])};
    },
    current, preview, selection, readSelection: selection,
    listOpenPrs: async (page: number) => z.array(automaticPrSnapshotSchema).max(25).parse(await actions({ kind: "open-prs", page }, signal())),
    executionState: async (request: SuiteCiRequest) => {
      const policyRead = policy(); policyRead.catch(() => {});
      const matches = (await runs()).filter(r=>r.display_title === recordsRunTitle(request.requestId));
      if (!matches.length) return { state: "pending" as const, failed: false };
      if (matches.length !== 1) return { state: "completed" as const, failed: true };
      const r=matches[0],p=await policyRead;
      const invalid = r.path!==RECORDS_WORKFLOW || r.event!=="workflow_dispatch" || r.head_sha!==request.trustedAdapterRevision || r.head_branch!=="main" || r.repository.id!==p.repositoryId || r.run_attempt!==1 || [r.actor,r.triggering_actor].some(a=>a.id!==p.dispatcher!.id || a.login!==p.dispatcher!.login || a.type!==p.dispatcher!.type);
      return { state: invalid || r.status==="completed" ? "completed" as const : "pending" as const, failed: invalid || (r.status==="completed" && r.conclusion!=="success") };
    },
    async publish(pr: number, candidate: string, policyDigest: string, state: "pending" | "passed" | "failed", request?: SuiteCiRequest, reason?: AutomaticPrFailure, detail?: AutomaticPrCheckDetail) {
      if (state === "passed") firstHand();
      const policyRead = policy();
      await current(pr, candidate, policyRead);
      if (await planningDigest(await policyRead) !== policyDigest) throw new Error("standing_policy_changed");
      if (isNoSuitesNeededPass(state, request, detail)) await verifyNoRuntimeChange(candidate, policyRead);
      else if (state === "passed") {
        if (!request) throw new Error("standing_receipt_required");
        await verify(request);
        const json = await provider.transport.readResult(request);
        if (!json) throw new Error("standing_result_required");
        const result = suiteCiResultSchema.parse(JSON.parse(json));
        await equal(result.before, request.environment); await equal(result.after, request.environment);
        if (request.selectedSuiteIds.some(id=>!result.outcomes.some(o=>o.suiteId===id && o.status==="passed" && o.tests>0 && o.skipped===0)) || result.outcomes.some(o=>o.status!=="passed")) throw new Error("standing_selected_pass_required");
      }
      await actions(suiteCheckRequest({ pr, candidate, policyDigest, state, request, reason, detail, reportUrl: options.reportUrl?.(pr, candidate) }), operationSignal({kind:"suite-check",state}));
    },
    /** Display links only: the newest snc-spa run per dispatch title. Trust checks stay in readResult. */
    async recordsRuns(requestIds: string[]): Promise<Map<string, NonNullable<AutomaticCheckRequest["run"]>>> {
      return latestRunsByTitle(await runs(), requestIds, recordsRunTitle, r => r.path === RECORDS_WORKFLOW && r.repository.full_name.toLowerCase() === RECORDS_REPOSITORY,
        r => `https://github.com/SynclyUS/snc-spa/actions/runs/${r.id}`);
    },
    async readPolicy() { const [policy, runnerCommit] = await settled<[unknown, string]>([loadPolicy(), main()]); return { policy, runnerCommit }; },
    /** The reviewed main policy's observation inventory: the original three or every promoted suite. */
    async observedSuiteIds(): Promise<readonly string[]> { return (await loadPolicy()).observationSuiteIds; },
    readPr: (pr: number) => actions({ kind: "pr", pr }, signal()),
    async attest(request: SuiteCiRequest) { await verify(request); return verifiedAttestation(request, now()); },
    transport: {
      dispatch: async (request: SuiteCiRequest, callerSignal: AbortSignal) => { firstHand(); const value = await verify(request, true); callerSignal.throwIfAborted(); await actions({ kind: "dispatch-standing", request, authorization: value.authorization }, AbortSignal.any([callerSignal, operationSignal({kind:"dispatch-standing"})])); },
      readResult: async (request: SuiteCiRequest) => {
        const policyRead = policy(); policyRead.catch(() => {});
        const matches = (await runs()).filter(r=>r.display_title === recordsRunTitle(request.requestId));
        if (!matches.length) return null;
        if (matches.length !== 1) throw new Error("standing_duplicate_remote_runs");
        const r = matches[0], p = await policyRead;
        if (r.path !== RECORDS_WORKFLOW || r.event !== "workflow_dispatch" || r.head_branch !== "main" || r.head_sha !== request.trustedAdapterRevision || r.run_attempt !== 1 || r.repository.id !== p.repositoryId || r.repository.full_name.toLowerCase() !== RECORDS_REPOSITORY || [r.actor,r.triggering_actor].some(a=>a.id!==p.dispatcher!.id || a.login!==p.dispatcher!.login || a.type!==p.dispatcher!.type)) throw new Error("standing_untrusted_run");
        if (r.status !== "completed") return null;
        const envelope = z.object({ schemaVersion: z.literal(1), authorization: standingAuthorizationSchema, request: suiteCiRequestSchema, result: suiteCiResultSchema, fixtures: sharedFixtureEnvelopeSchema.optional() }).strict().parse(await artifact(r.id, `records-ci-${request.requestId}`));
        await equal(envelope.request, request); const value = await verify(request); await equal(envelope.authorization, value.authorization);
        const result = envelope.result;
        if (value.authorization.declaration.schemaVersion === 4 && result.outcomes.every(o=>o.status === "passed")) {
          requireReadonlySharedFixtureCleanup(envelope.fixtures, value.authorization.declaration, request.selectedSuiteIds);
        }
        if (result.runId !== String(r.id) || result.runAttempt !== r.run_attempt || result.requestId !== request.requestId || result.attempt !== request.attempt || result.artifactUrl !== `https://github.com/SynclyUS/snc-spa/actions/runs/${r.id}/attempts/${r.run_attempt}` || (r.conclusion !== "success" && result.outcomes.every(o=>o.status === "passed"))) throw new Error("standing_result_binding");
        return JSON.stringify(result);
      }
    }
  };
  return provider;
}
