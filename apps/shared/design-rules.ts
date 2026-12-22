import { z } from "zod";
import { checkPassSchema } from "./check-passes.js";
import { contextGapSchema, MAX_APP_MAP_REGIONS, regionFactsSchema, regionKindSchema, reviewTargetSchema } from "./app-map.js";
import { componentNameSchema, packageNameSchema, releaseVersionSchema, surfaceKeySchema } from "./ui-change-detection.js";

/**
 * Repository-owned design rule manifest (contract version 1). Parsing is lenient about unknown optional
 * keys (they are stripped) so the owning repository can extend the format without breaking review. The manifest lives next to the design
 * prose in the owning repository; Bugspray reads it at a pinned commit rather than holding a copy.
 * Two optional `judge` fields (`appliesWhen`, `requiredImages`) and the rule's `explanation` are Bugspray extensions
 * proposed back to the contract; a manifest without them is a plain version 1 manifest.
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
  components: z.array(componentNameSchema).max(24).optional(),
  // Open keys: a project's change detection settings name its own surfaces (Acorn uses table, dialog, form, settings, collection, detail).
  surfaces: z.array(surfaceKeySchema).max(6).optional(),
  paths: z.array(z.string().trim().min(1).max(200)).max(12).optional(),
  css: z.boolean().optional(),
  // Regions from the repository's app map: a target matches when its kind equals `kind` (if given) and its facts
  // include every listed fact, e.g. { kind: "drawer", facts: { saves: "itself" } }. Without an app map in the
  // change these conditions are set aside and the rule is selected as it would be without them.
  regions: z.array(z.object({ kind: regionKindSchema.optional(), facts: regionFactsSchema.optional() })
    .refine(value => value.kind || Object.keys(value.facts ?? {}).length, "A region condition names a kind, facts or both.")).max(6).optional(),
  // any (the default): one matching condition is enough. all: every kind of condition the rule lists (components,
  // surfaces, paths, css, regions) must match at least once, e.g. a Disclosure on a form, not any form.
  match: z.enum(["any", "all"]).optional()
});

const base = {
  id: ruleId,
  summary: longText,
  // Extension: a plain-English explainer for people reading the rules page, written for someone who does not know the
  // enforcement tiers. Two to four short sentences: what the rule asks for, why it matters to the user, one
  // "for example". Agents keep reading summary and the tier fields; pages fall back to summary when this is absent.
  explanation: z.string().trim().min(1).max(1000).optional(),
  // Path relative to the manifest plus the heading anchor holding the prose.
  // A manifest-relative prose file, or an https GitHub link when the prose lives in another repository.
  source: z.union([
    z.string().regex(/^[A-Za-z0-9._/-]+\.md(?:#[a-z0-9-]+)?$/).max(200),
    z.string().regex(/^https:\/\/github\.com\/[A-Za-z0-9._/-]+\.md(?:#[a-z0-9-]+)?$/).max(400)
  ])
    .refine(value => !value.split("#")[0].split("/").includes(".."), "Rule sources stay inside the manifest directory."),
  priority: z.enum(["P0", "P1", "P2", "P3"]),
  // Extension: the check pass the rule runs in (shape, phone, keyboard or micro). Without it a probe rule follows its
  // probe (focus and keyboard probes keyboard, row and disabled-control probes micro, a narrow-width probe phone) and
  // every other rule is shape. A rule outside the passes a request names is deferred, not graded.
  pass: checkPassSchema.optional(),
  appliesTo: appliesToSchema.nullish().transform(value => value ?? undefined),
  // Extension: how a failure reads in review_ui's plain-language feedback. Without it the feedback uses the
  // summary as the title and recommendation, and derives the fix type from the rule ID's area.
  feedback: z.object({
    title: z.string().trim().min(1).max(120),
    fixType: z.string().trim().min(1).max(40).optional(),
    recommended: z.string().trim().min(1).max(400).optional()
  }).optional()
};

export const designRuleSchema = z.discriminatedUnion("enforcement", [
  z.object({ ...base, enforcement: z.literal("lint"), lint: z.object({
    tool: z.enum(["eslint", "stylelint"]),
    rule: z.union([z.string().trim().min(1).max(120), z.array(z.string().trim().min(1).max(120)).min(1).max(12)]),
    // Extension: the lint package release that introduced the rule. Older or missing installs cannot report it.
    introducedIn: z.object({ package: packageNameSchema, version: releaseVersionSchema }).optional()
  }) }),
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
    requiredImages: z.array(evidenceId).min(1).max(4).refine(distinct, "Required image IDs must be unique.").optional(),
    // Extension: control states the judgment depends on, such as whether the Save button beside a "No unsaved
    // changes" message is disabled. Without them Clef would grade the text alone.
    requiredStates: z.array(z.object({ id: evidenceId, state: observedStateSchema })).min(1).max(6)
      .refine(items => distinct(items.map(item => `${item.id}:${item.state}`)), "Required states must be unique.").optional()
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

// The canonical probe catalog is zod-free so the plugin probe module can bundle it (see canonical-probes.ts).
export { canonicalProbes, isCanonicalProbe, probeObservationId, type CanonicalProbeId } from "./canonical-probes.js";

const changedFile = z.string().trim().min(1).max(300)
  .refine(value => !value.startsWith("/") && !value.split("/").includes(".."), "Changed files are repository-relative paths.");

/** What the agent detected about its change. Bugspray never reads the uncommitted diff itself. */
export const ruleSelectionChangeSchema = z.strictObject({
  changedFiles: z.array(changedFile).min(1).max(300),
  components: z.array(componentNameSchema).max(48).optional(),
  surfaces: z.array(surfaceKeySchema).max(24).optional(),
  // Set when a Vue/Svelte single-file component's <style> block changed; stylesheet files are detected by extension.
  styleChanged: z.boolean().optional(),
  // The screen the agent is working on: a route or page name, plus its main file. Rule traces are grouped by it.
  screen: z.strictObject({
    name: z.string().trim().min(1).max(200),
    file: changedFile.optional()
  }).optional(),
  // Where describe-ui-change found each component, surface and style change, so a trace can cite file and line.
  // Surface names are open keys (a project's change detection settings name its own, e.g. data-grid).
  detections: z.array(z.strictObject({
    kind: z.enum(["component", "surface", "style"]),
    name: z.union([componentNameSchema, surfaceKeySchema]),
    via: componentNameSchema.optional(),
    file: changedFile,
    line: z.number().int().positive(),
    match: z.string().max(120)
  })).max(200).optional(),
  // Installed versions of the lint packages that lint rules' introducedIn name; version null means not installed.
  lintPackages: z.array(z.strictObject({
    name: packageNameSchema,
    version: z.string().trim().min(1).max(64).nullable(),
    source: z.enum(["lockfile", "node_modules", "package.json", "missing"])
  })).max(16).optional(),
  packageManager: z.enum(["pnpm", "npm", "yarn", "bun"]).optional(),
  // How components and surfaces were detected (not where: that is detections): the project's settings, or the
  // built-in Acorn preset as a fallback.
  detectionSource: z.strictObject({
    source: z.enum(["project", "default"]),
    preset: z.enum(["acorn"]).nullable(),
    warning: z.string().max(500).optional(),
    // changed_lines: only components on changed lines, or enclosing them, were detected (whole new files count).
    // Absent from older scripts, which scanned every changed file in full.
    scope: z.enum(["changed_lines"]).optional()
  }).optional(),
  // From the repository's .bugspray/app-map.json, when it has one. Absent appMap means no map was read, so region
  // conditions are set aside; present with empty targets means the map covers none of the changed files.
  appMap: z.strictObject({ path: changedFile, regions: z.number().int().min(0).max(MAX_APP_MAP_REGIONS) }).optional(),
  targets: z.array(reviewTargetSchema).max(48).optional(),
  contextGaps: z.array(contextGapSchema).max(24).optional()
});

/** A manifest source for one request: the commit to read, or the manifest text itself (unverified provenance). */
export const manifestRequestSchema = z.strictObject({
  repository: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/).max(200),
  commit: z.string().regex(/^[a-f0-9]{40}$/, "Use a full 40-character commit SHA that exists on GitHub.").optional(),
  content: z.string().min(2).max(256 * 1024).optional()
}).refine(source => source.commit || source.content, "Provide a pushed commit or the manifest content.");

export type RuleSelectionChange = z.infer<typeof ruleSelectionChangeSchema>;
export type ManifestRequest = z.infer<typeof manifestRequestSchema>;
