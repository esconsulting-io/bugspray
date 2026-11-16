import { createSuitePlanRuntime } from "./suite-plan-runtime.js";
import type { SuitePlanCiAdapters } from "./suite-plan-bridge.js";
import { workerRecordsPilotAdapters } from "./records-pilot-provider.js";
import { createCatalog } from "./catalog.js";
import { createD1CatalogStore } from "./catalog-d1.js";
import { createSuitePlanningCoordinator } from "./suite-planning-coordinator.js";
import { readSuiteEvidenceProvider } from "./suite-planning-provider.js";
import { createSuiteDiscovery } from "./suite-discovery.js";
import { createCandidateInventoryImports } from "./suite-inventory-import.js";
import { createD1SuiteRegistryStore } from "./suite-registry-d1.js";
import type { BugsprayBindings } from "./cloudflare-storage.js";
import { getGitHubManifestBlob, getGitHubPullRequestHead, githubAppConfig } from "./github-app.js";
import { brokerRequest, readIntegrationBrokerConfig } from "./integration-broker.js";
import type { GitHubManifestBlob } from "./github-app.js";
import type { InventoryImportConfig, InventoryProvider, RepositoryConnection } from "./suite-inventory-import.js";
import type { SuiteRepository } from "../../shared/registered-suites.js";

export async function readInventoryProvider(env: BugsprayBindings, installationId: number): Promise<InventoryProvider | null> {
  const broker = await readIntegrationBrokerConfig(env);
  if (broker) {
    return {
      getPullRequestHead: (repo, pullRequestNumber) => brokerRequest<{ headSha: string }>(broker, "/internal/github/pull-request/head", env.BUGSPRAY_TENANT_ID,
        { installationId, repositoryId: repo.id, repository: repo.fullName, pullRequestNumber }),
      readManifest: (repo, candidate, path) => brokerRequest<GitHubManifestBlob>(broker, "/internal/github/repository/manifest", env.BUGSPRAY_TENANT_ID,
        { installationId, repositoryId: repo.id, repository: repo.fullName, candidate, path })
    };
  }
  const app = githubAppConfig(env);
  return app ? {
    getPullRequestHead: (repo, number) => getGitHubPullRequestHead(app, installationId, repo, number),
    readManifest: (repo, candidate, path) => getGitHubManifestBlob(app, installationId, repo, candidate, path)
  } : null;
}

export function workerSuiteDiscovery(env: BugsprayBindings) {
  return createSuiteDiscovery({ store: createD1SuiteRegistryStore(env.DB),
    defaults: { workspaceId: env.BUGSPRAY_TENANT_ID, productId: env.BUGSPRAY_SUITE_PRODUCT_ID, manifestPath: env.BUGSPRAY_SUITE_MANIFEST_PATH },
    providerReady: async installationId => Boolean(await readInventoryProvider(env, installationId)),
    webhookReady: Boolean(env.BUGSPRAY_GITHUB_WEBHOOK_SECRET?.trim())
  });
}
/**
 * A repository from the tenant manifest's `suiteInventory.repositories`, gated beside the one selected in
 * Settings: its own product, manifest and planning policy, on the Settings GitHub installation.
 */
export type SuiteRepositoryBinding = { config: InventoryImportConfig; planningPolicy?: string; connection(): Promise<RepositoryConnection | null> };
export function suiteRepositoryBinding(env: BugsprayBindings, repository: SuiteRepository): SuiteRepositoryBinding {
  const store = createD1SuiteRegistryStore(env.DB), policy = repository.automaticPrPolicy;
  return { config: { workspaceId: env.BUGSPRAY_TENANT_ID, productId: repository.productId, manifestPath: repository.manifestPath },
    ...(repository.planningPolicy ? { planningPolicy: JSON.stringify(repository.planningPolicy) } : {}),
    connection: async () => {
      const installationId = Number((await store.all("SELECT github_installation_id FROM settings WHERE id = 1", []))[0]?.github_installation_id);
      return Number.isSafeInteger(installationId) && installationId > 0 ? { installationId, repository: { id: policy.repositoryId, fullName: policy.scope.repository } } : null;
    } };
}

export function workerCandidateInventoryImports(env: BugsprayBindings, repository?: SuiteRepositoryBinding) {
  return createCandidateInventoryImports({ store: createD1SuiteRegistryStore(env.DB),
    config: repository?.config ?? workerSuiteDiscovery(env).configuration, connection: repository?.connection,
    provider: installationId => readInventoryProvider(env, installationId) });
}

export function workerSuitePlanningCoordinator(env: BugsprayBindings, repository?: SuiteRepositoryBinding) {
  return createSuitePlanningCoordinator({ store: createD1SuiteRegistryStore(env.DB), imports: workerCandidateInventoryImports(env, repository),
    catalog: createCatalog(createD1CatalogStore(env.DB), { principal: "suite-planner", canWrite: false, baseUrl: env.QA_SUITE_PUBLIC_URL }),
    readPolicy: () => repository ? repository.planningPolicy : env.BUGSPRAY_SUITE_PLANNING_POLICY, connection: repository?.connection,
    provider: installationId => readSuiteEvidenceProvider(env, installationId) });
}

export function workerSuitePlanRuntime(env: BugsprayBindings, ci?: SuitePlanCiAdapters) {
  const runtime = createSuitePlanRuntime({ store: createD1SuiteRegistryStore(env.DB), configuration: workerSuiteDiscovery(env).configuration,
    coordinator: workerSuitePlanningCoordinator(env), inventoryProvider: installationId => readInventoryProvider(env, installationId),
    ci: ci ?? ((scope, connection) => workerRecordsPilotAdapters(env, scope, connection)) });
  return async () => {
    const value = await runtime();
    if (value.status !== "available" || env.BUGSPRAY_AUTOMATIC_PR_ENABLED !== "1") return value;
    const manualReport = value.bridge.ciReport;
    return { ...value, bridge: { ...value.bridge, ciReport: async (pr: number) => {
      const report = await manualReport(pr);
      try {
        const { readAutomaticPrCi } = await import("./automatic-pr-runtime.js");
        const automatic = await readAutomaticPrCi(env, pr);
        if (automatic) report.attempts = report.attempts.map(a=>automatic.attempts.find(b=>b.request.requestId===a.request.requestId) ?? a);
      } catch { /* Preserve fail-closed manual projection if automatic providers are unavailable. */ }
      return report;
    } } };
  };
}
