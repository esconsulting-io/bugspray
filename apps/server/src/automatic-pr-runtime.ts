import type { BugsprayBindings } from "./cloudflare-storage.js";
import { createD1SuiteRegistryStore } from "./suite-registry-d1.js";
import { createAutomaticPrFlow } from "./automatic-pr.js";
import { createAutomaticRecordsProvider } from "./automatic-pr-records.js";
import { workerRecordsActions } from "./records-pilot-provider.js";
import { githubRepositoryTarget } from "./github-app.js";
import { workerCandidateInventoryImports, workerSuiteDiscovery, workerSuitePlanningCoordinator } from "./suite-inventory-provider.js";
import { registryScopeSchema } from "../../shared/suite-registry.js";
import { createSuiteRegistry } from "./suite-registry.js";
import { planSuitesWithModel } from "./suite-planning-model.js";
import { createWorkersAiSuiteSampler } from "./suite-planning-workers-ai-host.js";
import { suitePlanningIdentity, planningDigest } from "./suite-planning.js";
import { automaticPrActions } from "../../shared/automatic-pr.js";
import type { GitHubWebhookEvent } from "./github-webhook.js";

async function runtime(env: BugsprayBindings) {
  if (env.BUGSPRAY_AUTOMATIC_PR_ENABLED !== "1") return null;
  const store = createD1SuiteRegistryStore(env.DB), config = await workerSuiteDiscovery(env).configuration();
  const connection = githubRepositoryTarget((await store.all("SELECT github_installation_id,github_repository_id,github_repository FROM settings WHERE id=1", []))[0] ?? {});
  if (!connection || !config.productId) return null;
  if (config.repositoryId !== undefined && (config.repositoryId !== connection.repository.id || config.installationId !== connection.installationId || config.repository?.toLowerCase() !== connection.repository.fullName.toLowerCase())) return null;
  const scope = registryScopeSchema.parse({ workspaceId: config.workspaceId, repository: connection.repository.fullName, productId: config.productId });
  const actions = await workerRecordsActions(env, scope, connection); if (!actions) return null;
  const provider = createAutomaticRecordsProvider({ actions });
  const coordinator = workerSuitePlanningCoordinator(env), registry = createSuiteRegistry(store, { scope, canImport: false });
  return createAutomaticPrFlow(store, { ...provider, installationId: connection.installationId, readInventory: registry.read,
    plan: async (pr, candidate, allowModel) => {
      await provider.current(pr, candidate);
      // Recover inventory provider outages durably; webhook acceptance alone is not an import receipt.
      await workerCandidateInventoryImports(env).onEvent({ action: "synchronize", installationId: connection.installationId,
        repositoryId: connection.repository.id, repository: scope.repository, pullRequestNumber: pr,
        pullRequestUrl: `https://github.com/${scope.repository}/pull/${pr}`, headSha: candidate,
        trigger: "ignored", reason: null, triggerSource: null, triggeredBy: null }, "pull_request");
      const value = await coordinator.prepare({ pr, candidate, repository: scope.repository });
      if (value.status !== "ready") return null;
      // Missing binding or explicit opt-in uses deterministic safe fallback, never laptop OAuth.
      const host = allowModel && env.BUGSPRAY_SUITE_HOSTED_AI_ENABLED === "1" && env.AI
        ? createWorkersAiSuiteSampler({ maxCalls: 1, invoke: (model, body, signal) => { signal.throwIfAborted(); return env.AI!.run(model, body); } }) : null;
      const result = await planSuitesWithModel({ input: value.input, policy: value.policy, readInventory: registry.read,
        readCatalog: async () => { if (!value.input.catalog) throw new Error("catalog_unavailable"); return value.input.catalog; }, sampler: host?.sampler,
        readCurrentIdentity: async () => {
          const current = await coordinator.prepare({ pr, candidate, repository: scope.repository });
          if (current.status !== "ready") throw new Error("current_planning_unavailable");
          await provider.current(pr, candidate);
          return suitePlanningIdentity(current.input, current.policy);
        } });
      return result.plan;
    },
    isCurrent: async (plan, pr) => {
      const value = await coordinator.prepare({ pr, candidate: plan.identity.candidate.headCommit, repository: scope.repository });
      return value.status === "ready" && await planningDigest(await suitePlanningIdentity(value.input, value.policy)) === await planningDigest(plan.identity);
    }
  });
}
export async function scheduleAutomaticPr(env: BugsprayBindings, event: GitHubWebhookEvent, eventName: string) {
  if (eventName !== "pull_request" || !automaticPrActions.some(action=>action===event.action)) return { status: "not_triggered" };
  const flow = await runtime(env);
  const result = flow ? await flow.onEvent(event, eventName) : { status: "disabled" };
  // Durable queue wakeup starts planning independently of the frontend preview workflow.
  // If send fails, webhook retry and scheduled reconciliation recover the already stored work.
  if (result.status === "scheduled") await env.REPRO_QUEUE.send({ kind: "automatic-pr", tenantId: env.BUGSPRAY_TENANT_ID });
  return result;
}
export async function reconcileAutomaticPrs(env: BugsprayBindings) {
  const flow = await runtime(env); await flow?.reconcile();
}

export async function readAutomaticPrCi(env: BugsprayBindings, pr: number) {
  const flow = await runtime(env); return flow ? flow.report(pr) : null;
}
