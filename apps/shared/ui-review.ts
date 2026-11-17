import { z } from "zod";

const key = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,79}$/);
const label = z.string().trim().min(1).max(200);
const visibleText = z.string().trim().min(1).max(1000);
const observedState = z.enum(["visible", "focused"]);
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
    after: z.boolean().nullable()
  })).max(24).refine(uniqueIds, "Observation IDs must be unique."),
  text: z.array(z.strictObject({ id: key, text: visibleText }))
    .max(16).refine(uniqueIds, "Text evidence IDs must be unique.")
});

export const uiReviewInputSchema = z.strictObject({
  project: key,
  evidence: uiReviewEvidenceSchema,
  focus: label.optional()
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

const browserProbe = z.strictObject({
  id: key,
  state: observedState,
  before: z.boolean(),
  after: z.boolean()
});

const uiReviewRuleSchema = z.discriminatedUnion("method", [
  rule.extend({
    method: z.literal("browser"),
    probes: z.array(browserProbe).min(1).max(6).refine(uniqueIds, "Probe IDs must be unique.")
  }),
  rule.extend({
    method: z.literal("judge"),
    requiredText: z.array(key).min(1).max(6)
      .refine(fields => new Set(fields).size === fields.length, "Required text IDs must be unique.")
  }),
  rule.extend({ method: z.literal("unsupported"), reason: label })
]);

export const uiReviewProjectsSchema = z.array(z.strictObject({
  id: key,
  rules: z.array(uiReviewRuleSchema).min(1).max(16).refine(uniqueIds, "Rule IDs must be unique.")
})).min(1).max(12).refine(uniqueIds, "Project IDs must be unique.")
  .refine(config => new TextEncoder().encode(JSON.stringify(config)).length <= 5000,
    "UI review projects must fit within 5000 UTF-8 bytes.");

export type UiReviewEvidence = z.infer<typeof uiReviewEvidenceSchema>;
export type UiReviewInput = z.infer<typeof uiReviewInputSchema>;
export type UiReviewRule = z.infer<typeof uiReviewRuleSchema>;
export type UiReviewProjects = z.infer<typeof uiReviewProjectsSchema>;
