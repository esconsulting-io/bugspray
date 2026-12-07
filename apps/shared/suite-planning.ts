import { z } from "zod";
import { planningCatalogSchema } from "./suite-planning-catalog.js";
import { registryBindingSchema, registryPath, registryScopeSchema } from "./suite-registry.js";

const text = z.string().trim().min(1).max(4000);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const commit = registryBindingSchema.shape.candidateCommit;
const id = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,99}$/);
const ids = z.array(id).max(100).refine(v => new Set(v).size === v.length, "Duplicate suite IDs.");
// An exact file, a directory/** or a **/*.ext suffix. Matched by matchesSelectionPath.
const selectionPath = z.string().trim().min(1).max(300).refine(v => {
  const base = v.startsWith("**/*.") ? null : v.endsWith("/**") ? v.slice(0, -3) : v;
  return base === null ? /^\*\*\/\*\.[A-Za-z0-9]{1,20}$/.test(v) : registryPath.safeParse(base).success;
}, "Use an exact file, directory/** or **/*.ext.");
export function matchesSelectionPath(path: string, pattern: string) {
  if (pattern.startsWith("**/*.")) return path.endsWith(pattern.slice(4));
  return pattern.endsWith("/**") ? path.startsWith(pattern.slice(0, -2)) : path === pattern;
}
export const selectionPathsSchema = z.array(selectionPath).max(100).refine(v => new Set(v).size === v.length, "Duplicate paths.");
// How far the model may narrow the registered selection. additive (default): the model can only add suites.
// shadow: compute what model_final would drop and record it, but run the additive selection.
// model_final: the model may drop path-matched suites it explicitly excludes. A protectedPaths change disables it.
// (Running no suite at all for a non-runtime change is the standing repository policy's nonRuntimePaths.)
export const suiteSelectionPolicySchema = z.object({
  mode: z.enum(["additive", "shadow", "model_final"]),
  protectedPaths: selectionPathsSchema
}).strict();
export const planningIdentitySchema = z.object({
  scope: registryScopeSchema,
  candidate: z.object({ baseCommit: commit, headCommit: commit }).strict(),
  inventory: registryBindingSchema,
  inventoryId: digest,
  inputDigest: digest,
  policyDigest: digest
}).strict();
export const planningInputSchema = z.object({
  schemaVersion: z.literal(1),
  version: text,
  scope: registryScopeSchema,
  candidate: planningIdentitySchema.shape.candidate,
  inventory: registryBindingSchema,
  inventoryId: digest,
  changes: z.array(z.object({ status: z.enum(["added", "modified", "renamed", "deleted"]), path: registryPath, oldPath: registryPath.optional() }).strict()
    .refine(v => v.status !== "renamed" || !!v.oldPath, "Renames require the former path.")).max(1000),
  acceptanceCriteria: z.array(text).max(100),
  catalog: planningCatalogSchema.optional(),
  providerSources: z.object({
    patches: z.array(z.object({ path: registryPath, patch: z.string().max(3500) }).strict()).max(100),
    acceptanceSources: z.array(z.object({ source: z.string().min(1).max(300), text: z.string().min(1).max(3500) }).strict()).max(30),
    sourceDigest: digest.optional(), gaps: z.array(z.string().min(1).max(400)).max(200).optional(),
    complete: z.boolean()
  }).strict().optional(),
  // Supplied by the trusted impact collector, never by the model. Unknowns broaden.
  uncertainties: z.array(z.enum(["shared_dependency", "hub_barrier", "unknown_impact", "missing_mapping", "missing_service", "incomplete_retrieval", "policy_change"])).max(30),
  evidence: z.array(z.object({ id: text, summary: text }).strict()).max(200).refine(v => new Set(v.map(e => e.id)).size === v.length, "Duplicate evidence IDs."),
  exactDefinitions: z.array(z.object({ workflowId: z.uuid(), definitionId: z.uuid() }).strict()).max(100),
  budgets: z.object({ planningTokens: z.number().int().min(1).max(128000), explorationSeconds: z.number().int().min(0).max(3600) }).strict()
}).strict();
// Load from trusted configuration/revision, separately from candidate source and model output.
export const suitePlanningPolicySchema = z.object({
  schemaVersion: z.literal(1), version: text, revision: commit, scope: registryScopeSchema,
  smokeSuiteIds: ids.refine(v => v.length > 0, "Mandatory smoke cannot be empty."),
  dependencySuiteIds: ids,
  fallbackSuiteIds: ids.refine(v => v.length > 0, "Fallback cannot be empty."),
  selection: suiteSelectionPolicySchema.optional()
}).strict();
export const suiteProposalSchema = z.object({
  schemaVersion: z.literal(1), identity: planningIdentitySchema,
  modelVersion: text, promptVersion: text,
  selections: z.array(z.object({ suiteId: id, reason: text, evidenceIds: z.array(text).min(1).max(30) }).strict()).max(100)
    .refine(v => new Set(v.map(s => s.suiteId)).size === v.length, "Duplicate selections."),
  advisoryScenarios: z.array(z.object({ description: text, evidenceIds: z.array(text).min(1).max(30) }).strict()).max(30),
  missingCoverage: z.array(text).max(100),
  // Path-matched suites the model judges unaffected. Only model_final applies them, and only to suites
  // whose sole reason is a registered change-path match.
  exclusions: z.array(z.object({ suiteId: id, reason: text, evidenceIds: z.array(text).min(1).max(30) }).strict()).max(100)
    .refine(v => new Set(v.map(s => s.suiteId)).size === v.length, "Duplicate exclusions.").optional()
}).strict();
export const suiteNarrowingSchema = z.object({
  mode: z.enum(["shadow", "model_final"]),
  // True only when model_final removed suites from selectedSuites.
  applied: z.boolean(),
  // Suites removed (model_final) or that would have been removed (shadow).
  droppedSuites: z.array(z.object({ suiteId: id, reason: text, evidenceIds: z.array(text) }).strict()).max(100),
  // Why narrowing was not allowed; empty when it was.
  notApplied: z.array(text).max(30)
}).strict();
export const suitePlanSchema = z.object({
  schemaVersion: z.literal(1), id: digest, identity: planningIdentitySchema,
  input: planningInputSchema, policy: suitePlanningPolicySchema, plannerIssues: z.array(text).max(300),
  mode: z.literal("observation"), status: z.literal("blocked"),
  selectedSuites: z.array(z.object({ suiteId: id, reasons: z.array(z.object({ source: z.enum(["trusted_mandatory_smoke", "trusted_explicit_dependency", "trusted_conservative_fallback", "registered_change_match", "planner"]), detail: text, evidenceIds: z.array(text) }).strict()), evidenceIds: z.array(text) }).strict()).max(100),
  // Observation requires the full inventory regardless of the proposed subset.
  observationSuiteIds: ids,
  fallback: z.boolean(), decisions: z.array(text), blockers: z.array(text), gaps: z.array(text),
  exactDefinitions: planningInputSchema.shape.exactDefinitions,
  advisoryScenarios: suiteProposalSchema.shape.advisoryScenarios,
  modelVersion: text.nullable(), promptVersion: text.nullable(),
  budgets: planningInputSchema.shape.budgets,
  narrowing: suiteNarrowingSchema.optional(),
  canSkip: z.literal(false), canAutoMerge: z.literal(false), executionEvidence: z.literal("not_run")
}).strict();
export type SuitePlanningInput = z.infer<typeof planningInputSchema>;
export type SuitePlanningPolicy = z.infer<typeof suitePlanningPolicySchema>;
export type PlanningIdentity = z.infer<typeof planningIdentitySchema>;
export type SuitePlan = z.infer<typeof suitePlanSchema>;
export type SuiteNarrowing = z.infer<typeof suiteNarrowingSchema>;
