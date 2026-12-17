import { registeredPreflightKey, suiteKeySchema, suitePreflightSchema, type SuitePreflight } from "./registered-preflight.js";
import type { createPreflightReceipts } from "./preflight-receipts.js";
import { z } from "zod";
import { automaticPrSnapshotSchema } from "../../shared/automatic-pr.js";
import { registeredSuiteArtifact, registeredSuiteRunTitle, registeredSuiteRunUrl, registeredSuitesPolicySchema, type RegisteredSuitesPolicy } from "../../shared/registered-suites.js";
import { RUNNER_LOCAL_ORIGIN, suiteCiRequestSchema, suiteCiResultSchema, type SuiteCiEnvironment, type SuiteCiRequest, type SuiteCiResult } from "../../shared/suite-ci.js";
import type { SuiteInventory } from "../../shared/suite-registry.js";
import type { AutomaticCheckRequest } from "../../shared/automatic-check.js";
import type { GitHubAppConfig } from "./github-app.js";
import type { AutomaticPrCheckDetail, AutomaticPrFailure } from "./automatic-pr-evidence.js";
import { actionsId as id, concludeSupersededSuiteCheck, equal, githubRepositoryClient, latestRunsByTitle, publishSuiteCheck, repositoryReadOperations, suiteCheckRequest, verifiedAttestation, suiteCheckOperationSchema, suiteCheckPermissions, SUITE_RETIRE_CAUSES, type SuiteRetireCause } from "./github-suite-actions.js";
import { ResponseReadLimitError } from "./github-actions-artifact.js";
import { recordsBrokerOperationMs } from "./records-ci-timing.js";
import { createPassReads } from "./pass-reads.js";
import { planningDigest } from "./suite-planning.js";
import { suiteCiRequestId } from "./suite-ci.js";

/** The one repository, workflow and ref a tenant may drive. The broker takes it from its own manifest. */
export type RegisteredSuiteTarget = { repositoryId: number; repository: string; workflow: string; ref: string };
const sha = z.string().regex(/^[a-f0-9]{40}$/);
export function registeredSuiteOperationSchema(target: RegisteredSuiteTarget) {
  return z.discriminatedUnion("kind", [
    ...repositoryReadOperations,
    z.strictObject({ kind: z.literal("registered-preflight-key"), request: suiteCiRequestSchema }),
    z.strictObject({ kind: z.literal("publish-registered-preflight"), request: suiteCiRequestSchema,
      policyDigest: z.string().regex(/^[a-f0-9]{64}$/), receipt: suitePreflightSchema }),
    z.object({ kind: z.literal("runs") }).strict(),
    z.object({ kind: z.literal("run"), runId: id }).strict(),
    z.object({ kind: z.literal("artifacts"), runId: id }).strict(),
    z.object({ kind: z.literal("artifact"), runId: id, artifactId: id, file: z.literal("result.json") }).strict(),
    z.object({ kind: z.literal("compare"), base: sha, head: sha }).strict(),
    // Ends work Bugspray no longer needs: concludes the check neutral (not for runner_changed) and cancels the request's
    // run. The broker re-reads GitHub first and refuses unless the pull request or runner really moved on.
    z.object({ kind: z.literal("retire-registered"), pr: id, candidate: sha, policyDigest: z.string().regex(/^[a-f0-9]{64}$/), cause: z.enum(SUITE_RETIRE_CAUSES),
      request: suiteCiRequestSchema.optional(), runnerPaths: z.array(z.string().min(1).max(200).regex(/^[A-Za-z0-9._-][A-Za-z0-9._/-]*$/)).max(20).optional() }).strict(),
    z.object({ kind: z.literal("dispatch-registered"), request: suiteCiRequestSchema, authorization: z.object({ kind: z.literal("registered-suites"), policyId: z.string().max(120), policyDigest: z.string().regex(/^[a-f0-9]{64}$/) }).strict() }).strict(),
    suiteCheckOperationSchema(target.repository)
  ]);
}
export type RegisteredSuiteOperation = z.infer<ReturnType<typeof registeredSuiteOperationSchema>>;
export type RegisteredSuiteActions = (operation: RegisteredSuiteOperation, signal: AbortSignal) => Promise<unknown>;
const branchOf = (ref: string) => ref.replace(/^refs\/heads\//, "");
const PENDING = "Waiting for the current plan and the registered suite results from the repository's workflow.";
const PASSED = "Every registered suite passed against the exact candidate commit.";

// The workflow, ref and inputs are fixed by the target and the request: this is not a general Actions proxy.
export function directRegisteredSuiteActions(config: GitHubAppConfig, installationId: number, target: RegisteredSuiteTarget): RegisteredSuiteActions {
  const schema = registeredSuiteOperationSchema(target), branch = encodeURIComponent(branchOf(target.ref));
  const workflow = encodeURIComponent(target.workflow.split("/").at(-1)!), runListLimit = 4 * 1024 * 1024;
  return async (raw, signal) => {
    const operation = schema.parse(raw);
    const permissions: Record<string, "read" | "write"> =
      operation.kind === "registered-preflight-key" ? { contents: "read", pull_requests: "read" } :
      operation.kind === "publish-registered-preflight" ? { contents: "read", pull_requests: "read", checks: "write" } :
      operation.kind === "compare" ? { contents: "read" } : operation.kind === "retire-registered" ? { checks: "write", actions: "write" } : suiteCheckPermissions(operation.kind);
    const client = await githubRepositoryClient(config, installationId, { id: target.repositoryId, fullName: target.repository }, permissions, signal);
    switch (operation.kind) {
      case "registered-preflight-key":
      case "publish-registered-preflight": {
        const { request } = operation;
        const key = await registeredPreflightKey(config, installationId, { id: target.repositoryId, fullName: target.repository }, client, request);
        if (operation.kind === "registered-preflight-key") return { key };
        const { receipt, policyDigest } = operation;
        const age = Date.now() - Date.parse(receipt.recordedAt);
        if (!key || receipt.mergedTreeSha !== key.mergedTreeSha || receipt.manifestDigest !== key.manifestDigest ||
            receipt.manifestPath !== key.manifestPath || age < 0 || age > key.maxAgeHours * 3600000) throw new Error("registered_preflight_changed");
        const passed = `Preflight receipt \`${receipt.id}\` by @${receipt.githubLogin} at ${receipt.recordedAt} covered ${request.selectedSuiteIds.join(", ")}.`;
        return publishSuiteCheck(client, config.appId, suiteCheckRequest({ pr: request.pullRequestNumber,
          candidate: request.identity.candidate.headCommit, state: "passed", policyDigest, request }), { pending: PENDING, passed, mergedTree: key.mergedTreeSha });
      }
      case "main": return client.json(`/git/ref/heads/${branch}`);
      case "pr": return client.json(`/pulls/${operation.pr}`);
      case "open-prs": return client.json(`/pulls?state=open&per_page=25&page=${operation.page}&sort=created&direction=asc`);
      case "runs": return client.json(`/actions/workflows/${workflow}/runs?event=workflow_dispatch&branch=${branch}&per_page=100`, runListLimit);
      case "run": return client.json(`/actions/runs/${operation.runId}`);
      case "artifacts": return client.json(`/actions/runs/${operation.runId}/artifacts?per_page=100`);
      case "artifact": return client.artifact(operation.runId, operation.artifactId, operation.file);
      case "dispatch-registered": {
        const request = operation.request;
        if (request.identity.scope.repository !== target.repository.toLowerCase()) throw new Error("registered_dispatch_binding");
        // The same input names as the Syncly runner, so one workflow shape serves both.
        return client.dispatch(target.workflow, branchOf(target.ref), { profile: "bugspray", request_json: JSON.stringify(request), standing_policy_json: JSON.stringify(operation.authorization) });
      }
      case "suite-check": return publishSuiteCheck(client, config.appId, operation, { pending: PENDING, passed: PASSED });
      // A comparison too large to read is reported as such: the caller treats it as a runner change.
      case "compare": return client.json(`/compare/${operation.base}...${operation.head}`, 8 * 1024 * 1024).catch(error => { if (error instanceof ResponseReadLimitError) return { status: "too_large" }; throw error; });
      case "retire-registered": {
        const { cause } = operation;
        const check = cause === "runner_changed" ? "unchanged" : await concludeSupersededSuiteCheck(client, config.appId, { ...operation, cause });
        let run: "cancelled" | "none" = "none";
        const request = operation.request;
        if (request) {
          const runs = runsSchema.parse(await client.json(`/actions/workflows/${workflow}/runs?event=workflow_dispatch&branch=${branch}&per_page=100`, runListLimit)).workflow_runs
            .filter(r => r.display_title === registeredSuiteRunTitle(request.requestId) && r.path === target.workflow && r.event === "workflow_dispatch" && r.repository.id === target.repositoryId);
          for (const r of runs.filter(r => r.status !== "completed")) {
            // 409: the run finished between the list and the cancel. Nothing left to stop.
            const response = await client.read(`/actions/runs/${r.id}/cancel`, { method: "POST" }).catch(error => { if (error instanceof Error && error.message === "records_github_http_409") return null; throw error; });
            await response?.body?.cancel(); if (response) run = "cancelled";
          }
        }
        return { check, run };
      }
    }
  };
}

const runSchema = z.object({ id, path: z.string(), event: z.string(), created_at: z.iso.datetime(), head_sha: z.string(), head_branch: z.string().nullable(), display_title: z.string(),
  status: z.string(), conclusion: z.string().nullable(), run_attempt: id, repository: z.object({ id, full_name: z.string() }),
  actor: z.object({ id, login: z.string(), type: z.string() }), triggering_actor: z.object({ id, login: z.string(), type: z.string() }) });
type Run = z.infer<typeof runSchema>;
const runsSchema = z.object({ workflow_runs: z.array(runSchema).max(100) });
const artifactsSchema = z.object({ artifacts: z.array(z.object({ id, name: z.string(), expired: z.boolean(), size_in_bytes: z.number().int().nonnegative() })).max(100) });
type Dispatcher = { id?: number; login: string; type: "Bot" };

/** Trust shared by tenant and broker: the exact workflow, dispatched once on the runner ref by the App. */
function trustedRun(raw: unknown, target: RegisteredSuiteTarget, request: SuiteCiRequest, dispatcher: Dispatcher | null) {
  const r = runSchema.parse(raw);
  if (r.path !== target.workflow || r.event !== "workflow_dispatch" || r.head_branch !== branchOf(target.ref) || r.head_sha !== request.trustedAdapterRevision ||
      r.run_attempt !== 1 || r.repository.id !== target.repositoryId || r.repository.full_name.toLowerCase() !== target.repository.toLowerCase() ||
      r.display_title !== registeredSuiteRunTitle(request.requestId) ||
      [r.actor, r.triggering_actor].some(a => a.type !== "Bot" || (dispatcher && (a.login !== dispatcher.login || (dispatcher.id !== undefined && a.id !== dispatcher.id))))) throw new Error("standing_untrusted_run");
  return r;
}
async function findRun(actions: RegisteredSuiteActions, request: SuiteCiRequest, signal: AbortSignal) {
  const matches = runsSchema.parse(await actions({ kind: "runs" }, signal)).workflow_runs.filter(r => r.display_title === registeredSuiteRunTitle(request.requestId));
  if (matches.length > 1) throw new Error("standing_duplicate_remote_runs");
  return matches[0] ?? null;
}
const compareSchema = z.object({ status: z.string(), behind_by: z.number().int().optional(),
  files: z.array(z.object({ filename: z.string(), previous_filename: z.string().optional() })).max(300).optional() });
/** Paths on the runner ref that every registered-suites run depends on, beside the policy's own `runner.paths`. */
export const registeredRunnerGuardedPaths = (target: RegisteredSuiteTarget, extra: readonly string[] = []) => [target.workflow, ".github/", ".bugspray/", ...extra];
/**
 * Whether a run dispatched at runner revision `from` still stands when the runner ref is at `to`: `from` is an
 * ancestor of `to` and no commit between them touched a guarded path. The run executed reviewed runner code either
 * way; this only decides whether the newer runner could have tested differently. A comparison GitHub truncates
 * (300 files) or that is too large to read counts as a change. Read failures propagate, so a caller defers rather
 * than restarting work on an outage.
 */
export async function runnerRevisionCompatible(actions: RegisteredSuiteActions, target: RegisteredSuiteTarget, from: string, to: string, extraPaths: readonly string[], signal: AbortSignal) {
  if (from === to) return true;
  const parsed = compareSchema.safeParse(await actions({ kind: "compare", base: from, head: to }, signal));
  if (!parsed.success) return false;
  const value = parsed.data;
  if (value.status !== "ahead" || (value.behind_by ?? 0) !== 0 || !value.files || value.files.length >= 300) return false;
  const guarded = registeredRunnerGuardedPaths(target, extraPaths);
  const hit = (file: string) => guarded.some(g => g.endsWith("/") ? file.startsWith(g) : file === g);
  return !value.files.some(f => hit(f.filename) || (f.previous_filename !== undefined && hit(f.previous_filename)));
}

/** The runner's own `bugspray-ci-<requestId>/result.json`, bound to this run and request. */
async function readUploadedResult(actions: RegisteredSuiteActions, run: Run, request: SuiteCiRequest, target: RegisteredSuiteTarget, signal: AbortSignal) {
  const list = artifactsSchema.parse(await actions({ kind: "artifacts", runId: run.id }, signal)).artifacts.filter(a => a.name === registeredSuiteArtifact(request.requestId) && !a.expired);
  if (!list.length) return null;
  if (list.length !== 1 || list[0].size_in_bytes > 1024 * 1024) throw new Error("standing_artifact_missing_or_ambiguous");
  const text = z.object({ text: z.string().max(768 * 1024) }).parse(await actions({ kind: "artifact", runId: run.id, artifactId: list[0].id, file: "result.json" }, signal)).text;
  const result = suiteCiResultSchema.parse(JSON.parse(text));
  if (result.requestId !== request.requestId || result.attempt !== request.attempt || result.runId !== String(run.id) || result.runAttempt !== run.run_attempt ||
      result.artifactUrl.toLowerCase() !== registeredSuiteRunUrl(target.repository, run.id, run.run_attempt).toLowerCase() ||
      (result.jobUrl !== undefined && !result.jobUrl.toLowerCase().startsWith(`${registeredSuiteRunUrl(target.repository, run.id).toLowerCase()}/job/`)) ||
      (run.conclusion !== "success" && result.outcomes.every(o => o.status === "passed"))) throw new Error("standing_result_binding");
  return result;
}
/** A completed run's result: the uploaded one, or (conclusion mode) its conclusion for every suite. Only `success` can pass. */
async function completedResult(actions: RegisteredSuiteActions, run: Run, request: SuiteCiRequest, target: RegisteredSuiteTarget, mode: RegisteredSuitesPolicy["resultMode"], signal: AbortSignal): Promise<SuiteCiResult> {
  const uploaded = await readUploadedResult(actions, run, request, target, signal);
  if (uploaded) return uploaded;
  if (mode === "artifact") throw new Error("registered_result_missing");
  const passed = run.conclusion === "success";
  return suiteCiResultSchema.parse({ schemaVersion: 1, requestId: request.requestId, attempt: request.attempt, runId: String(run.id), runAttempt: run.run_attempt,
    artifactUrl: registeredSuiteRunUrl(target.repository, run.id, run.run_attempt), before: request.environment, after: request.environment,
    outcomes: request.suiteIds.map(suiteId => ({ suiteId, status: passed ? "passed" : "failed", tests: passed ? 1 : 0, skipped: 0, durationMs: 0,
      detail: passed ? "Workflow run concluded success; it uploaded no result." : `Workflow run concluded ${run.conclusion ?? "without a conclusion"}.` })) });
}

/** Only the automatic runner uses this projection: the policy's suites from the imported inventory. */
export function registeredSuitesInventory(policy: RegisteredSuitesPolicy) {
  return (inventory: SuiteInventory): SuiteInventory => ({ ...inventory, manifest: { ...inventory.manifest, suites: inventory.manifest.suites.filter(s => policy.observationSuiteIds.includes(s.id)) } });
}

export function registeredSuiteTarget(policy: RegisteredSuitesPolicy): RegisteredSuiteTarget {
  return { repositoryId: policy.repositoryId, repository: policy.scope.repository, workflow: policy.runner.workflow, ref: policy.runner.ref };
}

// Read sharing per evaluation pass (see pass-reads.ts): collecting a finished run used to take about two minutes of
// repeated serial broker reads (4 MiB run listings, artifacts, PR, main). Comparisons of two commits never change.
const passReads = createPassReads({ evidence: ["runs", "artifacts", "artifact", "compare"], head: ["main", "pr"], neutral: ["main", "pr", "run", "open-prs"] });
const { firstHand } = passReads;

// Each broker round trip that takes a second or more is logged, so a slow pass can be attributed to its reads.
function timedActions<O extends { kind: string }>(actions: (operation: O, signal: AbortSignal) => Promise<unknown>) {
  return async (operation: O, signal: AbortSignal) => {
    const started = Date.now();
    try { return await actions(operation, signal); }
    finally { const ms = Date.now() - started; if (ms >= 1000) console.log("Automatic PR timing", { event: "broker", kind: operation.kind, ms }); }
  };
}

// Tenant-side provider for any repository: same flow, ledger and check as the Syncly pilot, with the
// candidate checkout as the environment and the repository's own workflow as the runner.
export function createRegisteredSuitesProvider(options: { policy: RegisteredSuitesPolicy; actions: RegisteredSuiteActions; lookup?: ReturnType<typeof createPreflightReceipts>["lookup"]; now?: () => number; signal?: AbortSignal; reportUrl?: (pr: number, candidate: string) => string | undefined }) {
  const policy = registeredSuitesPolicySchema.parse(options.policy), actions = passReads.shared(timedActions(options.actions)) as RegisteredSuiteActions, now = options.now ?? Date.now, target = registeredSuiteTarget(policy);
  const signal = () => AbortSignal.any([AbortSignal.timeout(15000), ...(options.signal ? [options.signal] : [])]);
  const operationSignal = (operation: { kind: string; state?: string }) => AbortSignal.any([AbortSignal.timeout(recordsBrokerOperationMs(operation)), ...(options.signal ? [options.signal] : [])]);
  async function main() { return z.object({ object: z.object({ sha }) }).parse(await actions({ kind: "main" }, signal())).object.sha; }
  const runnerCompatible = (from: string, to: string) => runnerRevisionCompatible(actions, target, from, to, policy.runner.paths ?? [], signal());
  async function current(pr: number, candidate: string) {
    const v = automaticPrSnapshotSchema.parse(await actions({ kind: "pr", pr }, signal()));
    if (v.number !== pr || v.state !== "open" || v.draft || v.base.ref !== policy.baseBranch || v.base.repo.id !== policy.repositoryId || v.head.repo?.id !== policy.repositoryId || v.head.sha !== candidate) throw new Error("standing_pr_not_current_or_eligible");
  }
  // The workflow starts the candidate on its own runner; it must report this same environment before and after.
  const environment = (candidate: string): SuiteCiEnvironment => ({ origin: RUNNER_LOCAL_ORIGIN, deploymentId: `runner-local:${policy.scope.repository}@${candidate}`,
    services: [{ service: policy.serviceId, repository: policy.scope.repository, revision: candidate, servedCommit: candidate, source: "candidate" }], fixtures: policy.fixtures });
  async function preview(pr: number, candidate: string, revision: string) {
    const [, runnerHead] = await Promise.all([current(pr, candidate), main()]);
    if (!await runnerCompatible(revision, runnerHead)) throw new Error("standing_runner_main_changed");
    const deliveryPolicy = { scope: policy.scope, revision, pilotVerified: true, fullBaselineStatus: "verified" as const, changedServiceIds: [policy.serviceId],
      runners: policy.observationSuiteIds.map(suiteId => ({ suiteId, runner: { provider: "github-actions" as const, workflow: policy.runner.workflow, job: policy.runner.job, suite: suiteId } })), compatibility: [] };
    return { environment: environment(candidate), policy: deliveryPolicy, authorization: { policyId: policy.policyId, policyDigest: await planningDigest(policy) } };
  }
  async function verify(request: SuiteCiRequest) {
    const { requestId, ...body } = suiteCiRequestSchema.parse(request);
    if (requestId !== await suiteCiRequestId(body) || request.attempt !== 1) throw new Error("standing_request_binding");
    const value = await preview(request.pullRequestNumber, request.identity.candidate.headCommit, request.trustedAdapterRevision);
    await equal(request.environment, value.environment); await equal(request.identity.scope, policy.scope); await equal(request.suiteIds, policy.observationSuiteIds);
    if (request.deliveryPolicyDigest !== await planningDigest(value.policy) || policy.mandatorySuiteIds.some(id => !request.selectedSuiteIds.includes(id)) || request.selectedSuiteIds.some(id => !policy.observationSuiteIds.includes(id))) throw new Error("standing_policy_or_selection_changed");
    return value;
  }
  async function readResult(request: SuiteCiRequest) {
    const found = await findRun(actions, request, signal()); if (!found) return null;
    const run = trustedRun(found, target, request, policy.dispatcher);
    if (run.status !== "completed") return null;
    await verify(request);
    return JSON.stringify(await completedResult(actions, run, request, target, policy.resultMode, signal()));
  }
  /** CI success requires a current, trusted, fully passed result for this request. */
  async function requireFullPass(request: SuiteCiRequest | undefined) {
    firstHand();
    const json = request ? await readResult(request) : null;
    const outcomes = json ? suiteCiResultSchema.parse(JSON.parse(json)).outcomes : [];
    if (!request || !json || request.suiteIds.some(id => !outcomes.some(o => o.suiteId === id && o.status === "passed"))) throw new Error("standing_full_pass_required");
  }
  const provider = {
    pass: passReads.pass,
    triggerActions: policy.allowedEventActions,
    async readPolicy() { return { policy, runnerCommit: await main() }; },
    readPr: (pr: number) => actions({ kind: "pr", pr }, signal()),
    current, preview,
    // Report-page links only; trust checks stay in readResult.
    recordsRuns: async (requestIds: string[]): Promise<Map<string, NonNullable<AutomaticCheckRequest["run"]>>> => latestRunsByTitle(runsSchema.parse(await actions({ kind: "runs" }, signal())).workflow_runs,
      requestIds, registeredSuiteRunTitle, r => r.path === policy.runner.workflow && r.repository.id === policy.repositoryId, r => registeredSuiteRunUrl(policy.scope.repository, r.id)),
    workflowReference: async (runId: number) => {
      const r = runSchema.parse(await actions({ kind: "run", runId }, signal()));
      if (r.id !== runId || r.repository.id !== policy.repositoryId || r.path !== policy.runner.workflow || r.event !== "workflow_dispatch") return null;
      const match = /^Bugspray request ([a-f0-9]{64})$/.exec(r.display_title); return match ? { requestId: match[1] } : null;
    },
    listOpenPrs: async (page: number) => z.array(automaticPrSnapshotSchema).max(25).parse(await actions({ kind: "open-prs", page }, signal())),
    executionState: async (request: SuiteCiRequest) => {
      const matches = runsSchema.parse(await actions({ kind: "runs" }, signal())).workflow_runs.filter(r => r.display_title === registeredSuiteRunTitle(request.requestId));
      if (!matches.length) return { state: "pending" as const, failed: false };
      if (matches.length !== 1) return { state: "completed" as const, failed: true };
      try { const r = trustedRun(matches[0], target, request, policy.dispatcher);
        return { state: r.status === "completed" ? "completed" as const : "pending" as const, failed: r.status === "completed" && r.conclusion !== "success" };
      } catch { return { state: "completed" as const, failed: true }; }
    },
    async publish(pr: number, candidate: string, policyDigest: string, state: "pending" | "passed" | "failed", request?: SuiteCiRequest, reason?: AutomaticPrFailure, detail?: AutomaticPrCheckDetail, preflight?: SuitePreflight) {
      await current(pr, candidate);
      if (await planningDigest(policy) !== policyDigest) throw new Error("standing_policy_changed");
      if (state === "passed" && request && preflight) {
        await verify(request);
        const operation = { kind: "publish-registered-preflight" as const, request, policyDigest, receipt: preflight };
        z.strictObject({ accepted: z.literal(true) }).parse(await actions(operation, operationSignal(operation)));
        return;
      }
      if (state === "passed") await requireFullPass(request);
      await actions(suiteCheckRequest({ pr, candidate, policyDigest, state, request, reason, detail, reportUrl: options.reportUrl?.(pr, candidate) }), operationSignal({ kind: "suite-check", state }));
    },
    runnerCompatible,
    /** Best-effort end of work the flow superseded: neutral check (the broker verifies the PR moved on) and run cancel. */
    async retire(pr: number, candidate: string, policyDigest: string, cause: SuiteRetireCause, request?: SuiteCiRequest) {
      await actions({ kind: "retire-registered", pr, candidate, policyDigest, cause, ...(request ? { request } : {}),
        ...(cause === "runner_changed" && policy.runner.paths ? { runnerPaths: policy.runner.paths } : {}) }, operationSignal({ kind: "retire-registered" }));
    },
    async attest(request: SuiteCiRequest) { await verify(request); return verifiedAttestation(request, now()); },
    transport: {
      async preflight(request: SuiteCiRequest, callerSignal: AbortSignal) {
        if (!options.lookup) return null;
        const { key } = z.strictObject({ key: suiteKeySchema.nullable() }).parse(await actions({ kind: "registered-preflight-key", request }, callerSignal));
        if (!key) return null;
        const { mergedTreeSha, manifestDigest } = key;
        const receipt = await options.lookup(policy.scope.repository, { mergedTreeSha, manifestDigest }, request.selectedSuiteIds);
        if (!receipt || receipt.manifestPath !== key.manifestPath ||
            !request.selectedSuiteIds.every(id => receipt.checks.some(c => c.name === id && c.exitCode === 0))) return null;
        const { id, recordedAt, githubUserId, githubLogin, manifestPath } = receipt;
        return suitePreflightSchema.parse({ id, recordedAt, githubUserId, githubLogin, manifestPath, mergedTreeSha, manifestDigest });
      },
      dispatch: async (request: SuiteCiRequest, callerSignal: AbortSignal) => { firstHand(); const value = await verify(request); callerSignal.throwIfAborted();
        await actions({ kind: "dispatch-registered", request, authorization: { kind: "registered-suites", ...value.authorization } }, AbortSignal.any([callerSignal, operationSignal({ kind: "dispatch-registered" })])); },
      readResult
    }
  };
  return provider;
}

// Broker-side checks. The broker has no tenant policy; it holds only the allow-listed target, so it
// re-reads GitHub to bind the request to the current PR head and runner ref before acting.
// A dispatch must name the runner ref's exact head (GitHub runs whatever is there); a result may come from an earlier
// head the runner ref has moved past without touching the runner (runnerRevisionCompatible).
export async function brokerCurrentRequest(actions: RegisteredSuiteActions, target: RegisteredSuiteTarget, request: SuiteCiRequest, signal: AbortSignal, runner: "exact" | "compatible" = "exact") {
  const { requestId, ...body } = suiteCiRequestSchema.parse(request);
  if (requestId !== await suiteCiRequestId(body) || request.identity.scope.repository !== target.repository.toLowerCase()) throw new Error("registered_request_binding");
  const candidate = request.identity.candidate.headCommit;
  const pr = automaticPrSnapshotSchema.parse(await actions({ kind: "pr", pr: request.pullRequestNumber }, signal));
  if (pr.number !== request.pullRequestNumber || pr.state !== "open" || pr.base.repo.id !== target.repositoryId || pr.head.repo?.id !== target.repositoryId || pr.head.sha !== candidate) throw new Error("standing_pr_not_current_or_eligible");
  if (!request.environment.services.some(s => s.source === "candidate" && s.servedCommit === candidate && s.repository === target.repository.toLowerCase())) throw new Error("registered_request_binding");
  const main = z.object({ object: z.object({ sha }) }).parse(await actions({ kind: "main" }, signal)).object.sha;
  if (main !== request.trustedAdapterRevision && (runner === "exact" || !await runnerRevisionCompatible(actions, target, request.trustedAdapterRevision, main, [], signal))) throw new Error("standing_runner_main_changed");
}
export async function brokerDispatchRegistered(actions: RegisteredSuiteActions, target: RegisteredSuiteTarget, operation: Extract<RegisteredSuiteOperation, { kind: "dispatch-registered" }>, signal: AbortSignal) {
  await brokerCurrentRequest(actions, target, operation.request, signal);
  if (await findRun(actions, operation.request, signal)) throw new Error("registered_request_already_dispatched");
  return actions(operation, signal);
}
/** Success is published only with GitHub's own evidence of a successful trusted run for this exact request. */
export async function brokerPublishRegistered(actions: RegisteredSuiteActions, target: RegisteredSuiteTarget, operation: Extract<RegisteredSuiteOperation, { kind: "suite-check" }>, dispatcher: Dispatcher | null, signal: AbortSignal) {
  if (operation.request && (operation.request.pullRequestNumber !== operation.pr || operation.request.identity.candidate.headCommit !== operation.candidate)) throw new Error("registered_request_binding");
  if (operation.state === "passed") {
    const request = operation.request; if (!request) throw new Error("automatic_check_request_required");
    await brokerCurrentRequest(actions, target, request, signal, "compatible");
    const found = await findRun(actions, request, signal); if (!found) throw new Error("standing_result_required");
    const run = trustedRun(found, target, request, dispatcher);
    if (run.status !== "completed" || run.conclusion !== "success") throw new Error("standing_full_pass_required");
    const result = await readUploadedResult(actions, run, request, target, signal);
    if (result && request.suiteIds.some(id => !result.outcomes.some(o => o.suiteId === id && o.status === "passed" && o.tests > 0 && o.skipped === 0))) throw new Error("standing_full_pass_required");
  }
  return actions(operation, signal);
}

/**
 * Retires work only when GitHub shows it is over: the pull request is closed, a draft, or on another head (or, for
 * runner_changed, the runner ref moved past the request's revision in a way that touches the runner). A tenant can
 * therefore never neutralize or cancel the check and run of a live head.
 */
export async function brokerRetireRegistered(actions: RegisteredSuiteActions, target: RegisteredSuiteTarget, operation: Extract<RegisteredSuiteOperation, { kind: "retire-registered" }>, signal: AbortSignal) {
  const request = operation.request;
  if (request) {
    const { requestId, ...body } = suiteCiRequestSchema.parse(request);
    if (requestId !== await suiteCiRequestId(body) || request.pullRequestNumber !== operation.pr || request.identity.candidate.headCommit !== operation.candidate ||
      request.identity.scope.repository !== target.repository.toLowerCase()) throw new Error("registered_request_binding");
  }
  if (operation.cause === "runner_changed") {
    if (!request) throw new Error("registered_request_required");
    const main = z.object({ object: z.object({ sha }) }).parse(await actions({ kind: "main" }, signal)).object.sha;
    if (await runnerRevisionCompatible(actions, target, request.trustedAdapterRevision, main, operation.runnerPaths ?? [], signal)) throw new Error("registered_retire_not_superseded");
  } else {
    const pr = automaticPrSnapshotSchema.parse(await actions({ kind: "pr", pr: operation.pr }, signal));
    if (pr.number !== operation.pr) throw new Error("registered_request_binding");
    if (pr.state === "open" && !pr.draft && pr.head.sha === operation.candidate) throw new Error("registered_retire_not_superseded");
  }
  return actions(operation, signal);
}
