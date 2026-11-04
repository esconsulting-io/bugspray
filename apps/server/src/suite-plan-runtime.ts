import { registryScopeSchema } from "../../shared/suite-registry.js";
import type { SuiteRegistryStore } from "./suite-registry-store.js";
import type { InventoryImportConfig, InventoryProvider } from "./suite-inventory-import.js";
import type { createSuitePlanningCoordinator } from "./suite-planning-coordinator.js";
import { githubRepositoryTarget, type GitHubRepositoryRef } from "./github-app.js";
import { createSuiteRegistry } from "./suite-registry.js";
import { createSuitePlanBridge, type SuitePlanCiAdapters } from "./suite-plan-bridge.js";

// Existing deployment/discovery ownership determines scope; clients cannot choose a product or
// install a CI provider. Omitted adapters are real unavailable states, not synthetic providers.
export function createSuitePlanRuntime(context: {
  store: SuiteRegistryStore; configuration(): Promise<InventoryImportConfig>;
  coordinator: ReturnType<typeof createSuitePlanningCoordinator>;
  inventoryProvider(installationId: number): Promise<InventoryProvider | null>;
  ci?: SuitePlanCiAdapters | ((scope: import("../../shared/suite-registry.js").RegistryScope, connection: {installationId: number; repository: GitHubRepositoryRef}) => Promise<SuitePlanCiAdapters | undefined>);
}) {
  return async () => {
    const unavailable = (reason: string) => ({ status: "unavailable" as const, blockers: [reason], plan: null });
    const config = await context.configuration();
    if (!config.productId) return unavailable("suite_discovery_unconfigured_or_disabled");
    const settings = (await context.store.all("SELECT github_installation_id,github_repository_id,github_repository FROM settings WHERE id=1", []))[0] ?? {};
    const connection = githubRepositoryTarget(settings);
    if (!connection) return unavailable("repository_connection_unavailable");
    if (config.repositoryId !== undefined && (config.repositoryId !== connection.repository.id || config.installationId !== connection.installationId || config.repository?.toLowerCase() !== connection.repository.fullName.toLowerCase())) return unavailable("repository_binding_changed");
    const parsedScope = registryScopeSchema.safeParse({ workspaceId: config.workspaceId, repository: connection.repository.fullName, productId: config.productId });
    if (!parsedScope.success) return unavailable("suite_discovery_configuration_invalid");
    const scope = parsedScope.data;
    if (!(await context.store.all("SELECT id FROM products WHERE id=?", [scope.productId]))[0]) return unavailable("product_unavailable");
    let ci: SuitePlanCiAdapters | undefined;
    try { ci = typeof context.ci === "function" ? await context.ci(scope, connection) : context.ci; }
    catch { console.warn("Suite CI provider configuration unavailable"); }
    const registry = createSuiteRegistry(context.store, { scope, canImport: false });
    return { status: "available" as const, scope, bridge: createSuitePlanBridge({ scope, store: context.store,
      prepare: request => context.coordinator.prepare(request), readInventory: registry.read, ci,
      readHead: async pr => {
        try { const provider = await context.inventoryProvider(connection.installationId); return provider ? (await provider.getPullRequestHead(connection.repository, pr)).headSha : null; }
        catch { return null; }
      }
    }) };
  };
}
export type SuitePlanRuntime = ReturnType<typeof createSuitePlanRuntime>;

/** Read-only reporting seam, resolved from the same deployment-owned scope as plan writes. */
export function suitePlanReportSource(runtime: SuitePlanRuntime): import("./pr-suite-report.js").PrSuiteReportSource {
  async function resolve(scope: import("../../shared/suite-registry.js").RegistryScope) {
    const value = await runtime();
    if (value.status !== "available") throw new Error(value.blockers.join(","));
    if (value.scope.workspaceId !== scope.workspaceId || value.scope.repository !== scope.repository || value.scope.productId !== scope.productId) throw new Error("suite_report_scope_mismatch");
    return value.bridge;
  }
  return {
    readPlans: async (scope, pr) => (await resolve(scope)).reportPlans(pr),
    readCi: async (scope, pr) => (await resolve(scope)).ciReport(pr)
  };
}
