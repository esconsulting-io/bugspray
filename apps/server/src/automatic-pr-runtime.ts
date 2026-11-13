import { z } from "zod";
import type { BugsprayBindings } from "./cloudflare-storage.js";
import { createD1SuiteRegistryStore } from "./suite-registry-d1.js";
import { createAutomaticPrFlow } from "./automatic-pr.js";
import { readAutomaticCheck } from "./automatic-check-read.js";
import { createAutomaticRecordsProvider } from "./automatic-pr-records.js";
import { workerRecordsActions } from "./records-pilot-provider.js";
import { githubRepositoryTarget } from "./github-app.js";
import { workerCandidateInventoryImports, workerSuiteDiscovery, workerSuitePlanningCoordinator } from "./suite-inventory-provider.js";
import { RECORDS_SUITES, RECORDS_WORKFLOW, RECORDS_WORKFLOW_JOBS } from "../../shared/records-pilot.js";
import { registryScopeSchema, type SuiteInventory } from "../../shared/suite-registry.js";
import { createSuiteRegistry } from "./suite-registry.js";
import { planSuitesWithModel } from "./suite-planning-model.js";
import { createWorkersAiSuiteSampler } from "./suite-planning-workers-ai-host.js";
import { suitePlanningIdentity, planningDigest } from "./suite-planning.js";
import { automaticPrActions } from "../../shared/automatic-pr.js";
import type { GitHubWebhookEvent } from "./github-webhook.js";
import { registeredSuiteRunTitle, registeredSuitesPolicySchema, type RegisteredSuitesPolicy } from "../../shared/registered-suites.js";
import { createRegisteredSuitesProvider, directRegisteredSuiteActions, registeredSuitesInventory, registeredSuiteTarget, type RegisteredSuiteActions } from "./registered-suites.js";
import { repositoryRunUrlPattern } from "./github-suite-actions.js";
import { brokerRequest, readIntegrationBrokerConfig } from "./integration-broker.js";
import { recordsBrokerOperationMs } from "./records-ci-timing.js";
import { githubAppConfig, type GitHubRepositoryRef } from "./github-app.js";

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

/** The tenant manifest's registered-suites policy, or null for the Syncly standing-policy path. An invalid policy disables the flow. */
export function registeredSuitesPolicy(env: BugsprayBindings): RegisteredSuitesPolicy | null | undefined {
  if (!env.BUGSPRAY_AUTOMATIC_PR_POLICY) return null;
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

async function runtime(env: BugsprayBindings) { return (await runtimeContext(env))?.flow ?? null; }
async function runtimeContext(env: BugsprayBindings) {
  if (env.BUGSPRAY_AUTOMATIC_PR_ENABLED !== "1") return null;
  const store = createD1SuiteRegistryStore(env.DB), config = await workerSuiteDiscovery(env).configuration();
  const connection = githubRepositoryTarget((await store.all("SELECT github_installation_id,github_repository_id,github_repository FROM settings WHERE id=1", []))[0] ?? {});
  if (!connection || !config.productId) return null;
  if (config.repositoryId !== undefined && (config.repositoryId !== connection.repository.id || config.installationId !== connection.installationId || config.repository?.toLowerCase() !== connection.repository.fullName.toLowerCase())) return null;
  const scope = registryScopeSchema.parse({ workspaceId: config.workspaceId, repository: connection.repository.fullName, productId: config.productId });
  // Only a tenant on bugspray.io gets a Details link; the broker rejects any other origin.
  const origin = /^https:\/\/[a-z0-9-]{1,63}\.bugspray\.io$/.test(env.QA_SUITE_PUBLIC_URL ?? "") ? env.QA_SUITE_PUBLIC_URL : undefined;
  const reportUrl = origin ? (pr: number, candidate: string) => `${origin}/automatic-checks/${pr}/${candidate}` : undefined;
  const registered = registeredSuitesPolicy(env);
  if (registered === undefined) return null;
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
    // The projection follows the policy on reviewed main, so plan and policy inventories always agree.
    projection = async () => { const observed = await records.observedSuiteIds(); return inventory => standingRecordsInventory(inventory, observed); };
  }
  const coordinator = workerSuitePlanningCoordinator(env), registry = createSuiteRegistry(store, { scope, canImport: false });
  const readInventory: typeof registry.read = async binding => { const [inventory, project] = await Promise.all([registry.read(binding), projection()]); return project(inventory); };
  const prepare = async (pr: number, candidate: string) => coordinator.prepare({ pr, candidate, repository: scope.repository }, await projection());
  const planningBlockers = new Map<string,string[]>();
  const flow = createAutomaticPrFlow(store, { ...provider, installationId: connection.installationId, readInventory,
    workflowPr: async (runId, run) => {
      const reference=await provider.workflowReference(runId,run);if(!reference)return null;
      if ("pullRequestNumber" in reference && reference.pullRequestNumber) return reference.pullRequestNumber;
      if (!("requestId" in reference) || !reference.requestId) return null;
      const row=(await store.all("SELECT pull_request_number FROM suite_ci_deliveries WHERE workspace_id=? AND repository=? AND product_id=? AND request_id=?",[scope.workspaceId,scope.repository,scope.productId,reference.requestId]))[0];
      return row?Number(row.pull_request_number):null;
    },
    planningBlockers: (pr,candidate)=>planningBlockers.get(`${pr}:${candidate}`) ?? [],
    plan: async (pr, candidate, allowModel) => {
      await provider.current(pr, candidate);
      // Recover inventory provider outages durably; webhook acceptance alone is not an import receipt.
      await workerCandidateInventoryImports(env).onEvent({ action: "synchronize", installationId: connection.installationId,
        repositoryId: connection.repository.id, repository: scope.repository, pullRequestNumber: pr,
        pullRequestUrl: `https://github.com/${scope.repository}/pull/${pr}`, headSha: candidate,
        trigger: "ignored", reason: null, triggerSource: null, triggeredBy: null }, "pull_request");
      const value = await prepare(pr, candidate);
      if (value.status !== "ready") { planningBlockers.set(`${pr}:${candidate}`,value.blockers); return null; }
      planningBlockers.delete(`${pr}:${candidate}`);
      // Missing binding or explicit opt-in uses deterministic safe fallback, never laptop OAuth.
      const host = allowModel && env.BUGSPRAY_SUITE_HOSTED_AI_ENABLED === "1" && env.AI
        ? createWorkersAiSuiteSampler({ maxCalls: 1, invoke: (model, body, signal) => { signal.throwIfAborted(); return env.AI!.run(model, body); } }) : null;
      const result = await planSuitesWithModel({ input: value.input, policy: value.policy, readInventory,
        readCatalog: async () => { if (!value.input.catalog) throw new Error("catalog_unavailable"); return value.input.catalog; }, sampler: host?.sampler,
        readCurrentIdentity: async () => {
          const current = await prepare(pr, candidate);
          if (current.status !== "ready") throw new Error("current_planning_unavailable");
          await provider.current(pr, candidate);
          return suitePlanningIdentity(current.input, current.policy);
        } });
      return result.plan;
    },
    isCurrent: async (plan, pr) => {
      const value = await prepare(pr, plan.identity.candidate.headCommit);
      return value.status === "ready" && await planningDigest(await suitePlanningIdentity(value.input, value.policy)) === await planningDigest(plan.identity);
    }
  });
  return { store, scope, provider, flow, display };
}
export async function scheduleAutomaticPr(env: BugsprayBindings, event: GitHubWebhookEvent, eventName: string) {
  const triggers: readonly string[] = registeredSuitesPolicy(env)?.allowedEventActions ?? automaticPrActions;
  if (!(eventName === "issue_comment" && event.previewSelectionRequested) && (eventName !== "pull_request" || !triggers.some(action=>action===event.action))) return { status: "not_triggered" };
  const flow = await runtime(env);
  const result = flow ? await flow.onEvent(event, eventName) : { status: "disabled" };
  // Durable queue wakeup starts planning independently of the frontend preview workflow.
  // If send fails, webhook retry and scheduled reconciliation recover the already stored work.
  if (result.status === "scheduled") await env.REPRO_QUEUE.send({ kind: "automatic-pr", tenantId: env.BUGSPRAY_TENANT_ID, pullRequestNumber: event.pullRequestNumber });
  return result;
}
export async function reconcileAutomaticPrs(env: BugsprayBindings, targetPr?: number) {
  const flow = await runtime(env); return flow ? flow.reconcile(targetPr) : "done";
}

/** Scope comes from tenant settings, never the request. */
export async function readAutomaticPrCheck(env: BugsprayBindings, pr: number, candidate: string) {
  const context = await runtimeContext(env); if (!context) return null;
  return readAutomaticCheck({ store: context.store, scope: context.scope, pr, candidate, report: () => context.flow.report(pr), runs: context.provider.recordsRuns, display: context.display });
}

export async function readAutomaticPrCi(env: BugsprayBindings, pr: number) {
  const flow = await runtime(env); return flow ? flow.report(pr) : null;
}

export async function scheduleAutomaticWorkflow(env: BugsprayBindings, raw: unknown) {
  const payload=z.object({action:z.string(),installation:z.object({id:z.number().int().positive()}),repository:z.object({id:z.number().int().positive(),full_name:z.string()}),workflow_run:z.looseObject({id:z.number().int().positive()})}).parse(raw);
  if (payload.action!=="completed") return {status:"not_triggered"};
  const flow=await runtime(env);if(!flow)return {status:"disabled"};
  const result=await flow.onWorkflow({installationId:payload.installation.id,repositoryId:payload.repository.id,repository:payload.repository.full_name,runId:payload.workflow_run.id,run:payload.workflow_run});
  if (result.status==="scheduled"&&"pullRequestNumber" in result) await env.REPRO_QUEUE.send({kind:"automatic-pr",tenantId:env.BUGSPRAY_TENANT_ID,pullRequestNumber:result.pullRequestNumber});
  return result;
}
