import { preflightLookup } from "./preflight-lookup.js";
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
import { getGitHubManifestBlob, getGitHubPullRequestHead, getPreflightWriter, githubAppConfig } from "./github-app.js";
import { brokerRequest, readIntegrationBrokerConfig } from "./integration-broker.js";
import type { GitHubManifestBlob } from "./github-app.js";
import type { InventoryImportConfig, InventoryProvider, RepositoryConnection } from "./suite-inventory-import.js";
import type { SuiteRepository } from "../../shared/registered-suites.js";
import type { ManifestReader } from "./ui-review-manifests.js";
import type { RuleRepositoryAccess } from "./design-rule-types.js";
import { directRuleRepositoryAccess } from "./design-rule-repository.js";
import { createPreflightReceipts } from "./preflight-receipts.js";
import { PREFLIGHT_CONFIG_PATH } from "../../shared/preflight.js";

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

/** Reads UI rule manifests with the same contents:read path as suite manifests, on the Settings installation. */
export function workerUiRuleManifestReader(env: BugsprayBindings): ManifestReader {
  return async (repository, commit, path) => {
    const rows = await createD1SuiteRegistryStore(env.DB).all("SELECT github_installation_id FROM settings WHERE id = 1", []);
    const installationId = Number(rows[0]?.github_installation_id);
    if (!Number.isSafeInteger(installationId) || installationId < 1) throw new Error("Connect a GitHub installation in Settings before reading rule manifests, or submit the manifest content.");
    const provider = await readInventoryProvider(env, installationId);
    if (!provider) throw new Error("GitHub App access is not configured for this workspace; submit the manifest content instead.");
    return provider.readManifest(repository, commit, path);
  };
}

/**
 * Import, export and drift checks for design rule sets, on the Settings installation like the manifest reader:
 * through the broker when one is configured, else straight through the GitHub App. Null when neither exists.
 * The broker keeps 403/409 refusals (branch protection, missing contents: write) with their message.
 */
export async function workerRuleRepositoryAccess(env: BugsprayBindings): Promise<RuleRepositoryAccess | null> {
  const rows = await createD1SuiteRegistryStore(env.DB).all("SELECT github_installation_id FROM settings WHERE id = 1", []);
  const installationId = Number(rows[0]?.github_installation_id);
  if (!Number.isSafeInteger(installationId) || installationId < 1) return null;
  return repositoryAccess(env, installationId);
}

async function repositoryAccess(env: BugsprayBindings, installationId: number, signal?: AbortSignal): Promise<RuleRepositoryAccess | null> {
  const broker = await readIntegrationBrokerConfig(env);
  if (!broker) {
    const app = githubAppConfig(env);
    return app ? directRuleRepositoryAccess(app, installationId) : null;
  }
  const call = <T>(path: string, body: Record<string, unknown>) => brokerRequest<T>(broker, path, env.BUGSPRAY_TENANT_ID, { installationId, ...body }, { preserveSafeClientErrors: true, signal });
  return {
    lookupRepository: repository => call("/internal/github/repository/lookup", { repository }),
    resolveHead: (repo, branch) => call("/internal/github/repository/head", { repositoryId: repo.id, repository: repo.fullName, ...(branch ? { branch } : {}) }),
    read: (repo, commit, path) => call("/internal/github/repository/manifest", { repositoryId: repo.id, repository: repo.fullName, candidate: commit, path }),
    write: (repo, file) => call("/internal/github/repository/rules-export", { repositoryId: repo.id, repository: repo.fullName, ...file })
  };
}

export function workerPreflightLookup(env: BugsprayBindings, authorization: string, body: unknown) {
  return preflightLookup({
    workspaceId: env.BUGSPRAY_TENANT_ID, audience: env.BUGSPRAY_PREFLIGHT_AUDIENCE,
    store: createD1SuiteRegistryStore(env.DB),
    async installation(installationId, signal) {
      const access = await repositoryAccess(env, installationId, signal);
      if (!access) return null;
      const broker = await readIntegrationBrokerConfig(env);
      const app = broker ? null : githubAppConfig(env);
      return { access, async head(repo, pullRequestNumber) {
        if (broker) return brokerRequest<Awaited<ReturnType<typeof getGitHubPullRequestHead>>>(
          broker, "/internal/github/pull-request/head", env.BUGSPRAY_TENANT_ID,
          { installationId, repositoryId: repo.id, repository: repo.fullName, pullRequestNumber }, { signal });
        if (!app) throw new Error("preflight_repository_not_installed");
        return getGitHubPullRequestHead(app, installationId, repo, pullRequestNumber);
      } };
    }
  }, authorization, body);
}

// Resolve policy afresh from the installed repository's default branch. The
// submitting branch cannot switch receipts on or relax the eligible check list.
export function workerPreflightReceipts(env: BugsprayBindings) {
  const store = createD1SuiteRegistryStore(env.DB);
  return createPreflightReceipts({ workspaceId: env.BUGSPRAY_TENANT_ID, store, async access(repository) {
    const [settings] = await store.all("SELECT github_installation_id FROM settings WHERE id = 1", []);
    const installationId = Number(settings?.github_installation_id);
    if (!Number.isSafeInteger(installationId) || installationId < 1) return null;
    const access = await repositoryAccess(env, installationId);
    if (!access) return null;
    const repo = await access.lookupRepository(repository).catch(error => {
      if (error.status === 404) return null;
      throw error;
    });
    if (!repo || repo.fullName.toLowerCase() !== repository) return null;
    const { commit } = await access.resolveHead(repo);
    const file = await access.read(repo, commit, PREFLIGHT_CONFIG_PATH);
    return {
      config: file.status === "found" ? JSON.parse(file.text) : null,
      async writer(githubUserId, pullRequestNumber) {
        const broker = await readIntegrationBrokerConfig(env);
        if (broker) return brokerRequest<Awaited<ReturnType<typeof getPreflightWriter>>>(broker,
          "/internal/github/repository/preflight-writer", env.BUGSPRAY_TENANT_ID,
          { installationId, repositoryId: repo.id, repository, githubUserId, pullRequestNumber });
        const app = githubAppConfig(env);
        if (!app) throw new Error("preflight_repository_not_installed");
        return getPreflightWriter(app, installationId, repo, githubUserId, pullRequestNumber);
      }
    };
  } });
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
