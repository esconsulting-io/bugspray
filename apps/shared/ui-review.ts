import { z } from "zod";
import { passesRequestSchema } from "./check-passes.js";
import { clefMinConfidenceSchema, repositoryNameSchema, ruleSetNameSchema } from "./design-rule-sets.js";
import { expectedTransition, manifestRequestSchema, observedStateSchema, ruleSelectionChangeSchema } from "./design-rules.js";

/** Trace IDs are `trc_` plus a random suffix. */
export const uiRuleTraceIdSchema = z.string().regex(/^trc_[A-Za-z0-9_-]{8,64}$/);
/** Evidence IDs, scopes and project keys: lowercase letters, digits, `.`, `_` and `-`, up to 80 characters. */
export const evidenceKeySchema = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,79}$/);
const key = evidenceKeySchema;
const label = z.string().trim().min(1).max(200);
const visibleText = z.string().trim().min(1).max(1000);
const observedState = observedStateSchema;
const commitSha = z.string().regex(/^[a-f0-9]{40}$/);
// Decoded images stay at or below 2 MiB so four fit Clef's 8 MiB request budget.
const MAX_IMAGE_BASE64 = Math.ceil((2 * 1024 * 1024) / 3) * 4;
/** An inline evidence image: base64 PNG, JPEG or WebP, at most 2 MiB decoded. Shared by review_ui and blueprint checks. */
export const evidenceImageFields = {
  contentType: z.enum(["image/png", "image/jpeg", "image/webp"]),
  base64: z.string().min(4).max(MAX_IMAGE_BASE64).regex(/^[A-Za-z0-9+/]+={0,2}$/)
};
export const evidenceViewportSchema = z.strictObject({ width: z.number().int().positive(), height: z.number().int().positive() });
const uniqueIds = (items: { id: string }[]) => new Set(items.map(item => item.id)).size === items.length;
// Copy evidence repeats IDs across instances (one label/helper pair per field), so uniqueness is per instance.
const uniquePerInstance = (items: { id: string; instance?: string; state?: string }[]) =>
  new Set(items.map(item => JSON.stringify([item.instance ?? null, item.id, item.state ?? null]))).size === items.length;
/** Where a piece of copy appears, in words a designer would use, such as "Delivery settings dialog › Retry limit". */
const evidenceLocation = label;

export const uiReviewEvidenceSchema = z.strictObject({
  screen: label,
  scope: key,
  viewport: evidenceViewportSchema,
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
  // Visible text only (never closed dropdown options or hidden nodes). `instance` groups the pieces of one example,
  // such as one field's label and helper, so judge rules grade each example separately; `location` says where it is.
  text: z.array(z.strictObject({ id: key, text: visibleText, instance: key.optional(), location: evidenceLocation.optional() }))
    .max(48).refine(uniquePerInstance, "Text evidence IDs must be unique within an instance."),
  // Control states next to the copy, such as whether the Save button beside "No unsaved changes" is disabled.
  // Null means the state could not be measured.
  states: z.array(z.strictObject({ id: key, state: observedState, value: z.boolean().nullable(), instance: key.optional(), location: evidenceLocation.optional() }))
    .max(48).refine(uniquePerInstance, "Each control state is reported once per instance.").optional(),
  // Element screenshots for judge rules that request them. Use synthetic or shareable data only.
  images: z.array(z.strictObject({
    id: key,
    ...evidenceImageFields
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

const feedbackText = z.string().trim().min(1).max(400);
/** One recommendation in the plain-language feedback format: current → recommended. */
export const reviewerRecommendationSchema = z.strictObject({
  impact: z.enum(["big", "small"]),
  // Short fix type heading, such as Copy, Layout or Actions.
  fixType: z.string().trim().min(1).max(40),
  title: z.string().trim().min(1).max(120),
  location: evidenceLocation.optional(),
  current: z.strictObject({ kind: z.enum(["copy", "behavior"]), text: feedbackText }),
  recommended: z.strictObject({ kind: z.enum(["copy", "behavior", "guidance"]), text: feedbackText }),
  // The rule this follows from, if any: an agent-tier rule, or a probe, judge or lint rule Bugspray failed.
  ruleId: z.string().min(1).max(120).optional()
});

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
  // The check passes to grade, as in select_ui_rules. With a traceId they must be the trace's passes (omit them to use
  // the trace's); without one, omitted grades every pass. Rules in other passes come back deferred and are not graded.
  passes: passesRequestSchema.optional(),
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
  })).min(1).max(64).optional(),
  // The reviewing agent's own recommendations, such as a specific rewrite for copy a judge rule failed or the
  // outcome of an agent-tier check. Listed apart from Bugspray's automated findings. One that cites a rule
  // Bugspray did not fail (pass, unverified, not applicable) is refused with a notice, so low confidence never
  // turns into a change request.
  reviewerRecommendations: z.array(reviewerRecommendationSchema).min(1).max(24).optional()
});

export const selectUiRulesInputSchema = z.strictObject({
  project: key,
  repository: linkedRepository,
  change: ruleSelectionChangeSchema,
  manifests: manifestRequests.optional(),
  // The check passes to select rules for: shape, phone, keyboard, micro, refine (keyboard and micro) or all. Omitted
  // selects every pass. Rules in other passes come back under deferred, not in the tiers to run.
  passes: passesRequestSchema.optional()
});

const rule = z.strictObject({
  id: key,
  scope: key,
  // Plain-language feedback: P0/P1 are big things to fix, P2/P3 (the default) small things to improve.
  priority: z.enum(["P0", "P1", "P2", "P3"]).optional(),
  feedback: z.strictObject({ title: z.string().trim().min(1).max(120), fixType: z.string().trim().min(1).max(40).optional(),
    recommended: feedbackText.optional() }).optional(),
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
    requiredStates: z.array(z.strictObject({ id: key, state: observedState })).min(1).max(6).optional(),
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
  clefMinConfidence: clefMinConfidenceSchema.optional()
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
export type ReviewerRecommendation = z.infer<typeof reviewerRecommendationSchema>;
