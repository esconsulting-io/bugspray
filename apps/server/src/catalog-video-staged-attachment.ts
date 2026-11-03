import { attachStagedWorkflowVideoSchema } from "../../shared/catalog-video-transfers.js";
import { catalogReceipt, parseCatalog, CatalogError } from "./catalog-common.js";
import type { CatalogStore } from "./catalog-store.js";
import type { CatalogVideoContext, consumeCatalogVideo } from "./catalog-videos.js";
import type { workflowCatalog } from "./catalog-workflows.js";
import { catalogTransferHash, ownedCatalogVideoUpload } from "./catalog-video-transfers.js";
import { workflowMutationResult } from "./catalog-workflow-mutation.js";
export async function attachStagedCatalogVideo(store: CatalogStore, context: CatalogVideoContext, workflowId: string, raw: unknown, workflows: ReturnType<typeof workflowCatalog>, consume: typeof consumeCatalogVideo) {
  if (!context.canWrite) throw new CatalogError(403,"forbidden","Your Bugspray role cannot attach reference videos.");
  const input=parseCatalog(attachStagedWorkflowVideoSchema,raw);
  const hash=await catalogTransferHash({operation:"attach_staged_workflow_video",workflowId,requestId:input.requestId,expectedVersion:input.expectedVersion,uploadId:input.uploadId,title:input.title,note:input.note??null,illustratedDefinitionId:input.illustratedDefinitionId??null,capturedAt:input.capturedAt??null,captureContext:input.captureContext??null});
  const receipt=await catalogReceipt(store,context.principal,input.requestId,hash);
  if (receipt) return workflowMutationResult(store,context,receipt,true);
  const upload=await ownedCatalogVideoUpload(store,context,workflowId,input.uploadId);
  if (upload.state!=="completed") throw new CatalogError(409,"upload_not_ready","Only a completed, unconsumed upload can be attached.");
  const current=await workflows.getWorkflow(workflowId);
  if (input.illustratedDefinitionId) await workflows.getWorkflowDefinition(workflowId,input.illustratedDefinitionId);
  try { return await consume(store,context,workflowId,input.uploadId,input,hash,current); }
  catch (error) { await ownedCatalogVideoUpload(store,context,workflowId,input.uploadId); throw error; }
}
