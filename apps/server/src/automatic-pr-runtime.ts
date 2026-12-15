import { z } from "zod";
import type { BugsprayBindings } from "./cloudflare-storage.js";
import { createD1SuiteRegistryStore } from "./suite-registry-d1.js";
import { createAutomaticPrFlow } from "./automatic-pr.js";
import { readAutomaticCheck, recordsCheckDisplay } from "./automatic-check-read.js";
import { createAutomaticRecordsProvider } from "./automatic-pr-records.js";
import { recordsPilotEnabled, workerRecordsActions } from "./records-pilot-provider.js";
import { githubRepositoryTarget } from "./github-app.js";
import { suiteRepositoryBinding, workerCandidateInventoryImports, workerSuiteDiscovery, workerSuitePlanningCoordinator } from "./suite-inventory-provider.js";
import { RECORDS_SUITES, RECORDS_WORKFLOW, RECORDS_WORKFLOW_JOBS } from "../../shared/records-pilot.js";
import { registryScopeSchema, type SuiteInventory } from "../../shared/suite-registry.js";
import { createSuiteRegistry } from "./suite-registry.js";
import { planSuitesWithModel, type SuiteSampler } from "./suite-planning-model.js";
import type { PreparedPlanning } from "../../shared/suite-planning-coordinator.js";
import { createWorkersAiSuiteSampler } from "./suite-planning-workers-ai-host.js";
import { suitePlanningIdentity, planningDigest } from "./suite-planning.js";
import { automaticPrActions } from "../../shared/automatic-pr.js";
import type { GitHubWebhookEvent } from "./github-webhook.js";
import { registeredSuiteRunTitle, registeredSuitesPolicySchema, suiteRepositoriesSchema, type RegisteredSuitesPolicy, type SuiteRepository } from "../../shared/registered-suites.js";
import { createRegisteredSuitesProvider, directRegisteredSuiteActions, registeredSuitesInventory, registeredSuiteTarget, type RegisteredSuiteActions } from "./registered-suites.js";
import { repositoryRunUrlPattern } from "./github-suite-actions.js";
import { brokerRequest, readIntegrationBrokerConfig } from "./integration-broker.js";
import { recordsBrokerOperationMs } from "./records-ci-timing.js";
import { failureCode } from "./automatic-pr-evidence.js";
import { githubAppConfig, type GitHubRepositoryRef } from "./github-app.js";
import { directMergeRiskActions, type MergeRiskActions } from "./merge-risk-github.js";
import { createMergeRiskPublisher, withMergeRisk } from "./merge-risk-runtime.js";
import { createMergeRiskHeads, mergeRiskCoverageWakes } from "./merge-risk-heads.js";
import { workerMergeRiskMergeActions, workerMergeRiskRoute } from "./merge-risk-auto-merge.js";
import { createLinearIssueReader } from "./merge-risk-ticket.js";
import { linearApiUrl, workerLinearAuthorization } from "./worker-linear.js";
import { createAiReviewStore } from "./ai-review-store.js";
import { createAiReviewRunner } from "./ai-review-runtime.js";
import type { WorkersAiReviewInvoker } from "./ai-review.js";

// Only the automatic runner uses this projection: the reviewed main policy's observation inventory decides
// which Records-workflow suites (the standing job, named registered-suites or formerly records-preview, or opt-in
// preview-rehearsal declarations) are observed.
// Keep the original manifest digest and inventory identity so requests still bind to the full import.
export function standingRecordsInventory(inventory: SuiteInventory, observed: readonly string[] = RECORDS_SUITES): SuiteInventory {
  return { ...inventory, manifest: { ...inventory.manifest, suites: inventory.manifest.suites.filter(suite =>
    observed.includes(suite.id) || suite.runner.provider !== "github-actions" ||
    suite.runner.workflow !== RECORDS_WORKFLOW || !RECORDS_WORKFLOW_JOBS.includes(suite.runner.job) ||
    suite.runner.suite !== suite.id) } };
}

/** A registered-suites policy, null for the opted-in Records pilot, or undefined when disabled. */
export function registeredSuitesPolicy(env: Pick<BugsprayBindings, "BUGSPRAY_AUTOMATIC_PR_POLICY" | "BUGSPRAY_ENABLE_RECORDS_PILOT">): RegisteredSuitesPolicy | null | undefined {
  if (env.BUGSPRAY_AUTOMATIC_PR_POLICY === undefined) return recordsPilotEnabled(env) ? null : undefined;
  try { return registeredSuitesPolicySchema.parse(JSON.parse(env.BUGSPRAY_AUTOMATIC_PR_POLICY)); }
  catch { console.warn("Automatic PR policy is invalid", { kind: "registered_suites_policy_invalid" }); return undefined; }
}
// Brokered tenants hold no App key: the broker dispatches only its own allow-listed workflow for this tenant.
async function workerRegisteredSuiteActions(env: BugsprayBindings, policy: RegisteredSuitesPolicy, connection: { installationId: number; repository: GitHubRepositoryRef }): Promise<RegisteredSuiteActions | undefined> {
  const target = registeredSuiteTarget(policy);
  if (connection.repository.id !== target.repositoryId || connection.repository.fullName.toLowerCase() !== target.repository) return undefined;
  const broker = await readIntegrationBrokerConfig(env);
  if (broker) return (operation, signal) => {
    signal.throwIfAborted();
    const timeoutMs = recordsBrokerOperationMs(operation);
    return brokerRequest(broker, "/internal/github/suite-actions", env.BUGSPRAY_TENANT_ID,
      { installationId: connection.installationId, repositoryId: connection.repository.id, repository: connection.repository.fullName, operation }, timeoutMs > 15000 ? { signal, timeoutMs } : {});
  };
  const config = githubAppConfig(env); if (!config) return undefined;
  return directRegisteredSuiteActions(config, connection.installationId, target);
}

// The merge-risk check for the same repository the suites check gates. A brokered tenant reaches only the
// broker's merge-risk route, which re-checks that this repository is one its allow-list approves.
function workerMergeRiskActions(env: BugsprayBindings, connection: { installationId: number; repository: GitHubRepositoryRef }): Promise<MergeRiskActions | undefined> {
  return workerMergeRiskRoute(env, connection, "/internal/github/merge-risk", directMergeRiskActions);
}
/**
 * The Workers AI transport for the AI review, as suite planning uses it; undefined without an `AI` binding,
 * which the review then reports as "not reviewed: AI unavailable". The review provider races the call
 * against its own abort signal.
 */
function workerAiReviewInvoke(env: BugsprayBindings): WorkersAiReviewInvoker | undefined {
  const ai = env.AI; if (!ai) return undefined;
  return (model, body, signal) => { signal.throwIfAborted(); return ai.run(model, body); };
}
/**
 * Merge risk for the gated repository, with its AI review: a scored head with a valid planned ticket is
 * queued for review ("ai-review"), and the runner re-scores the head through merge risk when linked.
 */
async function workerMergeRisk(env: BugsprayBindings, store: ReturnType<typeof createD1SuiteRegistryStore>, connection: { installationId: number; repository: GitHubRepositoryRef }, repository: string) {
  try {
    const actions = await workerMergeRiskActions(env, connection); if (!actions) return undefined;
    const reviews = createAiReviewStore(store), repositoryId = connection.repository.id, invoke = workerAiReviewInvoke(env);
    const mergeRisk = createMergeRiskPublisher({ actions, store, repositoryId, repository, autoMerge: await workerMergeRiskMergeActions(env, connection),
      linearReader: createLinearIssueReader({ apiUrl: linearApiUrl(env), authorization: workerLinearAuthorization(env) }),
      // Without Workers AI no review can run: the score stands without it and nothing waits for one.
      ...(invoke ? { aiReviews: reviews,
        requestAiReview: (pr: number, candidate: string) => env.REPRO_QUEUE.send({ kind: "ai-review", tenantId: env.BUGSPRAY_TENANT_ID, repositoryId, pullRequestNumber: pr, candidate }) } : {}) });
    // The review is part of the one merge risk score: it reads through the merge-risk route and publishes nothing itself.
    const aiReview = createAiReviewRunner({ actions, reviews,
      heads: createMergeRiskHeads(store, repository), store, repository, invoke,
      rescore: (pr, candidate) => mergeRisk.rescoreAiReview(pr, candidate) });
    return { mergeRisk, aiReview };
  } catch (error) {
    console.warn("Merge risk check disabled for this pass", { kind: "merge_risk_setup_failed", cause: failureCode(error) });
    return undefined;
  }
}

/**
 * Each prepare reads the PR's evidence through the broker, the inventory and the catalog (about 26s on agentflow).
 * Dispatch re-verifies a plan through `isCurrent` moments after the planner prepared it; reusing a prepare from the
 * last minute spares a second full read. The memory lives in one runtime context, so one wake or sweep, never across them. The PR head itself is still re-read at dispatch (`active` -> `current`), so
 * a new push is never missed; only PR text edits inside that minute wait for collection's own re-verification.
 */
export const PREPARE_REUSE_MS = 60_000;
export function rememberedPrepares(prepare: (pr: number, candidate: string) => Promise<PreparedPlanning>, now: () => number = Date.now) {
  const recent = new Map<string, { at: number; value: PreparedPlanning }>();
  const fresh = async (pr: number, candidate: string) => {
    const at = now(), value = await prepare(pr, candidate);
    recent.set(`${pr}:${candidate}`, { at, value });
    return value;
  };
  return { fresh, recent: async (pr: number, candidate: string) => {
    const hit = recent.get(`${pr}:${candidate}`);
    return hit && hit.value.status === "ready" && now() - hit.at < PREPARE_REUSE_MS ? hit.value : fresh(pr, candidate);
  } };
}

/**
 * The automatic flow's planner. Recovers inventory provider outages durably (webhook acceptance alone is not an
 * import receipt), prepares the planning input once, and samples the model only when allowed. The identity
 * re-reads around sampling (each a full prepare: the PR's evidence through the broker, inventory, catalog) only
 * guard the model's wait; with no sampling they would re-read what was collected moments earlier, so the plan is
 * bound to that one prepare. Dispatch re-verifies it through `isCurrent`.
 */
export function automaticPlanner(deps: {
  current(pr: number, candidate: string): Promise<void>;
  importInventory(pr: number, candidate: string): Promise<unknown>;
  prepare(pr: number, candidate: string): Promise<PreparedPlanning>;
  readInventory: Parameters<typeof planSuitesWithModel>[0]["readInventory"];
  sampler(): SuiteSampler | undefined;
  planningBlockers: Map<string, string[]>;
  now?: () => number;
}) {
  const now = deps.now ?? Date.now;
  return async (pr: number, candidate: string, allowModel: boolean) => {
    const started = now();
    await deps.current(pr, candidate);
    await deps.importInventory(pr, candidate);
    const value = await deps.prepare(pr, candidate), preparedMs = now() - started;
    if (value.status !== "ready") { deps.planningBlockers.set(`${pr}:${candidate}`, value.blockers); return null; }
    deps.planningBlockers.delete(`${pr}:${candidate}`);
    const sampler = allowModel ? deps.sampler() : undefined;
    const prepared = await suitePlanningIdentity(value.input, value.policy);
    const result = await planSuitesWithModel({ input: value.input, policy: value.policy, readInventory: deps.readInventory,
      readCatalog: async () => { if (!value.input.catalog) throw new Error("catalog_unavailable"); return value.input.catalog; }, sampler,
      readCurrentIdentity: sampler ? async () => {
        const current = await deps.prepare(pr, candidate);
        if (current.status !== "ready") throw new Error("current_planning_unavailable");
        await deps.current(pr, candidate);
        return suitePlanningIdentity(current.input, current.policy);
      } : async () => prepared });
    console.log("Automatic PR timing", { event: "planned", pr, candidate, model: Boolean(sampler), preparedMs, planMs: now() - started });
    return result.plan;
  };
}

/** The manifest's further repositories. An invalid list gates none of them; the Settings repository is unaffected. */
export function suiteRepositories(env: Pick<BugsprayBindings, "BUGSPRAY_SUITE_REPOSITORIES">): SuiteRepository[] {
  if (!env.BUGSPRAY_SUITE_REPOSITORIES) return [];
  try { return suiteRepositoriesSchema.parse(JSON.parse(env.BUGSPRAY_SUITE_REPOSITORIES)); }
  catch { console.warn("Suite repositories are invalid", { kind: "suite_repositories_invalid" }); return []; }
}

async function runtime(env: BugsprayBindings) { return (await runtimeContext(env))?.flow ?? null; }
/** Every gated repository: the Settings one, then each manifest repository. */
async function runtimeContexts(env: BugsprayBindings) {
  if (env.BUGSPRAY_AUTOMATIC_PR_ENABLED !== "1") return [];
  const contexts = await Promise.all([runtimeContext(env), ...suiteRepositories(env).map(repository => runtimeContext(env, repository))]);
  return contexts.filter(context => context !== null);
}
/** The context that owns a delivery's repository; anything else stays with the Settings repository, whose flow ignores it. */
async function repositoryContext(env: BugsprayBindings, repositoryId: number) {
  const repository = suiteRepositories(env).find(r => r.automaticPrPolicy.repositoryId === repositoryId);
  return runtimeContext(env, repository);
}
async function runtimeContext(env: BugsprayBindings, repository?: SuiteRepository) {
  if (env.BUGSPRAY_AUTOMATIC_PR_ENABLED !== "1") return null;
  const registered = repository ? repository.automaticPrPolicy : registeredSuitesPolicy(env);
  if (registered === undefined) return null;
  const binding = repository ? suiteRepositoryBinding(env, repository) : undefined;
  const store = createD1SuiteRegistryStore(env.DB), config = binding?.config ?? await workerSuiteDiscovery(env).configuration();
  const connection = binding ? await binding.connection()
    : githubRepositoryTarget((await store.all("SELECT github_installation_id,github_repository_id,github_repository FROM settings WHERE id=1", []))[0] ?? {});
  if (!connection || !config.productId) return null;
  if (config.repositoryId !== undefined && (config.repositoryId !== connection.repository.id || config.installationId !== connection.installationId || config.repository?.toLowerCase() !== connection.repository.fullName.toLowerCase())) return null;
  const scope = registryScopeSchema.parse({ workspaceId: config.workspaceId, repository: connection.repository.fullName, productId: config.productId });
  // Only a tenant on bugspray.io gets a Details link; the broker rejects any other origin.
  const origin = /^https:\/\/[a-z0-9-]{1,63}\.bugspray\.io$/.test(env.QA_SUITE_PUBLIC_URL ?? "") ? env.QA_SUITE_PUBLIC_URL : undefined;
  const reportUrl = origin ? (pr: number, candidate: string) => `${origin}/automatic-checks/${pr}/${candidate}` : undefined;
  let provider: ReturnType<typeof createAutomaticRecordsProvider> | ReturnType<typeof createRegisteredSuitesProvider>, projection: () => Promise<(inventory: SuiteInventory) => SuiteInventory>;
  let display: Parameters<typeof readAutomaticCheck>[0]["display"];
  if (registered) {
    // The reviewed policy must name the repository and product selected in this tenant's Settings.
    if (registered.scope.workspaceId !== scope.workspaceId || registered.scope.repository !== scope.repository || registered.scope.productId !== scope.productId) {
      console.warn("Automatic PR policy does not match the selected repository", { kind: "registered_suites_scope_mismatch" }); return null;
    }
    const actions = await workerRegisteredSuiteActions(env, registered, connection); if (!actions) return null;
    provider = createRegisteredSuitesProvider({ policy: registered, actions, reportUrl }); const project = registeredSuitesInventory(registered); projection = async () => project;
    const runUrl = repositoryRunUrlPattern(registered.scope.repository);
    display = { runTitle: registeredSuiteRunTitle, runUrl: url => url && runUrl.test(url) ? url : null,
      workflowUrl: `https://github.com/${registered.scope.repository}/actions/workflows/${registered.runner.workflow.split("/").at(-1)}`, workflowName: registered.runner.workflow.split("/").at(-1)! };
  } else {
    const actions = await workerRecordsActions(env, scope, connection); if (!actions) return null;
    const records = createAutomaticRecordsProvider({ actions, reportUrl }); provider = records;
    display = recordsCheckDisplay;
    // The projection follows the policy on reviewed main, so plan and policy inventories always agree.
    projection = async () => { const observed = await records.observedSuiteIds(); return inventory => standingRecordsInventory(inventory, observed); };
  }
  const coordinator = workerSuitePlanningCoordinator(env, binding), registry = createSuiteRegistry(store, { scope, canImport: false });
  const readInventory: typeof registry.read = async binding => { const [inventory, project] = await Promise.all([registry.read(binding), projection()]); return project(inventory); };
  const prepares = rememberedPrepares(async (pr: number, candidate: string) => coordinator.prepare({ pr, candidate, repository: scope.repository }, await projection()));
  const prepare = prepares.fresh;
  const planningBlockers = new Map<string,string[]>();
  // "Bugspray / merge risk" follows every successful suites publication, for both providers. It is best-effort:
  // it never changes what the suites check publishes, and a failed suites publication is not followed.
  const { mergeRisk, aiReview } = await workerMergeRisk(env, store, connection, scope.repository) ?? {};
  // Merge risk follows each suites publication after the flow call returns, so its GitHub reads no longer hold
  // the suites lease (a wake arriving meanwhile found the PR busy and could be dropped).
  const followUps: Array<() => Promise<void>> = [];
  const publish = withMergeRisk(provider.publish, mergeRisk, followUp => { followUps.push(followUp); });
  const flushFollowUps = async () => { while (followUps.length) await followUps.shift()!(); };
  const flow = createAutomaticPrFlow(store, { ...provider, publish, installationId: connection.installationId, readInventory,
    // Work that must restart (the runner changed) is woken shortly, not left for the next sweep.
    wake: async (pr: number) => { await env.REPRO_QUEUE.send({ kind: "automatic-pr", tenantId: env.BUGSPRAY_TENANT_ID, pullRequestNumber: pr, repositoryId: connection.repository.id }, { delaySeconds: 5 }); },
    // The full sweep also revisits merge-risk decisions: late overrides and retryable merge failures.
    ...(mergeRisk ? { afterSweep: () => mergeRisk.sweep() } : {}),
    workflowPr: async (runId, run) => {
      const reference=await provider.workflowReference(runId,run);if(!reference)return null;
      if ("pullRequestNumber" in reference && reference.pullRequestNumber) return reference.pullRequestNumber;
      if (!("requestId" in reference) || !reference.requestId) return null;
      const row=(await store.all("SELECT pull_request_number FROM suite_ci_deliveries WHERE workspace_id=? AND repository=? AND product_id=? AND request_id=?",[scope.workspaceId,scope.repository,scope.productId,reference.requestId]))[0];
      return row?Number(row.pull_request_number):null;
    },
    planningBlockers: (pr,candidate)=>planningBlockers.get(`${pr}:${candidate}`) ?? [],
    plan: automaticPlanner({ current: provider.current, readInventory, planningBlockers,
      importInventory: (pr, candidate) => workerCandidateInventoryImports(env, binding).onEvent({ action: "synchronize", installationId: connection.installationId,
        repositoryId: connection.repository.id, repository: scope.repository, pullRequestNumber: pr,
        pullRequestUrl: `https://github.com/${scope.repository}/pull/${pr}`, headSha: candidate,
        trigger: "ignored", reason: null, triggerSource: null, triggeredBy: null }, "pull_request"),
      prepare,
      // Missing binding or explicit opt-in uses deterministic safe fallback, never laptop OAuth.
      sampler: () => env.BUGSPRAY_SUITE_HOSTED_AI_ENABLED === "1" && env.AI
        ? createWorkersAiSuiteSampler({ maxCalls: 1, invoke: (model, body, signal) => { signal.throwIfAborted(); return env.AI!.run(model, body); } }).sampler : undefined }),
    isCurrent: async (plan, pr) => {
      const value = await prepares.recent(pr, plan.identity.candidate.headCommit);
      return value.status === "ready" && await planningDigest(await suitePlanningIdentity(value.input, value.policy)) === await planningDigest(plan.identity);
    }
  });
  for (const method of ["reconcile", "onEvent"] as const) {
    const call = flow[method] as (...args: unknown[]) => Promise<unknown>;
    (flow as Record<string, unknown>)[method] = async (...args: unknown[]) => { try { return await call(...args); } finally { await flushFollowUps(); } };
  }
  return { store, scope, provider, flow, display, mergeRisk, aiReview, repositoryId: connection.repository.id };
}
export async function scheduleAutomaticPr(env: BugsprayBindings, event: GitHubWebhookEvent, eventName: string) {
  const repository = suiteRepositories(env).find(r => r.automaticPrPolicy.repositoryId === event.repositoryId);
  const triggers: readonly string[] = repository?.automaticPrPolicy.allowedEventActions ?? registeredSuitesPolicy(env)?.allowedEventActions ?? automaticPrActions;
  // "closed" also wakes the flow: it ends the PR's in-flight work (neutral check, cancelled run) at once.
  if (!(eventName === "issue_comment" && event.previewSelectionRequested) && (eventName !== "pull_request" || !(event.action === "closed" || triggers.some(action=>action===event.action)))) return { status: "not_triggered" };
  const flow = (await runtimeContext(env, repository))?.flow;
  const result = flow ? await flow.onEvent(event, eventName) : { status: "disabled" };
  // Durable queue wakeup starts planning independently of the frontend preview workflow.
  // If send fails, webhook retry and scheduled reconciliation recover the already stored work.
  if (result.status === "scheduled") await env.REPRO_QUEUE.send({ kind: "automatic-pr", tenantId: env.BUGSPRAY_TENANT_ID, pullRequestNumber: event.pullRequestNumber, repositoryId: event.repositoryId });
  return result;
}
/**
 * One PR when the wake names it; a wake without a repository predates manifest repositories and is the
 * Settings repository's, since PR numbers repeat across repositories. No target sweeps every repository.
 */
export async function reconcileAutomaticPrs(env: BugsprayBindings, targetPr?: number, repositoryId?: number, options: { afterRun?: boolean } = {}) {
  if (targetPr !== undefined) {
    const flow = repositoryId === undefined ? await runtime(env) : (await repositoryContext(env, repositoryId))?.flow;
    return flow ? flow.reconcile(targetPr, options) : "done";
  }
  // One repository's provider outage must not starve the others' sweep; its error still surfaces.
  let status: "done" | "retry" = "done", failure: unknown;
  for (const context of await runtimeContexts(env)) {
    try { if (await context.flow.reconcile() === "retry") status = "retry"; }
    catch (error) { failure ??= error; }
  }
  if (failure) throw failure;
  return status;
}

/** Scope comes from tenant settings and manifest, never the request. A full commit SHA names one repository's work. */
export async function readAutomaticPrCheck(env: BugsprayBindings, pr: number, candidate: string) {
  for (const context of await runtimeContexts(env)) {
    const check = await readAutomaticCheck({ store: context.store, scope: context.scope, pr, candidate, report: () => context.flow.report(pr), runs: context.provider.recordsRuns, display: context.display });
    if (check) return check;
  }
  return null;
}

export async function readAutomaticPrCi(env: BugsprayBindings, pr: number) {
  const flow = await runtime(env); return flow ? flow.report(pr) : null;
}

export async function scheduleAutomaticWorkflow(env: BugsprayBindings, raw: unknown) {
  const payload=z.object({action:z.string(),installation:z.object({id:z.number().int().positive()}),repository:z.object({id:z.number().int().positive(),full_name:z.string()}),workflow_run:z.looseObject({id:z.number().int().positive()})}).parse(raw);
  if (payload.action!=="completed") return {status:"not_triggered"};
  await wakeMergeRiskCoverage(env, raw);
  const flow=(await repositoryContext(env,payload.repository.id))?.flow;if(!flow)return {status:"disabled"};
  const result=await flow.onWorkflow({installationId:payload.installation.id,repositoryId:payload.repository.id,repository:payload.repository.full_name,runId:payload.workflow_run.id,run:payload.workflow_run});
  // afterRun: the run finished, so a pass that still finds the check collecting retries shortly (automatic-pr.ts reconcile).
  if (result.status==="scheduled"&&"pullRequestNumber" in result) await env.REPRO_QUEUE.send({kind:"automatic-pr",tenantId:env.BUGSPRAY_TENANT_ID,pullRequestNumber:result.pullRequestNumber,repositoryId:payload.repository.id,afterRun:true});
  return result;
}

// A completed workflow run may be the CI a merge-risk score was waiting on for coverage. Only heads still
// waiting are queued; the suites wake is unaffected, and a failure here is logged and dropped.
export async function wakeMergeRiskCoverage(env: BugsprayBindings, raw: unknown) {
  if (env.BUGSPRAY_AUTOMATIC_PR_ENABLED !== "1") return;
  try {
    for (const wake of await mergeRiskCoverageWakes(createD1SuiteRegistryStore(env.DB), raw)) {
      await env.REPRO_QUEUE.send({ kind: "merge-risk-coverage", tenantId: env.BUGSPRAY_TENANT_ID, repositoryId: wake.repositoryId, pullRequestNumber: wake.pr, candidate: wake.candidate });
    }
  } catch (error) { console.warn("Merge risk coverage wake unavailable", { kind: "merge_risk_coverage_wake_failed", cause: failureCode(error) }); }
}

/**
 * The queued AI review for one head ("ai-review" message). `failed` asks the queue for a later retry; a
 * thrown error (GitHub or D1 unavailable before anything was recorded) is retried by the consumer too.
 */
export async function runAiReviewForHead(env: BugsprayBindings, repositoryId: number, pr: number, candidate: string) {
  const context = await repositoryContext(env, repositoryId);
  if (!context?.aiReview || context.repositoryId !== repositoryId) return "disabled";
  return context.aiReview.run(pr, candidate);
}

/** The queued coverage re-score for one head, through the same publisher the suites flow uses. */
export async function rescoreMergeRiskCoverage(env: BugsprayBindings, repositoryId: number, pr: number, candidate: string) {
  const context = await repositoryContext(env, repositoryId);
  if (!context?.mergeRisk || context.repositoryId !== repositoryId) return "disabled";
  return context.mergeRisk.rescoreCoverage(pr, candidate);
}
