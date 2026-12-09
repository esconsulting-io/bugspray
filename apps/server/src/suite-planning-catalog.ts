import type { CurrentWorkflowBatch, ExactDefinitionBatch } from "../../shared/catalog-retrieval.js";
import { planningCatalogSchema, type PlanningCatalog } from "../../shared/suite-planning-catalog.js";
import type { SuiteInventory } from "../../shared/suite-registry.js";

export type PlanningCatalogReader = {
  resolveCurrentWorkflows(input: { productId: string; workflowIds: string[] }): Promise<CurrentWorkflowBatch>;
  resolveWorkflowDefinitions(input: { productId: string; references: { workflowId: string; definitionId: string }[] }): Promise<ExactDefinitionBatch>;
};
// Sized for the 128k-token planning model (suite-planning-workers-ai-host.ts): agentflow maps 55 workflows, whose
// summaries and saved definitions overflowed the old 24 KB / 20-definition budget, so every plan lost its whole catalog.
export const CATALOG_PLANNING_LIMITS = { workflows: 100, definitions: 60, bytes: 96 * 1024, totalBytes: 128 * 1024, calls: 14 } as const;
// Read the real shared service, summaries first. Each bounded exact read preserves the requested
// ID even after edits/archival. Missing and out-of-product references remain indistinguishable.
/** Chunk reads in flight at once: enough to collapse a prepare's serial reads, few enough to stay gentle on D1. */
const DEFINITION_READ_CONCURRENCY = 6;
/** Runs the given reads at most `limit` at a time; a null slot stays null. Results keep their positions. */
async function settledWithLimit<T>(tasks: ((() => Promise<T>) | null)[], limit: number): Promise<(PromiseSettledResult<T> | null)[]> {
  const results: (PromiseSettledResult<T> | null)[] = tasks.map(() => null);
  let next = 0;
  const worker = async () => {
    while (next < tasks.length) {
      const position = next++, task = tasks[position];
      if (!task) continue;
      try { results[position] = { status: "fulfilled", value: await task() }; }
      catch (reason) { results[position] = { status: "rejected", reason }; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker));
  return results;
}
export async function readPlanningCatalog(reader: PlanningCatalogReader, inventory: SuiteInventory,
  pinned: { workflowId: string; definitionId: string }[] = []): Promise<PlanningCatalog> {
  const scope = { workspaceId: inventory.workspaceId, repository: inventory.repository, productId: inventory.productId };
  const ids = [...new Set(inventory.manifest.suites.flatMap(s => s.workflowIds))].sort();
  if (new Set(pinned.map(p => p.workflowId)).size !== pinned.length || pinned.some(p => !ids.includes(p.workflowId))) throw new Error("invalid_pinned_reference_set");
  const result: PlanningCatalog = { scope, status: ids.length > CATALOG_PLANNING_LIMITS.workflows ? "budget_exhausted" : "available", omittedWorkflowCount: Math.max(0, ids.length - CATALOG_PLANNING_LIMITS.workflows), items: [] };
  let bytes = 0, details = 0;
  try {
    for (let offset = 0; offset < Math.min(ids.length, CATALOG_PLANNING_LIMITS.workflows); offset += 50) {
      const requested = ids.slice(offset, offset + 50);
      const batch = await reader.resolveCurrentWorkflows({ productId: scope.productId, workflowIds: requested });
      if (batch.productId !== scope.productId || batch.items.length !== requested.length) throw new Error("catalog_batch_mismatch");
      for (const [index, item] of batch.items.entries()) {
        if (item.workflowId !== requested[index]) throw new Error("catalog_reference_mismatch");
        const saved = pinned.find(p => p.workflowId === item.workflowId);
        const entry: PlanningCatalog["items"][number] = { workflowId: item.workflowId, definitionId: saved?.definitionId ?? null, status: "unavailable" };
        if ("workflow" in item) {
          const w = item.workflow;
          if (w.id !== item.workflowId || w.productId !== scope.productId) throw new Error("catalog_scope_mismatch");
          entry.definitionId ??= w.definitionId;
          entry.status = item.status;
          entry.summary = { name: w.name, areaId: w.areaId, areaName: w.areaName, currentDefinitionId: w.definitionId, effectiveArchived: w.effectiveArchived };
        }
        result.items.push(entry);
      }
    }
    const readable = result.items.filter(i => i.summary && i.definitionId);
    // Chunks within the definition budget are read concurrently (one after another, ~60 definitions cost
    // ~30s per prepare on agentflow), then applied in order, so budgets and the first failure act as before.
    const chunks: { chunk: typeof readable; within: boolean }[] = [];
    for (let offset = 0; offset < readable.length; offset += 5) {
      const chunk = readable.slice(offset, offset + 5), within = details + chunk.length <= CATALOG_PLANNING_LIMITS.definitions;
      if (within) details += chunk.length;
      chunks.push({ chunk, within });
    }
    const reads = await settledWithLimit(chunks.map(({ chunk, within }) => within
      ? () => reader.resolveWorkflowDefinitions({ productId: scope.productId, references: chunk.map(i => ({ workflowId: i.workflowId, definitionId: i.definitionId! })) })
      : null), DEFINITION_READ_CONCURRENCY);
    for (const [position, { chunk, within }] of chunks.entries()) {
      if (!within) { chunk.forEach(i => { i.status = "budget_exhausted"; }); result.status = "budget_exhausted"; continue; }
      const read = reads[position]!;
      if (read.status === "rejected") throw read.reason;
      const batch = read.value;
      if (batch.productId !== scope.productId || batch.items.length !== chunk.length) throw new Error("catalog_batch_mismatch");
      for (const [index, item] of batch.items.entries()) {
        const entry = chunk[index];
        if (item.workflowId !== entry.workflowId || item.definitionId !== entry.definitionId) throw new Error("catalog_reference_mismatch");
        if (!("definition" in item)) { entry.status = "unavailable"; continue; }
        if (item.workflow.id !== entry.workflowId || item.workflow.productId !== scope.productId || item.definition.workflowId !== entry.workflowId || item.definition.id !== entry.definitionId) throw new Error("catalog_definition_mismatch");
        const { id, workflowId, sequence, name, behavior, expectedResult, prerequisites, steps } = item.definition;
        const definition = { id, workflowId, sequence, name, behavior, expectedResult, prerequisites, steps };
        const size = new TextEncoder().encode(JSON.stringify(definition)).length;
        if (bytes + size > CATALOG_PLANNING_LIMITS.bytes) { entry.status = "budget_exhausted"; result.status = "budget_exhausted"; continue; }
        bytes += size; entry.definition = definition; entry.status = item.status; entry.videoIds = item.definition.videos.map(v => v.artifactId);
      }
    }
  } catch { result.status = "unavailable"; }
  if (new TextEncoder().encode(JSON.stringify(result)).length > CATALOG_PLANNING_LIMITS.totalBytes) {
    return { scope, status: "budget_exhausted", items: [], omittedWorkflowCount: ids.length };
  }
  return planningCatalogSchema.parse(result);
}
