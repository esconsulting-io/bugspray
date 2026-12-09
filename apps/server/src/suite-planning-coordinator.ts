import { readStoredSuiteImpact } from "./suite-planning-impact.js";
import { preparedPlanningSchema, planningCandidateSchema, type PreparedPlanning } from "../../shared/suite-planning-coordinator.js";
import { suitePlanningPolicySchema } from "../../shared/suite-planning.js";
import type { SuiteInventory } from "../../shared/suite-registry.js";
import type { SuiteRegistryStore } from "./suite-registry-store.js";
import type { createCandidateInventoryImports, RepositoryConnection } from "./suite-inventory-import.js";
import { githubRepositoryTarget } from "./github-app.js";
import { collectSuitePlanningInput } from "./suite-planning-model.js";
import { planningDigest } from "./suite-planning.js";
import { readPlanningCatalog, type PlanningCatalogReader } from "./suite-planning-catalog.js";
import type { SuiteEvidenceProvider } from "./suite-planning-provider.js";
import { HttpError } from "./validation.js";

export function createSuitePlanningCoordinator(context: {
  store: SuiteRegistryStore; imports: ReturnType<typeof createCandidateInventoryImports>; catalog: PlanningCatalogReader;
  readPolicy(): string | undefined; provider(installationId: number): Promise<SuiteEvidenceProvider | null>;
  connection?(): Promise<RepositoryConnection | null>;
}) {
  return { async prepare(raw: unknown, scopeInventory: (inventory: SuiteInventory) => SuiteInventory = inventory => inventory): Promise<PreparedPlanning> {
    const parsed = planningCandidateSchema.safeParse(raw);
    if (!parsed.success) throw new HttpError(400, "Supply a full candidate SHA, positive PR number and selected repository.");
    const request = parsed.data;
    const blocked = (reason: string): PreparedPlanning => ({ status: "blocked", blockers: [reason], plan: null });
    const policyText = context.readPolicy();
    if (!policyText) return blocked("trusted_planning_policy_unconfigured");
    if (new TextEncoder().encode(policyText).length > 16 * 1024) return blocked("trusted_planning_policy_budget_exhausted");
    let policy;
    try { policy = suitePlanningPolicySchema.parse(JSON.parse(policyText)); }
    catch { return blocked("trusted_planning_policy_invalid"); }
    // Scope comes from deployment discovery and selected connection, never request product IDs.
    const started = Date.now();
    const view = await context.imports.read(request.candidate, request.pr, request.repository);
    const viewMs = Date.now() - started;
    if (!view.inventory || view.status !== "ready" || !view.scope) return blocked(`inventory_${view.status}`);
    const inventory = scopeInventory(view.inventory);
    if (inventory.candidateCommit !== request.candidate || inventory.repository !== request.repository) return blocked("inventory_scope_mismatch");
    const scope = { workspaceId: inventory.workspaceId, repository: inventory.repository, productId: inventory.productId };
    if (await planningDigest(policy.scope) !== await planningDigest(scope)) return blocked("trusted_planning_policy_scope_mismatch");
    const connection = context.connection ? await context.connection()
      : githubRepositoryTarget((await context.store.all("SELECT github_installation_id,github_repository_id,github_repository FROM settings WHERE id=1", []))[0] ?? {});
    if (!connection || connection.repository.fullName.toLowerCase() !== scope.repository) return blocked("repository_connection_unavailable");
    if (!(await context.store.all("SELECT id FROM products WHERE id=? AND archived_at IS NULL", [scope.productId]))[0]) return blocked("product_inactive_or_unavailable");
    let provider: SuiteEvidenceProvider | null;
    try { provider = await context.provider(connection.installationId); }
    catch { return blocked("github_evidence_provider_configuration_unavailable"); }
    if (!provider) return blocked("github_evidence_provider_unconfigured");
    try {
      const sourceStarted = Date.now();
      const source = await provider(connection.repository, request.pr, request.candidate);
      const sourceMs = Date.now() - sourceStarted;
      if (source.candidate.headCommit !== request.candidate) return blocked("stale_provider_candidate");
      const impact = await readStoredSuiteImpact(context.store, connection.repository.id, scope.repository, request.pr, request.candidate);
      const catalogStarted = Date.now();
      const catalog = await readPlanningCatalog(context.catalog, inventory);
      console.log("Automatic PR timing", { event: "prepared", pr: request.pr, candidate: request.candidate, viewMs, sourceMs, catalogMs: Date.now() - catalogStarted, prepareMs: Date.now() - started });
      const exactDefinitions = catalog.items.filter(i => i.definition).map(i => ({ workflowId: i.workflowId, definitionId: i.definitionId! }));
      const input = collectSuitePlanningInput({ input: { schemaVersion: 1, version: "github-catalog-coordinator-v1", scope,
        candidate: source.candidate, inventory: { candidateCommit: inventory.candidateCommit, manifestPath: inventory.manifestPath, manifestDigest: inventory.manifestDigest },
        inventoryId: inventory.id, changes: [], acceptanceCriteria: [], evidence: [...impact.evidence, { id: "repository-binding", summary: `Trusted installation ${connection.installationId}, repository ${connection.repository.id}: ${scope.repository}` }, { id: "static-suite-impact", summary: "Existing route analysis does not establish suite or cross-service completeness; former consumers and shared dependencies remain unknown." }],
        uncertainties: ["unknown_impact", "missing_service", ...impact.uncertainties], exactDefinitions, catalog,
        budgets: { planningTokens: 120000, explorationSeconds: 0 } }, source: { ...source, gaps: [...(source.gaps ?? []), ...impact.gaps] } });
      return preparedPlanningSchema.parse({ status: "ready", input, policy, inventory });
    } catch { return blocked("candidate_evidence_unavailable_or_changed"); }
  } };
}
