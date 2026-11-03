import { updateWorkflowVideoSchema, detachWorkflowVideoSchema } from "../../shared/catalog-videos.js";
import { CatalogError, catalogReceipt, parseCatalog, type CatalogContext } from "./catalog-common.js";
import type { CatalogStore } from "./catalog-store.js";
import type { workflowCatalog } from "./catalog-workflows.js";
import { admitWorkflowMutation, appendWorkflowDefinition, commitWorkflowMutation, workflowMutationAttempt, workflowMutationResult } from "./catalog-workflow-mutation.js";

export async function catalogVideoHash(value: unknown) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(value)));
  return Array.from(new Uint8Array(bytes), n => n.toString(16).padStart(2, "0")).join("");
}
export const activeVideoWorkflow = `SELECT 1 FROM product_workflows w JOIN product_areas a ON a.id=w.area_id JOIN products p ON p.id=w.product_id`;
export async function catalogVideoReplay(store: CatalogStore, context: CatalogContext, requestId: string, hash: string) {
  const receipt = await catalogReceipt(store, context.principal, requestId, hash);
  return receipt ? workflowMutationResult(store, context, receipt, true) : null;
}
export function videoSnapshotAttempt(context: CatalogContext, requestId: string, expectedVersion: number) {
  return { definitionId: crypto.randomUUID(), version: expectedVersion + 1, attempt: workflowMutationAttempt(context, requestId) };
}
export function catalogVideoEdits(store: CatalogStore, context: CatalogContext, workflows: ReturnType<typeof workflowCatalog>) {
  async function mutate(workflowId: string, artifactId: string, raw: unknown, detach: boolean) {
    if (!context.canWrite) throw new CatalogError(403, "forbidden", "Your Bugspray role cannot edit reference videos.");
    const input = detach ? parseCatalog(detachWorkflowVideoSchema, raw) : parseCatalog(updateWorkflowVideoSchema, raw);
    const operation = detach ? "detach_workflow_video" : "update_workflow_video";
    const hash = await catalogVideoHash({ operation, workflowId, artifactId, ...input });
    const replay = await catalogVideoReplay(store, context, input.requestId, hash);
    if (replay) return replay;
    const metadata = input as { title?: string; note?: string | null; illustratedDefinitionId?: string };
    const current = await workflows.getWorkflow(workflowId);
    if (current.version !== input.expectedVersion) throw new CatalogError(409, "version_conflict", "This workflow changed. Refresh its current attachments before editing.", undefined, { currentVersion: current.version });
    const selected = current.definition.videos.find(v => v.artifactId === artifactId);
    if (!selected) throw new CatalogError(404, "not_found", "Video not found in the current workflow saved version.");
    if (metadata.illustratedDefinitionId) await workflows.getWorkflowDefinition(workflowId, metadata.illustratedDefinitionId);
    const eligibility = {
      sql: `${activeVideoWorkflow} JOIN workflow_definition_videos v ON v.definition_id=? AND v.artifact_id=?
        WHERE w.id=? AND w.version=? AND w.archived_at IS NULL AND a.archived_at IS NULL AND p.archived_at IS NULL
        AND (? IS NULL OR EXISTS (SELECT 1 FROM workflow_definitions WHERE id=? AND workflow_id=w.id))`,
      values: [current.definitionId, artifactId, workflowId, input.expectedVersion, metadata.illustratedDefinitionId ?? null, metadata.illustratedDefinitionId ?? null]
    };
    const { definitionId, version, attempt } = videoSnapshotAttempt(context, input.requestId, input.expectedVersion);
    const commands = [admitWorkflowMutation(context, input.requestId, operation, hash, { id: workflowId, version, definitionId }, attempt, eligibility.sql, eligibility.values),
      { sql: `UPDATE product_workflows SET version=version+1,updated_at=? WHERE id=? AND ${attempt.admitted}`, values: [attempt.now, workflowId, ...attempt.admission] },
      ...appendWorkflowDefinition(workflowId, definitionId, current.definition, current.definition, context.principal, attempt),
      detach ? { sql: `DELETE FROM workflow_definition_videos WHERE definition_id=? AND artifact_id=? AND ${attempt.admitted}`, values: [definitionId, artifactId, ...attempt.admission] } :
        { sql: `UPDATE workflow_definition_videos SET title=?,note=?,illustrated_definition_id=?,author=?,created_at=? WHERE definition_id=? AND artifact_id=? AND ${attempt.admitted}`,
          values: [metadata.title ?? selected.title, metadata.note === undefined ? selected.note : metadata.note, metadata.illustratedDefinitionId ?? selected.illustratedDefinitionId, context.principal, attempt.now, definitionId, artifactId, ...attempt.admission] }];
    const applied = await commitWorkflowMutation(store, context, commands, input.requestId, hash, attempt.nonce);
    if (applied) return applied;
    const latest = await workflows.getWorkflow(workflowId);
    if (latest.version !== input.expectedVersion) throw new CatalogError(409, "version_conflict", "This workflow changed. Earlier attachments are preserved; refresh before retrying.", undefined, { currentVersion: latest.version });
    throw new CatalogError(409, "parent_archived", "This workflow or an ancestor is archived.");
  }
  return { updateWorkflowVideo: (w: string, a: string, input: unknown) => mutate(w, a, input, false), detachWorkflowVideo: (w: string, a: string, input: unknown) => mutate(w, a, input, true) };
}
