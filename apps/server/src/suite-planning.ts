import type { PlannerOutcome } from "../../shared/suite-plan-bridge.js";
import { planningCatalogSchema, type PlanningCatalog } from "../../shared/suite-planning-catalog.js";
import { matchesSelectionPath, planningInputSchema, suitePlanningPolicySchema, suiteProposalSchema, suitePlanSchema, type PlanningIdentity, type SuiteNarrowing, type SuitePlan, type SuitePlanningInput } from "../../shared/suite-planning.js";
import type { RegistryBinding, SuiteInventory, SuiteManifest } from "../../shared/suite-registry.js";
import { registryDigest, SuiteRegistryError } from "./suite-registry.js";

// Hash canonical JSON so object insertion order never changes a plan's identity.
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") return `{${Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  return JSON.stringify(value);
}
export const planningDigest = (value: unknown) => registryDigest(canonical(value));
export async function suitePlanningIdentity(rawInput: unknown, rawPolicy: unknown): Promise<PlanningIdentity> {
  const input = planningInputSchema.parse(rawInput);
  const policy = suitePlanningPolicySchema.parse(rawPolicy);
  return { scope: input.scope, candidate: input.candidate, inventory: input.inventory, inventoryId: input.inventoryId,
    inputDigest: await planningDigest(input), policyDigest: await planningDigest(policy) };
}
export function freezePlanningSnapshot<T>(value: T): T {
  if (value && typeof value === "object") { Object.values(value).forEach(freezePlanningSnapshot); Object.freeze(value); }
  return value;
}

// Registry is a scope-bound trusted reader, normally createSuiteRegistry(...).read.
// No model, source commands, locators, routes or dispatch are executed here.
// Plan blockers that only mean the planner fell back to trusted policy; a fallback plan with these alone may run.
export const PLANNER_FALLBACK_BLOCKERS: ReadonlySet<string> = new Set(["observation_execution_not_authorized", "planner_unavailable", "planner_budget_exhausted", "invalid_planner_output", "sampling_host_unavailable", "request_budget_exhausted", "response_budget_exhausted", "model_timeout", "model_incomplete_response", "model_or_input_failure"]);

// Every path a change touches, including a rename's former path.
export const changedPaths = (changes: SuitePlanningInput["changes"]) => [...new Set(changes.flatMap(c => [c.path, ...(c.oldPath ? [c.oldPath] : [])]))];

/** Registered suites whose declared change paths match the change, with the paths that matched. */
export function registeredChangeMatches(changes: SuitePlanningInput["changes"], suites: Pick<SuiteManifest["suites"][number], "id" | "changePaths">[]) {
  const paths = changedPaths(changes);
  return suites.flatMap(suite => {
    const matches = paths.filter(path => suite.changePaths?.some(pattern => matchesSelectionPath(path, pattern)));
    return matches.length ? [{ suiteId: suite.id, paths: matches }] : [];
  });
}

// Uncertainties that do not stop narrowing. unknown_impact and missing_service are added to every plan by the
// coordinator and carry no per-change signal. policy_change is a filename heuristic (any test file, .github,
// package.json); under shadow/model_final the tenant's explicit protectedPaths decide instead. Any other
// uncertainty stops narrowing. All of them still add the trusted fallback suites as before.
const NARROWING_NEUTRAL_UNCERTAINTIES: ReadonlySet<string> = new Set(["unknown_impact", "missing_service", "policy_change"]);

// Changed paths that can affect every suite at once: dependencies, CI and Bugspray's own config, and the test
// runner setup. Unlike test files (also policy_change), these keep the conservative fallback.
const FILE_LIST_GAPS = new Set(["changed_file_budget_exhausted", "changed_file_response_budget_exhausted"]);
const fileListCutOff = (input: SuitePlanningInput) => (input.providerSources?.gaps ?? []).some(g => FILE_LIST_GAPS.has(g));

const GLOBAL_CHANGE = /(^|\/)(\.bugspray|\.github\/actions)\/|(^|\/)(package\.json|pnpm-lock\.yaml|package-lock\.json|yarn\.lock|bun\.lockb?|[^/]*lockfile[^/]*|pyproject\.toml|poetry\.lock|uv\.lock|requirements[^/]*\.txt|Dockerfile[^/]*|docker-compose[^/]*\.ya?ml|(vitest|playwright|jest)\.config\.[cm]?[jt]s)$/;

/**
 * Whether the trusted fallback runs. It answers "can the plan be trusted?", not "is anything uncertain?": the
 * coordinator marks every plan unknown_impact and missing_service, and most PRs carry no ticket acceptance criteria,
 * so treating those as doubt ran every fallback suite on every PR. Without real doubt the plan runs smoke,
 * dependencies, registered path matches and the model's own picks.
 */
export function fallbackDoubts(input: SuitePlanningInput, uncertainties: readonly string[], runnerWorkflows?: ReadonlySet<string>): string[] {
  // A workflow file reaches the suites only if it runs them: the inventory's runner workflows. Others (unit-test CI,
  // CODEOWNERS, dependabot) cannot change a registered suite's result. Without an inventory every workflow counts.
  const global = (p: string) => GLOBAL_CHANGE.test(p) || (p.startsWith(".github/workflows/") && (!runnerWorkflows || runnerWorkflows.has(p)));
  const doubts = new Set<string>();
  for (const u of uncertainties) {
    if (u === "unknown_impact" || u === "missing_service") continue;
    // incomplete_retrieval also means "no acceptance criteria" or "a patch too large to quote"; only a changed-file
    // list that was cut off is doubt, because then path matching cannot see every change.
    if (u === "incomplete_retrieval" && !fileListCutOff(input)) continue;
    // policy_change also fires on test files; only a change that can reach every suite is doubt.
    if (u === "policy_change" && !changedPaths(input.changes).some(global)) continue;
    doubts.add(u);
  }
  // Former consumers cannot be inferred from head-only analysis: renames, deletions and an empty change list stay doubt.
  if (!input.changes.length || input.changes.some(c => c.status === "renamed" || c.status === "deleted")) doubts.add("unknown_impact");
  return [...doubts];
}

export async function planSuites(options: {
  input: unknown; policy: unknown;
  readInventory: (binding: RegistryBinding) => Promise<SuiteInventory>;
  readCatalog?: (inventory: SuiteInventory) => Promise<PlanningCatalog>;
  planner: PlannerOutcome;
}) {
  const input = planningInputSchema.parse(options.input);
  const policy = suitePlanningPolicySchema.parse(options.policy);
  const identity = await suitePlanningIdentity(input, policy);
  const blockers: string[] = ["observation_execution_not_authorized"];
  const gaps: string[] = [];
  gaps.push(...(input.providerSources?.gaps ?? []));
  if (!input.acceptanceCriteria.length) gaps.push("missing_acceptance_source");
  const decisions: string[] = [];
  let inventory: SuiteInventory | undefined;
  if (canonical(policy.scope) !== canonical(input.scope)) blockers.push("policy_scope_mismatch");
  if (input.candidate.headCommit !== input.inventory.candidateCommit) blockers.push("stale_candidate");
  try {
    const snapshot = await options.readInventory(input.inventory);
    if (snapshot.id !== input.inventoryId || canonical({ workspaceId: snapshot.workspaceId, repository: snapshot.repository, productId: snapshot.productId }) !== canonical(input.scope)
      || canonical({ candidateCommit: snapshot.candidateCommit, manifestPath: snapshot.manifestPath, manifestDigest: snapshot.manifestDigest }) !== canonical(input.inventory)) blockers.push("stale_inventory");
    else if (!blockers.includes("stale_candidate") && !blockers.includes("policy_scope_mismatch")) inventory = snapshot;
  } catch (error) {
    blockers.push(error instanceof SuiteRegistryError ? `inventory_${error.code}` : "inventory_unavailable");
  }
  let catalog: PlanningCatalog | undefined;
  if (inventory && options.readCatalog) {
    try {
      const snapshot = planningCatalogSchema.parse(await options.readCatalog(inventory));
      if (canonical(snapshot.scope) !== canonical(input.scope)) blockers.push("catalog_scope_mismatch");
      else if (!input.catalog || canonical(snapshot) !== canonical(input.catalog)) blockers.push("stale_catalog_snapshot");
      else catalog = snapshot;
    } catch { blockers.push("catalog_unavailable"); }
  }
  if (!catalog) {
    blockers.push(options.readCatalog ? "catalog_unavailable" : "catalog_resolution_pending_syn_1427");
    gaps.push("Live catalog existence, membership, lifecycle and definition resolution are unverified.");
  } else {
    if (catalog.status !== "available") blockers.push(`catalog_${catalog.status}`);
    if (catalog.omittedWorkflowCount) gaps.push(`catalog_references_not_retrieved:${catalog.omittedWorkflowCount}`);
    for (const item of catalog.items) {
      if (item.status !== "resolved" || !item.definition) {
        blockers.push(`catalog_reference_${item.status === "resolved" ? "unavailable" : item.status}`);
        gaps.push(`catalog_${item.status}:${item.workflowId}:${item.definitionId ?? "unknown"}`);
      }
    }
    const expected = inventory!.manifest.suites.flatMap(s => s.workflowIds);
    if (expected.some(id => !catalog.items.some(i => i.workflowId === id))) blockers.push("catalog_reference_unavailable");
    const exact = catalog.items.filter(i => i.definition).map(i => ({ workflowId: i.workflowId, definitionId: i.definitionId! }));
    if (canonical(exact) !== canonical(input.exactDefinitions)) blockers.push("stale_catalog_snapshot");
  }
  const suites = new Map(inventory?.manifest.suites.map(s => [s.id, s]) ?? []);
  const evidence = new Set(input.evidence.map(e => e.id));
  const parsed = options.planner.status === "available" ? suiteProposalSchema.safeParse(options.planner.output) : null;
  let proposal = parsed?.success ? parsed.data : undefined;
  const plannerIssues: string[] = parsed && !parsed.success
    ? parsed.error.issues.slice(0, 100).map(i => `${i.path.join(".") || "proposal"}: ${i.message}`.slice(0, 4000).trim()) : options.planner.status !== "available" && options.planner.reason ? [options.planner.reason] : [];
  if (proposal) {
    if (canonical(proposal.identity) !== canonical(identity)) plannerIssues.push("stale_candidate_input_inventory_or_policy");
    for (const selection of proposal.selections) if (!suites.has(selection.suiteId)) plannerIssues.push(`unknown_suite:${selection.suiteId}`);
    for (const exclusion of proposal.exclusions ?? []) {
      if (!suites.has(exclusion.suiteId)) plannerIssues.push(`unknown_suite:${exclusion.suiteId}`);
      if (proposal.selections.some(s => s.suiteId === exclusion.suiteId)) plannerIssues.push(`selected_and_excluded:${exclusion.suiteId}`);
    }
    for (const item of [...proposal.selections, ...proposal.advisoryScenarios, ...(proposal.exclusions ?? [])]) {
      for (const id of item.evidenceIds) if (!evidence.has(id)) plannerIssues.push(`unknown_evidence:${id}`);
    }
    if (plannerIssues.length) proposal = undefined;
  }
  if (!proposal) {
    blockers.push(options.planner.status === "available" ? "invalid_planner_output" : `planner_${options.planner.status}`);
    if (options.planner.status !== "available" && options.planner.reason) blockers.push(options.planner.reason);
  }
  const uncertainties = [...input.uncertainties];
  if ([...suites.values()].some(s => !s.workflowIds.length)) uncertainties.push("missing_mapping");
  if (!input.acceptanceCriteria.length) uncertainties.push("incomplete_retrieval");
  // Former consumers cannot be inferred from head-only analysis in this foundation.
  if (!input.changes.length || input.changes.some(c => c.status === "renamed" || c.status === "deleted")) uncertainties.push("unknown_impact");
  if (!proposal) decisions.push(options.planner.status === "available" ? "invalid_planner_output" : options.planner.status);
  const doubts = fallbackDoubts(input, uncertainties, inventory && new Set(inventory.manifest.suites.map(s => s.runner.workflow)));
  // Uncertainties that are not doubt are still recorded, as notes rather than broadening.
  new Set(uncertainties).forEach(u => decisions.push(doubts.includes(u) ? `broaden:${u}` : `noted:${u}`));
  doubts.forEach(u => decisions.push(`broaden:${u}`));
  const fallback = !proposal || doubts.length > 0 || !catalog || blockers.some(b => b !== "observation_execution_not_authorized");
  if (!catalog) decisions.push("broaden:catalog_unavailable");
  if (blockers.some(b => b.startsWith("catalog_"))) decisions.push("broaden:catalog_gaps");
  // A plan proposes observation only; CI coordination owns any later execution authorization.
  decisions.push("observation_only_no_dispatch_authorization");
  const selected = new Map<string, SuitePlan["selectedSuites"][number]>();
  function select(id: string, source: SuitePlan["selectedSuites"][number]["reasons"][number]["source"], detail: string, evidenceIds: string[] = []) {
    if (!suites.has(id)) { blockers.push(`required_suite_unavailable:${id}`); return; }
    const entry = selected.get(id) ?? { suiteId: id, reasons: [], evidenceIds: [] };
    entry.reasons.push({ source, detail, evidenceIds }); entry.evidenceIds = [...new Set([...entry.evidenceIds, ...evidenceIds])]; selected.set(id, entry);
  }
  policy.smokeSuiteIds.forEach(id => select(id, "trusted_mandatory_smoke", "Required by trusted smoke policy; planner cannot remove it."));
  policy.dependencySuiteIds.forEach(id => select(id, "trusted_explicit_dependency", "Required by trusted explicit dependency policy; planner cannot remove it."));
  // The immutable imported declaration can only add registered suites. Matching
  // is deterministic even when sampling fails or proposes an empty selection.
  // Renames retain former consumers; deleted paths still trigger their suites.
  for (const match of registeredChangeMatches(input.changes, [...suites.values()])) select(match.suiteId, "registered_change_match", `Registered change paths matched: ${match.paths.slice(0, 8).join(', ')}`);
  if (fallback) policy.fallbackSuiteIds.forEach(id => select(id, "trusted_conservative_fallback", "Trusted broader validation required; see recorded uncertainty and broadening decisions."));
  proposal?.selections.forEach(s => select(s.suiteId, "planner", s.reason, s.evidenceIds));
  const narrowing = narrow();
  if (narrowing?.applied) {
    for (const dropped of narrowing.droppedSuites) selected.delete(dropped.suiteId);
    decisions.push("narrow:model_final");
  }
  // Decides what model_final drops. Fails closed: any doubt leaves the additive selection untouched.
  function narrow(): SuiteNarrowing | undefined {
    const mode = policy.selection?.mode ?? "additive";
    if (mode === "additive") return undefined;
    const notApplied: string[] = [];
    if (!input.changes.length) notApplied.push("no_changed_paths");
    if (input.changes.some(c => c.status === "renamed" || c.status === "deleted")) notApplied.push("renamed_or_deleted_paths");
    if (input.providerSources && !input.providerSources.complete) notApplied.push("incomplete_change_retrieval");
    if (!catalog) notApplied.push("catalog_unavailable");
    if (blockers.some(b => b !== "observation_execution_not_authorized" && !PLANNER_FALLBACK_BLOCKERS.has(b))) notApplied.push("plan_blocked");
    for (const u of new Set(uncertainties)) if (!NARROWING_NEUTRAL_UNCERTAINTIES.has(u)) notApplied.push(`uncertainty_${u}`);
    if (changedPaths(input.changes).some(p => policy.selection!.protectedPaths.some(pattern => matchesSelectionPath(p, pattern)))) notApplied.push("protected_path_changed");
    if (!proposal) notApplied.push("planner_output_unavailable");
    const droppedSuites: SuiteNarrowing["droppedSuites"] = [];
    if (!notApplied.length) for (const exclusion of proposal!.exclusions ?? []) {
      const entry = selected.get(exclusion.suiteId);
      // Trusted smoke, dependency, fallback and the model's own selections are never dropped.
      if (entry && entry.reasons.every(r => r.source === "registered_change_match")) droppedSuites.push({ suiteId: exclusion.suiteId, reason: exclusion.reason, evidenceIds: exclusion.evidenceIds });
    }
    return { mode, applied: mode === "model_final" && droppedSuites.length > 0, droppedSuites, notApplied: [...new Set(notApplied)].slice(0, 30) };
  }
  if (!suites.size) blockers.push("empty_or_unavailable_inventory");
  for (const suite of suites.values()) {
    if (!suite.workflowIds.length) gaps.push(`missing_workflow_mapping:${suite.id}`);
    for (const workflowId of suite.workflowIds) if (!input.exactDefinitions.some(d => d.workflowId === workflowId)) gaps.push(`missing_exact_definition:${workflowId}`);
  }
  const body = {
    schemaVersion: 1 as const, identity, input, policy, plannerIssues: [...new Set(plannerIssues)].slice(0, 300), mode: "observation" as const, status: "blocked" as const,
    selectedSuites: [...selected.values()].sort((a, b) => a.suiteId < b.suiteId ? -1 : 1),
    observationSuiteIds: [...suites.keys()].sort(), fallback, decisions: [...new Set(decisions)], blockers: [...new Set(blockers)],
    gaps: [...new Set([...gaps, ...(proposal?.missingCoverage ?? [])])], exactDefinitions: catalog ? catalog.items.filter(i => i.definition).map(i => ({ workflowId: i.workflowId, definitionId: i.definitionId! })) : input.exactDefinitions,
    advisoryScenarios: proposal?.advisoryScenarios ?? [], modelVersion: parsed?.success ? parsed.data.modelVersion : options.planner.status !== "available" ? options.planner.modelVersion ?? null : null,
    promptVersion: parsed?.success ? parsed.data.promptVersion : options.planner.status !== "available" ? options.planner.promptVersion ?? null : null,
    budgets: input.budgets, ...(narrowing ? { narrowing } : {}), canSkip: false as const, canAutoMerge: false as const, executionEvidence: "not_run" as const
  };
  return freezePlanningSnapshot(suitePlanSchema.parse({ ...body, id: await planningDigest(body) }));
}
