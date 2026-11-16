import type { WorkflowSuiteLinks } from "../../shared/workflow-suite-links.js";
import type { CandidateInventoryView, CandidateInventoryList } from "../../shared/suite-inventory-import.js";
import { z } from "zod";
import { registryBindingSchema, registryPath, registryRepository, registryScopeSchema, type SuiteInventory } from "../../shared/suite-registry.js";
import { githubRepositoryTarget, type GitHubManifestBlob, type GitHubRepositoryRef } from "./github-app.js";
import type { GitHubWebhookEvent } from "./github-webhook.js";
import { createSuiteRegistry, registryDigest, SuiteRegistryError } from "./suite-registry.js";
import type { SuiteRegistryStore } from "./suite-registry-store.js";

export type InventoryProvider = {
  getPullRequestHead(repository: GitHubRepositoryRef, number: number): Promise<{ headSha: string }>;
  readManifest(repository: GitHubRepositoryRef, candidate: string, path: string): Promise<GitHubManifestBlob>;
};
export type InventoryImportConfig = { workspaceId?: string; productId?: string; manifestPath?: string; installationId?: number; repositoryId?: number; repository?: string };
export type InventoryImportContext = {
  store: SuiteRegistryStore;
  config: InventoryImportConfig | (() => Promise<InventoryImportConfig>);
  provider(installationId: number): Promise<InventoryProvider | null>;
  /** A manifest-configured repository beside the Settings one; absent reads the Settings connection. */
  connection?(): Promise<RepositoryConnection | null>;
};
export type RepositoryConnection = NonNullable<ReturnType<typeof githubRepositoryTarget>>;
const automaticActions = new Set(["opened", "reopened", "synchronize", "ready_for_review"]);

export function createCandidateInventoryImports(context: InventoryImportContext) {
  const { store } = context;
  async function target(requireActive = true) {
    const config = typeof context.config === "function" ? await context.config() : context.config;
    if (!config.productId && !config.manifestPath) return null;
    const connection = context.connection ? await context.connection()
      : githubRepositoryTarget((await store.all("SELECT github_installation_id, github_repository_id, github_repository FROM settings WHERE id = 1", []))[0] || {});
    if (!connection) throw new Error("Select a connected GitHub repository before enabling automatic suite inventory.");
    if (config.repositoryId !== undefined && (config.repositoryId !== connection.repository.id || config.installationId !== connection.installationId || config.repository?.toLowerCase() !== connection.repository.fullName.toLowerCase())) throw new Error("The GitHub connection changed. Review and save the repository-to-product binding again.");
    const scope = registryScopeSchema.parse({ workspaceId: config.workspaceId, repository: connection.repository.fullName, productId: config.productId });
    const path = registryPath.parse(config.manifestPath || ".bugspray/suites.json");
    const product = (await store.all(`SELECT id FROM products WHERE id = ? ${requireActive ? "AND archived_at IS NULL" : ""}`, [scope.productId]))[0];
    if (!product) throw new Error("Configured suite inventory product is missing or archived.");
    return { ...connection, scope, path };
  }
  async function configuredTarget() {
    try { return await target(); }
    catch (error) { return { status: "configuration_error" as const, reason: error instanceof Error ? error.message : String(error) }; }
  }
  async function freshness(provider: InventoryProvider | null, repository: GitHubRepositoryRef, pr: number, candidate: string) {
    if (!provider) return "unverified";
    try { return (await provider.getPullRequestHead(repository, pr)).headSha === candidate ? "current" : "superseded"; }
    catch (error) { console.warn("Candidate inventory head verification failed", error instanceof Error ? error.message : String(error)); return "unverified"; }
  }
  return {
    async workflowLinks(raw: unknown): Promise<WorkflowSuiteLinks> {
      const input = z.object({ productId: z.uuid().transform(v => v.toLowerCase()), workflowId: z.uuid().transform(v => v.toLowerCase()), cursor: z.string().regex(/^[a-f0-9]{64}$/).optional() }).strict().parse(raw);
      let selected;
      try { selected = await target(false); } catch (error) { console.warn("Suite reverse-link configuration unavailable", error instanceof Error ? error.message : String(error)); return { status: "unavailable", items: [], nextCursor: null }; }
      if (!selected || selected.scope.productId !== input.productId) return { status: "unavailable", items: [], nextCursor: null };
      const { scope } = selected;
      // No catalog-owned mappings: derive matches from bounded, scoped immutable imports.
      const rows = await store.all(`SELECT s.*, i.id AS import_id, i.pull_request_number FROM suite_inventory_snapshots s
        JOIN suite_inventory_imports i ON i.inventory_id=s.id AND i.workspace_id=s.workspace_id AND i.repository=s.repository AND i.product_id=s.product_id
        WHERE s.workspace_id=? AND s.repository=? AND s.product_id=? AND s.manifest_path=?
        AND EXISTS (SELECT 1 FROM product_workflows WHERE id=? AND product_id=?)
        AND EXISTS (SELECT 1 FROM json_each(s.manifest_text, '$.suites') suite, json_each(suite.value, '$.workflowIds') ref WHERE ref.value=?)
        ${input.cursor ? "AND i.id > ?" : ""} ORDER BY i.id LIMIT 6`, [scope.workspaceId, scope.repository, scope.productId, selected.path, input.workflowId, scope.productId, input.workflowId, ...(input.cursor ? [input.cursor] : [])]);
      const items: WorkflowSuiteLinks["items"] = [];
      for (const row of rows.slice(0, 5)) {
        const inventory = await createSuiteRegistry(store, { scope, canImport: false }).read({ candidateCommit: row.candidate_commit, manifestPath: row.manifest_path, manifestDigest: row.manifest_digest });
        const pr = Number(row.pull_request_number);
        items.push({ inventoryId: inventory.id, repository: scope.repository, candidateCommit: inventory.candidateCommit, manifestPath: inventory.manifestPath, manifestDigest: inventory.manifestDigest, importedAt: inventory.importedAt, pullRequestNumber: pr,
          suites: inventory.manifest.suites.filter(s => s.workflowIds.includes(input.workflowId)).map(({ id, name }) => ({ id, name })),
          url: `/suite-inventory?${new URLSearchParams({ candidate: inventory.candidateCommit, pr: String(pr), repository: scope.repository })}` });
      }
      return { status: "available", items, nextCursor: rows.length > 5 ? String(rows[4].import_id) : null };
    },
    async list(): Promise<CandidateInventoryList> {
      const selected = await configuredTarget();
      if (!selected) return { status: "disabled", candidates: [] };
      if ("status" in selected) return { ...selected, candidates: [] };
      const { scope, path } = selected;
      const rows = await store.all(`SELECT candidate_commit,pull_request_number,status,checked_at FROM suite_inventory_imports
        WHERE workspace_id=? AND repository=? AND product_id=? AND manifest_path=? ORDER BY checked_at DESC,id LIMIT 30`, [scope.workspaceId,scope.repository,scope.productId,path]);
      return { status: "enabled", scope, manifestPath: path, candidates: rows.map(row => ({ candidateCommit: String(row.candidate_commit), pullRequestNumber: Number(row.pull_request_number), status: String(row.status), checkedAt: String(row.checked_at) })) };
    },
    async onEvent(event: GitHubWebhookEvent, eventName: string): Promise<CandidateInventoryView & { inventoryId?: string | null }> {
      if (eventName !== "pull_request" || !automaticActions.has(event.action)) return { status: "not_triggered" };
      const selected = await configuredTarget();
      if (!selected) return { status: "disabled" };
      if ("status" in selected) return selected;
      const { scope, path, repository, installationId } = selected;
      if (event.installationId !== installationId || event.repositoryId !== repository.id || event.repository.toLowerCase() !== scope.repository) return { status: "ignored", reason: "Delivery does not match the configured installation and repository." };
      const parsed = registryBindingSchema.shape.candidateCommit.safeParse(event.headSha);
      if (!parsed.success) return { status: "invalid", reason: "Inventory requires a full candidate commit SHA." };
      const candidate = parsed.data;
      const id = await registryDigest(JSON.stringify([scope, path, candidate, event.pullRequestNumber]));
      let provider: InventoryProvider | null = null;
      let failurePhase: "provider" | "registry" = "provider";
      let status = "provider_unavailable", reason: string | null = "Authenticated repository provider is unavailable.";
      let text: string | null = null, digest: string | null = null, inventory: SuiteInventory | null = null;
      try {
        provider = await context.provider(installationId);
        if (provider) {
          const current = await freshness(provider, repository, event.pullRequestNumber, candidate);
          if (current === "superseded") { status = "superseded"; reason = "Delivery candidate is no longer the PR head."; }
          else if (current === "current") {
            const prior = (await store.all("SELECT * FROM suite_inventory_imports WHERE id = ?", [id]))[0];
            const registry = createSuiteRegistry(store, { scope, canImport: true });
            if (prior?.inventory_id) {
              failurePhase = "registry";
              digest = String(prior.manifest_digest);
              inventory = await registry.read({ candidateCommit: candidate, manifestPath: path, manifestDigest: digest });
            } else {
              const blob = await provider.readManifest(repository, candidate, path);
              if (blob.status === "found") {
                text = blob.text;
                digest = await registryDigest(text);
                failurePhase = "registry";
                inventory = await registry.importManifest({ candidateCommit: candidate, manifestPath: path, manifestDigest: digest }, text);
              } else { status = blob.status; reason = blob.reason; }
            }
            if (inventory) { status = "ready"; reason = null; }
          }
        }
      } catch (error) {
        if (failurePhase === "registry" && !(error instanceof SuiteRegistryError)) throw error;
        status = error instanceof SuiteRegistryError || error instanceof z.ZodError ? "invalid" : "provider_unavailable";
        reason = error instanceof Error ? error.message : String(error);
      }
      const checkedAt = new Date().toISOString();
      await store.batch([{ sql: `INSERT INTO suite_inventory_imports
        (id,workspace_id,repository,product_id,candidate_commit,manifest_path,pull_request_number,status,reason,manifest_text,manifest_digest,inventory_id,checked_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
        status=excluded.status,reason=excluded.reason,manifest_text=COALESCE(excluded.manifest_text,suite_inventory_imports.manifest_text),
        manifest_digest=COALESCE(excluded.manifest_digest,suite_inventory_imports.manifest_digest),inventory_id=excluded.inventory_id,checked_at=excluded.checked_at
        WHERE suite_inventory_imports.inventory_id IS NULL`, values: [id, scope.workspaceId, scope.repository, scope.productId, candidate, path, event.pullRequestNumber, status, reason?.slice(0,4000) ?? null, text, digest, inventory?.id ?? null, checkedAt] }, { sql: "UPDATE suite_inventory_imports SET checked_at = ? WHERE id = ?", values: [checkedAt, id] }]);
      return { status, reason, candidateCommit: candidate, manifestPath: path, manifestDigest: digest, inventoryId: inventory?.id ?? null,
        freshness: await freshness(provider, repository, event.pullRequestNumber, candidate), checkedAt };
    },
    async read(candidate: string, rawPr: unknown, rawRepository?: unknown): Promise<CandidateInventoryView> {
      registryBindingSchema.shape.candidateCommit.parse(candidate);
      const pr = z.coerce.number().int().positive().parse(rawPr);
      const selected = await configuredTarget();
      if (!selected || "status" in selected) return selected || { status: "disabled" };
      const { scope, path, repository, installationId } = selected;
      const expectedRepository = registryRepository.optional().parse(rawRepository);
      if (expectedRepository && expectedRepository !== scope.repository) return { status: "scope_mismatch", reason: "This PR belongs to a different repository than the configured suite inventory.", scope, candidateCommit: candidate };
      const row = (await store.all(`SELECT * FROM suite_inventory_imports WHERE workspace_id=? AND repository=? AND product_id=? AND candidate_commit=? AND manifest_path=? AND pull_request_number=?`, [scope.workspaceId,scope.repository,scope.productId,candidate,path,pr]))[0];
      let provider: InventoryProvider | null = null;
      try { provider = await context.provider(installationId); } catch { /* Read remains available during a provider outage. */ }
      const candidateFreshness = await freshness(provider, repository, pr, candidate);
      if (!row) return { status: "not_imported", scope, manifestPath: path, candidateCommit: candidate, freshness: candidateFreshness };
      const inventory = row.inventory_id ? await createSuiteRegistry(store, { scope, canImport: false }).read({ candidateCommit: candidate, manifestPath: path, manifestDigest: row.manifest_digest }) : null;
      return { scope, status: String(row.status), reason: row.reason == null ? null : String(row.reason), candidateCommit: candidate, manifestPath: path, manifestDigest: row.manifest_digest == null ? null : String(row.manifest_digest),
        checkedAt: String(row.checked_at), freshness: candidateFreshness, inventory };
    }
  };
}
