import { admitWorkflowMutation, commitWorkflowMutation, appendWorkflowDefinition, workflowMutationAttempt, workflowMutationResult } from "./catalog-workflow-mutation.js";
import { archiveProductWorkflowSchema, moveProductWorkflowSchema, restoreProductWorkflowSchema, catalogNameKey, workflowContentSchema, type WorkflowDetail } from "../../shared/catalog.js";
import { CatalogError, catalogReceipt, parseCatalog, type CatalogContext } from "./catalog-common.js";
import type { CatalogCommand, CatalogStore } from "./catalog-store.js";

type Action = "move" | "archive" | "restore";
export function workflowLifecycle(store: CatalogStore, context: CatalogContext, getWorkflow: (id: string) => Promise<WorkflowDetail>) {
  async function mutate(action: Action, id: string, raw: unknown) {
    if (!context.canWrite) throw new CatalogError(403, "forbidden", "Your Bugspray role cannot edit the catalog.");
    const input = parseCatalog(action === "move" ? moveProductWorkflowSchema : action === "restore" ? restoreProductWorkflowSchema : archiveProductWorkflowSchema, raw);
    const areaId = "areaId" in input ? input.areaId as string : undefined;
    const name = "name" in input ? input.name as string | undefined : undefined;
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify({ operation: `${action}_workflow`, id, ...input })));
    const hash = Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, "0")).join("");
    const previous = await catalogReceipt(store, context.principal, input.requestId, hash);
    if (previous) return workflowMutationResult(store, context, previous, true);
    const current = await getWorkflow(id), old = current.definition;
    const renamed = action === "restore" && name !== undefined && name !== old.name;
    const changed = action === "move" ? areaId !== current.areaId : action === "archive" ? current.ownArchivedAt === null : current.ownArchivedAt !== null || renamed;
    if (renamed) parseCatalog(workflowContentSchema, { name, behavior: old.behavior, expectedResult: old.expectedResult, prerequisites: old.prerequisites, steps: old.steps });
    const definitionId = renamed ? crypto.randomUUID() : old.id;
    const attempt = workflowMutationAttempt(context, input.requestId), { nonce, now, admission, admitted } = attempt;
    // Admission checks current source/destination ancestry and the content snapshot in the write transaction.
    const commands: CatalogCommand[] = [admitWorkflowMutation(context, input.requestId, `${action}_workflow`, hash,
      { id, version: input.expectedVersion + (changed ? 1 : 0), definitionId }, attempt,
      `SELECT 1 FROM product_workflows w JOIN product_areas a ON a.id = w.area_id AND a.product_id = w.product_id JOIN products p ON p.id = w.product_id
        WHERE w.id = ? AND w.version = ? AND w.version = ? AND a.archived_at IS NULL AND p.archived_at IS NULL
        ${action !== "restore" ? "AND w.archived_at IS NULL" : "AND w.archived_at IS NOT NULL"}
        ${action === "move" ? "AND EXISTS (SELECT 1 FROM product_areas destination WHERE destination.id = ? AND destination.product_id = w.product_id AND destination.archived_at IS NULL)" : ""}`,
      [id, input.expectedVersion, current.version, ...(action === "move" ? [areaId!] : [])])];
    if (changed) commands.push({
      sql: `UPDATE product_workflows SET area_id = ?, archived_at = ?, name = ?, name_key = ?, version = version + 1, updated_at = ? WHERE id = ? AND ${admitted}`,
      values: [areaId ?? current.areaId, action === "archive" ? now : null, name ?? current.name, catalogNameKey(name ?? current.name), now, id, ...admission]
    });
    const revisions = renamed ? appendWorkflowDefinition(id, definitionId, old, { ...old, name: name! }, context.principal, attempt) : [];
    const applied = await commitWorkflowMutation(store, context, [...commands, ...revisions], input.requestId, hash, nonce);
    if (applied) return applied;
    const latest = await getWorkflow(id);
    if (areaId) {
      const target = (await store.all("SELECT product_id FROM product_areas WHERE id = ?", [areaId]))[0];
      if (!target) throw new CatalogError(404, "not_found", "Destination area not found.");
      if (target.product_id !== latest.productId) throw new CatalogError(400, "invalid_parent", "Choose an area in this workflow’s product.");
    }
    if (latest.version !== input.expectedVersion) throw new CatalogError(409, "version_conflict", "This workflow changed. Refresh the saved workflow before trying again.", undefined, { currentVersion: latest.version });
    if ((action === "restore" && !latest.ownArchivedAt) || (action !== "restore" && latest.ownArchivedAt)) throw new CatalogError(409, "state_conflict", "This workflow is already in a different archive state. Refresh before trying again.");
    throw new CatalogError(409, "parent_archived", "The workflow, its ancestors, or the destination is archived. Restore requires active ancestors.");
  }
  return { moveWorkflow: (id: string, raw: unknown) => mutate("move", id, raw), archiveWorkflow: (id: string, raw: unknown) => mutate("archive", id, raw), restoreWorkflow: (id: string, raw: unknown) => mutate("restore", id, raw) };
}
