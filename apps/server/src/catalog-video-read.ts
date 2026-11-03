import type { CatalogStore } from "./catalog-store.js";
import { CatalogError } from "./catalog-common.js";
import type { WorkflowVideo } from "../../shared/catalog-videos.js";

export async function readWorkflowVideos(store: CatalogStore, workflowId: string, definitionId: string): Promise<WorkflowVideo[]> {
  const definition = (await store.all("SELECT id FROM workflow_definitions WHERE workflow_id = ? AND id = ?", [workflowId, definitionId]))[0];
  if (!definition) throw new CatalogError(404, "not_found", "Saved version not found in this workflow.");
  const rows = await store.all(`SELECT v.*, a.filename, a.mime_type, a.size_bytes, illustrated.sequence AS illustrated_sequence
    FROM workflow_definition_videos v JOIN artifacts a ON a.id = v.artifact_id
    JOIN workflow_definitions illustrated ON illustrated.id = v.illustrated_definition_id AND illustrated.workflow_id = ?
    WHERE v.definition_id = ? ORDER BY v.display_order, v.artifact_id`, [workflowId, definitionId]);
  return rows.map(r => ({ artifactId: String(r.artifact_id), illustratedDefinitionId: String(r.illustrated_definition_id), illustratedSequence: Number(r.illustrated_sequence),
    title: String(r.title), note: r.note === null ? null : String(r.note), capturedAt: r.captured_at === null ? null : String(r.captured_at), captureContext: r.capture_context === null ? null : String(r.capture_context),
    author: String(r.author), createdAt: String(r.created_at), filename: String(r.filename), mimeType: r.mime_type as WorkflowVideo["mimeType"], sizeBytes: Number(r.size_bytes), url: `/api/artifacts/${encodeURIComponent(String(r.artifact_id))}` }));
}
