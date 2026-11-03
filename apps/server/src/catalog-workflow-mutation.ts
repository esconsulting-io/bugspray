import { catalogNameKey, type WorkflowDefinition } from "../../shared/catalog.js";
import { catalogReceipt, catalogWriteError, type CatalogContext } from "./catalog-common.js";
import type { CatalogCommand, CatalogRow, CatalogStore } from "./catalog-store.js";

export function workflowMutationAttempt(context: CatalogContext, requestId: string) {
  const nonce = crypto.randomUUID();
  return { nonce, now: new Date().toISOString(), admission: [context.principal, requestId, nonce],
    admitted: "EXISTS (SELECT 1 FROM catalog_mutations WHERE principal = ? AND request_id = ? AND nonce = ?)" };
}
export async function workflowMutationResult(store: CatalogStore, context: CatalogContext, receipt: CatalogRow, replayed: boolean) {
  const id = String(receipt.result_id);
  const workflow = (await store.all("SELECT product_id FROM product_workflows WHERE id = ?", [id]))[0];
  return { result: { id, version: Number(receipt.result_version), definitionId: String(receipt.result_definition_id),
    url: new URL(`/products/${encodeURIComponent(String(workflow.product_id))}/workflows/${encodeURIComponent(id)}`, context.baseUrl).href }, replayed };
}
export function appendWorkflowDefinition(id: string, definitionId: string, previous: WorkflowDefinition,
  content: Pick<WorkflowDefinition, "name" | "behavior" | "expectedResult" | "prerequisites" | "steps">,
  author: string, attempt: ReturnType<typeof workflowMutationAttempt>): CatalogCommand[] {
  return [{
    sql: `INSERT INTO workflow_definitions(id,workflow_id,sequence,name,behavior,expected_result,prerequisites,steps_json,search_text,author,created_at)
      SELECT ?,?,?,?,?,?,?,?,?,?,? WHERE ${attempt.admitted}`,
    values: [definitionId, id, previous.sequence + 1, content.name, content.behavior, content.expectedResult, content.prerequisites, JSON.stringify(content.steps), catalogNameKey(`${content.name} ${content.behavior}`), author, attempt.now, ...attempt.admission]
  }, {
    // Copy descriptors, preserving which expectations the recording originally illustrated.
    // These associations and video bytes remain available to every earlier saved version.
    sql: `INSERT INTO workflow_definition_videos(definition_id,artifact_id,illustrated_definition_id,title,note,captured_at,capture_context,author,created_at,display_order)
      SELECT ?,artifact_id,illustrated_definition_id,title,note,captured_at,capture_context,author,created_at,display_order
      FROM workflow_definition_videos WHERE definition_id = ? AND ${attempt.admitted}`,
    values: [definitionId, previous.id, ...attempt.admission]
  }];
}

export function admitWorkflowMutation(context: CatalogContext, requestId: string, operation: string, hash: string,
  result: { id: string; version: number; definitionId: string }, attempt: ReturnType<typeof workflowMutationAttempt>,
  predicate: string, values: (string | number | null)[]): CatalogCommand {
  return {
    sql: `INSERT INTO catalog_mutations(principal,request_id,operation,request_hash,nonce,result_id,result_version,result_definition_id,created_at)
      SELECT ?,?,?,?,?,?,?,?,? WHERE EXISTS (${predicate})
      AND NOT EXISTS (SELECT 1 FROM catalog_mutations WHERE principal = ? AND request_id = ?)`,
    values: [context.principal, requestId, operation, hash, attempt.nonce, result.id, result.version, result.definitionId, attempt.now, ...values, context.principal, requestId]
  };
}

export async function commitWorkflowMutation(store: CatalogStore, context: CatalogContext, commands: CatalogCommand[], requestId: string, hash: string, nonce: string) {
  try { await store.batch(commands); }
  catch (error) { catalogWriteError(error, "product_workflows.area_id, product_workflows.name_key", "An active workflow already uses this name in this area.", "Choose a different workflow name."); }
  const receipt = await catalogReceipt(store, context.principal, requestId, hash);
  return receipt ? workflowMutationResult(store, context, receipt, receipt.nonce !== nonce) : null;
}
