import { z } from "zod";
import { repositoryNameSchema, ruleSetNameSchema } from "./design-rule-sets.js";
import { expectedTransition, manifestRequestSchema, observedStateSchema, ruleSelectionChangeSchema } from "./design-rules.js";

/** Trace IDs are `trc_` plus a random suffix. */
export const uiRuleTraceIdSchema = z.string().regex(/^trc_[A-Za-z0-9_-]{8,64}$/);
const key = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,79}$/);
const label = z.string().trim().min(1).max(200);
const visibleText = z.string().trim().min(1).max(1000);
const observedState = observedStateSchema;
const commitSha = z.string().regex(/^[a-f0-9]{40}$/);
// Decoded images stay at or below 2 MiB so four fit Clef's 8 MiB request budget.
const MAX_IMAGE_BASE64 = Math.ceil((2 * 1024 * 1024) / 3) * 4;
const uniqueIds = (items: { id: string }[]) => new Set(items.map(item => item.id)).size === items.length;

export const uiReviewEvidenceSchema = z.strictObject({
  screen: label,
  scope: key,
  viewport: z.strictObject({ width: z.number().int().positive(), height: z.number().int().positive() }),
  observations: z.array(z.strictObject({
    id: key,
    action: label,
    target: label,
    state: observedState,
    // Null means the measurement or action could not be completed.
    before: z.boolean().nullable(),
    after: z.boolean().nullable(),
    // Stamped by a Bugspray canonical probe helper; rules enforced by a canonical probe require it.
    probe: z.strictObject({
      id: key,
      version: z.number().int().positive(),
      facts: z.record(z.string().regex(/^[a-z][A-Za-z0-9]{0,39}$/), z.union([z.boolean(), z.number(), z.string().max(200)]))
        .refine(facts => Object.keys(facts).length <= 12, "Probe facts are limited to 12 entries.").optional()
    }).optional()
  })).max(24).refine(uniqueIds, "Observation IDs must be unique."),
  text: z.array(z.strictObject({ id: key, text: visibleText }))
    .max(16).refine(uniqueIds, "Text evidence IDs must be unique."),
  // Element screenshots for judge rules that request them. Use synthetic or shareable data only.
  images: z.array(z.strictObject({
    id: key,
    contentType: z.enum(["image/png", "image/jpeg", "image/webp"]),
    base64: z.string().min(4).max(MAX_IMAGE_BASE64).regex(/^[A-Za-z0-9+/]+={0,2}$/)
  })).max(4).refine(uniqueIds, "Image evidence IDs must be unique.").optional()
});

/**
 * A local experiment: replace one rule set for this request with a pushed commit or submitted text. Name the
 * workspace rule set with `ruleSet`, or the repository it is bound to. Environment-configured projects use `repository`.
 */
const uiReviewManifestRequestSchema = z.strictObject({
  ...manifestRequestSchema.shape,
  ruleSet: ruleSetNameSchema.optional(),
  repository: manifestRequestSchema.shape.repository.optional()
})
  .refine(source => source.commit || source.content, "Provide a pushed commit or the manifest content.")
  .refine(source => source.ruleSet || source.repository, "Name the rule set (ruleSet) or its repository.");

const distinctBy = <T>(items: T[], key: (item: T) => string | undefined) => {
  const keys = items.map(key).filter(Boolean);
  return new Set(keys).size === keys.length;
};
const manifestRequests = z.array(uiReviewManifestRequestSchema).min(1).max(4)
  .refine(items => distinctBy(items, item => item.ruleSet), "List each rule set once.")
  .refine(items => distinctBy(items, item => item.repository?.toLowerCase()), "List each repository once.");

/**
 * The repository (owner/name) whose project link named `project`, as describe-ui-change.mjs prints it. Bugspray
 * records it on the project as last seen. Unrelated to manifests[].repository, which names a rule set's repository file.
 */
const linkedRepository = repositoryNameSchema.optional();

export const uiReviewInputSchema = z.strictObject({
  project: key,
  repository: linkedRepository,
  evidence: uiReviewEvidenceSchema,
  focus: label.optional(),
  // Rule-set and manifest-backed projects: the change selects which rules apply, or ruleIds names them.
  change: ruleSelectionChangeSchema.optional(),
  ruleIds: z.array(z.string().min(1).max(120)).min(1).max(32).optional(),
  manifests: manifestRequests.optional(),
  // The traceId select_ui_rules returned; review_ui appends its evidence and verdicts to that trace.
  traceId: uiRuleTraceIdSchema.optional(),
  // The lint step's result, per tool: the linter rule names it reported (empty when clean). Grades the lint rules
  // that tool covers as pass or fail, reported by the agent; a tool left out keeps its rules delegated.
  lint: z.array(z.strictObject({
    tool: z.enum(["eslint", "stylelint"]),
    failingRules: z.array(z.string().trim().min(1).max(120)).max(200)
  })).min(1).max(2).refine(items => new Set(items.map(item => item.tool)).size === items.length, "Report each lint tool once.").optional(),
  // Probe, judge and agent rules the change cannot affect, decided by the agent from its diff. Each is recorded
  // not_applicable with the reason, reported by the agent, and is not evaluated. Lint rules cannot be dismissed.
  dismissed: z.array(z.strictObject({
    ruleId: z.string().min(1).max(120),
    ruleSet: ruleSetNameSchema.optional(),
    reason: z.string().trim().min(8).max(240)
  })).min(1).max(64).optional()
});

export const selectUiRulesInputSchema = z.strictObject({
  project: key,
  repository: linkedRepository,
  change: ruleSelectionChangeSchema,
  manifests: manifestRequests.optional()
});

const rule = z.strictObject({
  id: key,
  scope: key,
  topics: z.array(label).max(6).optional(),
  criterion: z.string().trim().min(1).max(1000),
  source: z.strictObject({
    url: z.url({ protocol: /^https$/ }).max(512),
    revision: label
  })
});

const browserProbe = z.strictObject({ id: key, state: observedState, ...expectedTransition });

const uiReviewRuleSchema = z.discriminatedUnion("method", [
  rule.extend({
    method: z.literal("browser"),
    probes: z.array(browserProbe).min(1).max(6).refine(uniqueIds, "Probe IDs must be unique.")
  }),
  rule.extend({
    method: z.literal("judge"),
    requiredText: z.array(key).min(1).max(6)
      .refine(fields => new Set(fields).size === fields.length, "Required text IDs must be unique."),
    requiredImages: z.array(key).min(1).max(4).optional(),
    appliesWhen: label.optional()
  }),
  rule.extend({ method: z.literal("unsupported"), reason: label })
]);

// A repository-owned rule manifest read through the tenant's GitHub App installation at a pinned commit.
const manifestSourceSchema = z.strictObject({
  repository: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/).max(200),
  repositoryId: z.number().int().positive(),
  path: z.string().regex(/^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*\.json$/).max(300)
    .refine(value => !value.split("/").includes(".."), "Manifest paths stay inside the repository."),
  // Pin for a repository the agent does not have checked out (e.g. the shared design system).
  commit: commitSha.optional()
});

export const uiReviewProjectsSchema = z.array(z.strictObject({
  id: key,
  // Legacy hand-copied rules; kept as a fallback beside or instead of manifests.
  rules: z.array(uiReviewRuleSchema).min(1).max(16).refine(uniqueIds, "Rule IDs must be unique.").optional(),
  manifests: z.array(manifestSourceSchema).min(1).max(4)
    .refine(items => new Set(items.map(item => item.repository.toLowerCase())).size === items.length, "List each repository once.").optional(),
  // Clef decisions below this confidence are unverified.
  clefMinConfidence: z.number().min(0.5).max(0.99).optional()
}).refine(project => project.rules || project.manifests, "Configure rules, manifests, or both."))
  .min(1).max(12).refine(uniqueIds, "Project IDs must be unique.")
  .refine(config => new TextEncoder().encode(JSON.stringify(config)).length <= 5000,
    "UI review projects must fit within 5000 UTF-8 bytes.");

export type UiReviewEvidence = z.infer<typeof uiReviewEvidenceSchema>;
export type UiReviewInput = z.infer<typeof uiReviewInputSchema>;
export type UiReviewRule = z.infer<typeof uiReviewRuleSchema>;
export type UiReviewProjects = z.infer<typeof uiReviewProjectsSchema>;
export type UiReviewProject = UiReviewProjects[number];
export type UiReviewManifestSource = z.infer<typeof manifestSourceSchema>;
export type SelectUiRulesInput = z.infer<typeof selectUiRulesInputSchema>;
export type UiReviewManifestRequest = z.infer<typeof uiReviewManifestRequestSchema>;
export type UiReviewObservation = UiReviewEvidence["observations"][number];
