import { z } from "zod";
import type { BugsprayBindings } from "./cloudflare-storage.js";
import { createD1SuiteRegistryStore } from "./suite-registry-d1.js";
import { createAutomaticPrFlow } from "./automatic-pr.js";
import { readAutomaticCheck } from "./automatic-check-read.js";
import { createAutomaticRecordsProvider } from "./automatic-pr-records.js";
import { workerRecordsActions } from "./records-pilot-provider.js";
import { githubRepositoryTarget } from "./github-app.js";
import { workerCandidateInventoryImports, workerSuiteDiscovery, workerSuitePlanningCoordinator } from "./suite-inventory-provider.js";
import { RECORDS_SUITES, RECORDS_WORKFLOW } from "../../shared/records-pilot.js";
import { registryScopeSchema, type SuiteInventory } from "../../shared/suite-registry.js";
import { createSuiteRegistry } from "./suite-registry.js";
import { planSuitesWithModel } from "./suite-planning-model.js";
import { createWorkersAiSuiteSampler } from "./suite-planning-workers-ai-host.js";
import { suitePlanningIdentity, planningDigest } from "./suite-planning.js";
import { automaticPrActions } from "../../shared/automatic-pr.js";
import type { GitHubWebhookEvent } from "./github-webhook.js";

// Only the automatic runner uses this projection: the reviewed main policy's observation inventory decides
// which Records-workflow suites (records-preview or opt-in preview-rehearsal declarations) are observed.
// Keep the original manifest digest and inventory identity so requests still bind to the full import.
export function standingRecordsInventory(inventory: SuiteInventory, observed: readonly string[] = RECORDS_SUITES): SuiteInventory {
  return { ...inventory, manifest: { ...inventory.manifest, suites: inventory.manifest.suites.filter(suite =>
    observed.includes(suite.id) || suite.runner.provider !== "github-actions" ||
    suite.runner.workflow !== RECORDS_WORKFLOW || !["records-preview", "preview-rehearsal"].includes(suite.runner.job) ||
    suite.runner.suite !== suite.id) } };
}

async function runtime(env: BugsprayBindings) { return (await runtimeContext(env))?.flow ?? null; }
async function runtimeContext(env: BugsprayBindings) {
  if (env.BUGSPRAY_AUTOMATIC_PR_ENABLED !== "1") return null;
  const store = createD1SuiteRegistryStore(env.DB), config = await workerSuiteDiscovery(env).configuration();
  const connection = githubRepositoryTarget((await store.all("SELECT github_installation_id,github_repository_id,github_repository FROM settings WHERE id=1", []))[0] ?? {});
  if (!connection || !config.productId) return null;
  if (config.repositoryId !== undefined && (config.repositoryId !== connection.repository.id || config.installationId !== connection.installationId || config.repository?.toLowerCase() !== connection.repository.fullName.toLowerCase())) return null;
  const scope = registryScopeSchema.parse({ workspaceId: config.workspaceId, repository: connection.repository.fullName, productId: config.productId });
  const actions = await workerRecordsActions(env, scope, connection); if (!actions) return null;
  // Only a tenant on bugspray.io gets a Details link; the broker rejects any other origin.
  const origin = /^https:\/\/[a-z0-9-]{1,63}\.bugspray\.io$/.test(env.QA_SUITE_PUBLIC_URL ?? "") ? env.QA_SUITE_PUBLIC_URL : undefined;
  const provider = createAutomaticRecordsProvider({ actions, reportUrl: origin ? (pr, candidate) => `${origin}/automatic-checks/${pr}/${candidate}` : undefined });
  const coordinator = workerSuitePlanningCoordinator(env), registry = createSuiteRegistry(store, { scope, canImport: false });
  // The projection follows the policy on reviewed main, so plan and policy inventories always agree.
  const readInventory: typeof registry.read = async binding => {
    const [inventory, observed] = await Promise.all([registry.read(binding), provider.observedSuiteIds()]);
    return standingRecordsInventory(inventory, observed);
  };
  const prepare = async (pr: number, candidate: string) => {
    const observed = await provider.observedSuiteIds();
    return coordinator.prepare({ pr, candidate, repository: scope.repository }, inventory => standingRecordsInventory(inventory, observed));
  };
  const planningBlockers = new Map<string,string[]>();
  const flow = createAutomaticPrFlow(store, { ...provider, installationId: connection.installationId, readInventory,
    workflowPr: async (runId, run) => {
      const reference=await provider.workflowReference(runId,run);if(!reference)return null;
      if (reference.pullRequestNumber) return reference.pullRequestNumber;
      const row=(await store.all("SELECT pull_request_number FROM suite_ci_deliveries WHERE workspace_id=? AND repository=? AND product_id=? AND request_id=?",[scope.workspaceId,scope.repository,scope.productId,reference.requestId!]))[0];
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
  return { store, scope, provider, flow };
}
export async function scheduleAutomaticPr(env: BugsprayBindings, event: GitHubWebhookEvent, eventName: string) {
  if (!(eventName === "issue_comment" && event.previewSelectionRequested) && (eventName !== "pull_request" || !automaticPrActions.some(action=>action===event.action))) return { status: "not_triggered" };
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
  return readAutomaticCheck({ store: context.store, scope: context.scope, pr, candidate, report: () => context.flow.report(pr), runs: context.provider.recordsRuns });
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
