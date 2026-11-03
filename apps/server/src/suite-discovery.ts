import { z } from "zod";
import type { SuiteDiscoverySettings } from "../../shared/suite-discovery.js";
import { registryPath, registryScopeSchema } from "../../shared/suite-registry.js";
import { githubRepositoryTarget } from "./github-app.js";
import type { InventoryImportConfig } from "./suite-inventory-import.js";
import type { SuiteRegistryStore } from "./suite-registry-store.js";
import { HttpError } from "./validation.js";

const defaultPath = ".bugspray/suites.json";
const updateSchema = z.object({
  enabled: z.boolean(), expectedVersion: z.number().int().nonnegative(),
  productId: registryScopeSchema.shape.productId.optional(),
  manifestPath: registryPath.optional(), repositoryId: z.number().int().positive().optional()
}).strict();
export type DiscoveryContext = {
  store: SuiteRegistryStore;
  defaults: InventoryImportConfig;
  providerReady(installationId: number): Promise<boolean>;
  webhookReady: boolean;
};
export function createSuiteDiscovery(context: DiscoveryContext) {
  const { store, defaults } = context;
  // Workspace identity comes exclusively from the deployment, never request JSON.
  const workspaceId = registryScopeSchema.shape.workspaceId.parse(defaults.workspaceId);
  async function row() { return (await store.all("SELECT * FROM suite_discovery_settings WHERE workspace_id = ?", [workspaceId]))[0]; }
  async function connection() {
    const settings = (await store.all("SELECT github_installation_id,github_repository_id,github_repository FROM settings WHERE id = 1", []))[0] || {};
    return githubRepositoryTarget(settings);
  }
  async function configuration(): Promise<InventoryImportConfig> {
    const saved = await row();
    if (!saved) return defaults;
    if (!Number(saved.enabled)) return { workspaceId };
    return { workspaceId, productId: String(saved.product_id || ""), manifestPath: String(saved.manifest_path),
      installationId: Number(saved.installation_id), repositoryId: Number(saved.repository_id), repository: String(saved.repository) };
  }
  async function read(canManage: boolean): Promise<SuiteDiscoverySettings> {
    const saved = await row();
    const current = await connection();
    const enabled = saved ? Boolean(Number(saved.enabled)) : Boolean(defaults.productId || defaults.manifestPath);
    const productId = saved ? saved.product_id ? String(saved.product_id) : null : defaults.productId || null;
    const manifestPath = saved ? String(saved.manifest_path) : defaults.manifestPath || defaultPath;
    let reason: string | undefined;
    if (enabled) {
      if (!current) reason = "Connect GitHub and select a repository before discovery can import suites.";
      else if (saved && (Number(saved.installation_id) !== current.installationId || Number(saved.repository_id) !== current.repository.id || String(saved.repository).toLowerCase() !== current.repository.fullName.toLowerCase())) reason = "The GitHub connection changed. Review and save the repository-to-product binding again.";
      else {
        const scope = registryScopeSchema.safeParse({ workspaceId, repository: current.repository.fullName, productId });
        if (!scope.success || !registryPath.safeParse(manifestPath).success) reason = "The product binding or manifest path is invalid. Review and save discovery settings.";
        else if (!(await store.all("SELECT id FROM products WHERE id = ? AND archived_at IS NULL", [scope.data.productId]))[0]) reason = "The bound product is missing or archived. Choose an active product.";
      }
    }
    let providerReady = false;
    if (current) {
      try { providerReady = await context.providerReady(current.installationId); }
      catch (error) { console.warn("Suite discovery provider configuration unavailable", error instanceof Error ? error.message : String(error)); }
    }
    return { enabled, source: saved ? "workspace" : enabled ? "deployment" : "default", version: saved ? Number(saved.version) : 0,
      productId, manifestPath, repository: current?.repository || null,
      boundRepository: saved?.repository_id ? { id: Number(saved.repository_id), fullName: String(saved.repository) } : enabled ? current?.repository || null : null,
      canManage, connectionReady: Boolean(current), providerReady, webhookReady: context.webhookReady,
      status: !enabled ? "disabled" : reason ? "configuration_error" : "ready", ...(reason ? { reason } : {}) };
  }
  async function save(raw: unknown, canManage: boolean) {
    if (!canManage) throw new HttpError(403, "Only a workspace administrator can configure suite discovery.");
    const parsed = updateSchema.safeParse(raw);
    if (!parsed.success) throw new HttpError(400, `Invalid discovery settings: ${parsed.error.issues.map(issue => `${issue.path.join(".") || "settings"}: ${issue.message}`).join("; ")}`);
    const body = parsed.data, previous = await row();
    if ((previous ? Number(previous.version) : 0) !== body.expectedVersion) throw new HttpError(409, "Discovery settings changed. Reload them before saving again.");
    let productId = previous?.product_id == null ? defaults.productId || null : String(previous.product_id);
    let manifestPath = previous ? String(previous.manifest_path) : defaults.manifestPath || defaultPath;
    let installationId = previous?.installation_id == null ? null : Number(previous.installation_id);
    let repositoryId = previous?.repository_id == null ? null : Number(previous.repository_id);
    let repository = previous?.repository == null ? null : String(previous.repository);
    if (body.enabled) {
      const current = await connection();
      if (!current) throw new HttpError(409, "Connect GitHub and select a repository before enabling discovery.");
      if (body.repositoryId !== current.repository.id) throw new HttpError(409, "The selected repository changed. Reload discovery settings before enabling it.");
      if (!body.productId || !body.manifestPath) throw new HttpError(400, "Choose a product and manifest path before enabling discovery.");
      registryScopeSchema.parse({ workspaceId, repository: current.repository.fullName, productId: body.productId });
      if (!(await store.all("SELECT id FROM products WHERE id = ? AND archived_at IS NULL", [body.productId]))[0]) throw new HttpError(409, "Choose an active product before enabling discovery.");
      productId = body.productId; manifestPath = body.manifestPath;
      installationId = current.installationId; repositoryId = current.repository.id; repository = current.repository.fullName;
    }
    const token = crypto.randomUUID();
    await store.batch([{ sql: `INSERT INTO suite_discovery_settings
      (workspace_id,enabled,product_id,manifest_path,installation_id,repository_id,repository,version,update_token,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(workspace_id) DO UPDATE SET enabled=excluded.enabled,product_id=excluded.product_id,
      manifest_path=excluded.manifest_path,installation_id=excluded.installation_id,repository_id=excluded.repository_id,
      repository=excluded.repository,version=excluded.version,update_token=excluded.update_token,updated_at=excluded.updated_at
      WHERE suite_discovery_settings.version = ?`, values: [workspaceId,body.enabled ? 1 : 0,productId,manifestPath,installationId,repositoryId,repository,body.expectedVersion + 1,token,new Date().toISOString(),body.expectedVersion] }]);
    if ((await row())?.update_token !== token) throw new HttpError(409, "Discovery settings changed. Reload them before saving again.");
    return read(canManage);
  }
  return { configuration, read, save };
}
