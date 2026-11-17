import { z } from "zod";

/**
 * Repository-owned design rule manifest (contract version 1). Parsing is lenient about unknown optional
 * keys (they are stripped) so the owning repository can extend the format without breaking review. The manifest lives next to the design
 * prose in the owning repository; Bugspray reads it at a pinned commit rather than holding a copy.
 * Two optional `judge` fields (`appliesWhen`, `requiredImages`) are Bugspray extensions proposed back
 * to the contract; a manifest without them is a plain version 1 manifest.
 */
const ruleId = z.string().regex(/^[a-z0-9][a-z0-9-]*(?:\/[a-z0-9][a-z0-9-]*)+$/, "Rule IDs use <area>/<kebab-slug>.").max(120);
const evidenceId = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,79}$/);
const shortText = z.string().trim().min(1).max(200);
const longText = z.string().trim().min(1).max(4000);
const distinct = <T>(items: T[]) => new Set(items).size === items.length;

/** States Bugspray helpers can measure. Manifests may name others; those rules stay unverified. */
export const observedStateSchema = z.enum(["visible", "focused", "disabled", "present"]);
/** Expected measurement before and after a probe's action. */
export const expectedTransition = { before: z.boolean(), after: z.boolean() };
export const probeExpectationSchema = z.object({ observation: evidenceId, state: z.string().regex(/^[a-z][a-z-]{0,31}$/), ...expectedTransition });

const appliesToSchema = z.object({
  components: z.array(z.string().regex(/^[A-Z][A-Za-z0-9]{0,63}$/)).max(24).optional(),
  surfaces: z.array(z.enum(["table", "dialog", "form", "settings", "collection", "detail"])).max(6).optional(),
  paths: z.array(z.string().trim().min(1).max(200)).max(12).optional(),
  css: z.boolean().optional()
});

const base = {
  id: ruleId,
  summary: longText,
  // Path relative to the manifest plus the heading anchor holding the prose.
  // A manifest-relative prose file, or an https GitHub link when the prose lives in another repository.
  source: z.union([
    z.string().regex(/^[A-Za-z0-9._/-]+\.md(?:#[a-z0-9-]+)?$/).max(200),
    z.string().regex(/^https:\/\/github\.com\/[A-Za-z0-9._/-]+\.md(?:#[a-z0-9-]+)?$/).max(400)
  ])
    .refine(value => !value.split("#")[0].split("/").includes(".."), "Rule sources stay inside the manifest directory."),
  priority: z.enum(["P0", "P1", "P2", "P3"]),
  appliesTo: appliesToSchema.nullish().transform(value => value ?? undefined)
};

export const designRuleSchema = z.discriminatedUnion("enforcement", [
  z.object({ ...base, enforcement: z.literal("lint"), lint: z.object({ tool: z.enum(["eslint", "stylelint"]), rule: z.union([z.string().trim().min(1).max(120), z.array(z.string().trim().min(1).max(120)).min(1).max(12)]) }) }),
  z.object({ ...base, enforcement: z.literal("probe"), probe: z.object({
    id: evidenceId,
    steps: longText,
    expect: z.array(probeExpectationSchema).min(1).max(6).optional()
  }) }),
  z.object({ ...base, enforcement: z.literal("judge"), judge: z.object({
    criterion: longText,
    requiredText: z.array(evidenceId).min(1).max(6).refine(distinct, "Required text IDs must be unique."),
    // Extension: a yes/no question that decides whether the criterion applies at all (staged judging).
    appliesWhen: shortText.optional(),
    // Extension: element screenshots Clef should see alongside the text.
    requiredImages: z.array(evidenceId).min(1).max(4).refine(distinct, "Required image IDs must be unique.").optional()
  }) }),
  z.object({ ...base, enforcement: z.literal("agent"), agent: z.object({ check: longText }) })
]);

export const designRuleManifestSchema = z.object({
  version: z.literal(1),
  owner: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
  rules: z.array(designRuleSchema).min(1).max(200)
    .refine(rules => distinct(rules.map(rule => rule.id)), "Rule IDs must be unique.")
});

export type DesignRule = z.infer<typeof designRuleSchema>;
export type DesignRuleManifest = z.infer<typeof designRuleManifestSchema>;
export type ProbeExpectation = z.infer<typeof probeExpectationSchema>;

/**
 * Canonical probes Bugspray ships as Playwright helpers (`ui-review-probes.ts`). The catalog lives in
 * shared code so the server can verify a stamped observation against the same definition the helper
 * ran. Bump `version` whenever a helper's measurement changes; the server accepts listed versions only.
 */
export const canonicalProbes = {
  "row-opens-record": {
    version: 1,
    targets: {
      cell: "A noninteractive cell in the actionable row (not the name link).",
      destination: "A locator unique to the expected record's detail view.",
      keyboardTarget: "The row or opening control that should receive Tab focus.",
      cellControl: "An independent control inside a cell of another row (e.g. a switch); activating it must not open the record.",
      reset: "Callback returning to the collection between the three measurements (navigation only, no measurement)."
    },
    expect: [
      { observation: "record-detail", state: "visible", before: false, after: true },
      { observation: "record-detail-via-keyboard", state: "visible", before: false, after: true },
      { observation: "record-detail-from-cell-control", state: "visible", before: false, after: false }
    ]
  },
  "keyboard-opens-record": {
    version: 1,
    targets: { keyboardTarget: "The row or opening control that should receive Tab focus.", destination: "A locator unique to the expected record's detail view." },
    expect: [{ observation: "record-detail-via-keyboard", state: "visible", before: false, after: true }]
  },
  "destructive-opens-confirmation": {
    version: 1,
    targets: {
      trigger: "The destructive control (e.g. the Delete button for one record).",
      confirmation: "The confirmation dialog that should appear.",
      targetRecord: "The record the action would remove; it must still exist while confirmation is open."
    },
    expect: [
      { observation: "confirm-dialog", state: "visible", before: false, after: true },
      { observation: "target-record", state: "present", before: true, after: true }
    ]
  },
  "dialog-restores-focus": {
    version: 1,
    targets: { launcher: "The control that opens the dialog.", dialog: "The dialog.", dismiss: "The control that closes it, or \"Escape\"." },
    expect: [
      { observation: "dialog", state: "visible", before: true, after: false },
      { observation: "launcher", state: "focused", before: false, after: true }
    ]
  },
  // The Acorn manifest's name for the focus-return probe: same helper, launcher focus only.
  "dismiss-returns-focus": {
    version: 1,
    targets: { launcher: "The control that opens the surface.", dialog: "The dialog, drawer or panel.", dismiss: "The control that closes it, or \"Escape\"." },
    expect: [{ observation: "launcher", state: "focused", before: false, after: true }]
  },
  "disabled-when-unavailable": {
    version: 1,
    targets: { control: "The control whose action becomes unavailable.", makeUnavailable: "An arrangement callback that puts the app in the unavailable state (no measurement)." },
    expect: [{ observation: "control-disabled", state: "disabled", before: false, after: true }]
  }
} as const satisfies Record<string, { version: number; targets: Record<string, string>; expect: readonly ProbeExpectation[] }>;

export type CanonicalProbeId = keyof typeof canonicalProbes;
export const isCanonicalProbe = (id: string): id is CanonicalProbeId => Object.hasOwn(canonicalProbes, id);
/** Observation IDs a canonical helper emits are namespaced by probe so several probes share one bundle. */
export const probeObservationId = (probe: string, observation: string) => `${probe}.${observation}`;

const changedFile = z.string().trim().min(1).max(300)
  .refine(value => !value.startsWith("/") && !value.split("/").includes(".."), "Changed files are repository-relative paths.");

/** What the agent detected about its change. Bugspray never reads the uncommitted diff itself. */
export const ruleSelectionChangeSchema = z.strictObject({
  changedFiles: z.array(changedFile).min(1).max(300),
  components: z.array(z.string().regex(/^[A-Z][A-Za-z0-9]{0,63}$/)).max(48).optional(),
  surfaces: z.array(z.enum(["table", "dialog", "form", "settings", "collection", "detail"])).max(6).optional(),
  // Set when a Vue/Svelte single-file component's <style> block changed; stylesheet files are detected by extension.
  styleChanged: z.boolean().optional()
});

/** A manifest source for one request: the commit to read, or the manifest text itself (unverified provenance). */
export const manifestRequestSchema = z.strictObject({
  repository: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/).max(200),
  commit: z.string().regex(/^[a-f0-9]{40}$/, "Use a full 40-character commit SHA that exists on GitHub.").optional(),
  content: z.string().min(2).max(256 * 1024).optional()
}).refine(source => source.commit || source.content, "Provide a pushed commit or the manifest content.");

export type RuleSelectionChange = z.infer<typeof ruleSelectionChangeSchema>;
export type ManifestRequest = z.infer<typeof manifestRequestSchema>;
