import { z } from "zod";
import { catalogRequestId, catalogVersion } from "./catalog.js";
import type { DesignRule } from "./design-rules.js";
import { uiChangeDetectionSettingsSchema, type UiChangeDetectionSettings } from "./ui-change-detection.js";

/**
 * Clef judge verdicts (review_ui and blueprint checks) below this confidence stay unverified. Lowered from 0.70 to
 * 0.17 on 2026-11-21 as a product decision, the average of the copy scores from the first Blueprints feedback: Clef
 * chose correctly on every labelled copy case we probed, but its confidence is far harsher than its option
 * probability (about 0.10 at a 50% lean, 0.39 at 75%), so 0.70 left most correct copy verdicts unverified.
 * A project can set its own value in CLEF_MIN_CONFIDENCE_RANGE.
 */
export const DEFAULT_CLEF_MIN_CONFIDENCE = 0.17;
export const CLEF_MIN_CONFIDENCE_RANGE = { min: 0.1, max: 0.99 } as const;
export const clefMinConfidenceSchema = z.number().min(CLEF_MIN_CONFIDENCE_RANGE.min).max(CLEF_MIN_CONFIDENCE_RANGE.max);
/**
 * How sure Clef must be that a rule's appliesWhen condition holds (or doesn't) before the rule is judged (or skipped
 * as not applicable). Kept apart from the verdict threshold: at a low threshold the "doesn't hold" side (at or below
 * 1 − threshold) would swallow almost every rule.
 */
export const CLEF_APPLIES_THRESHOLD = 0.7;

/**
 * Workspace-owned design rule sets and the UI review projects that combine them (HTTP and MCP contract).
 *
 * A rule set holds rules validated against `designRuleSchema`. Every change appends an immutable revision; a
 * rule's `revisionId` is the revision that last changed that rule, so `(ruleId, revisionId)` resolves to exact
 * content forever. Restoring a revision appends a new one and never rewrites history.
 */
export const ruleSetNameSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, "Use lowercase letters, digits and hyphens, such as acorn-ui.");
/** The `project` key that select_ui_rules and review_ui take. */
export const uiReviewProjectKeySchema = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,79}$/, "Use lowercase letters, digits, dots, underscores and hyphens.");
export const designRuleIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]*(?:\/[a-z0-9][a-z0-9-]*)+$/, "Rule IDs use <area>/<kebab-slug>.").max(120);
/** A GitHub repository as owner/name. */
export const repositoryNameSchema = z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, "Use owner/name.").max(200);
const repositoryName = repositoryNameSchema;

/**
 * A repository's project link: the committed file naming the UI review project that repository reviews against. It
 * holds only the project key; rule text lives in the workspace database. Not to be confused with a rule set's
 * repository file, the optional rules.json snapshot a set is imported from and exported to.
 */
export const UI_REVIEW_PROJECT_LINK_PATH = ".bugspray/ui-review.json";
export const uiReviewProjectLinkSchema = z.strictObject({
  version: z.literal(1, "Set version to 1."),
  project: uiReviewProjectKeySchema
}, "The project link holds only version and project; rules stay in Bugspray Settings.");
export type UiReviewProjectLink = z.infer<typeof uiReviewProjectLinkSchema>;
/** The project link file for a project key, exactly as it is committed to the repository. */
export const uiReviewProjectLinkSnippet = (key: string) => `${JSON.stringify({ version: 1, project: key }, null, 2)}\n`;
const manifestPath = z.string().regex(/^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*\.json$/, "Use a repository-relative .json path.").max(300)
  .refine(value => !value.split("/").includes(".."), "Paths stay inside the repository.");
const branchName = z.string().regex(/^[A-Za-z0-9._/-]{1,200}$/).refine(value => !value.split("/").includes(".."), "Invalid branch name.");
const description = z.string().max(2000).nullable();
const listLimit = z.union([z.number(), z.string().regex(/^\d+$/).transform(Number)]).pipe(z.number().int().min(1).max(200)).default(50);
const cursor = z.string().min(1).max(4096).regex(/^[A-Za-z0-9_-]+$/).optional();

/** Where a rule set is imported from and exported to. `branch` defaults to the repository's default branch. */
export const ruleSetRepositorySchema = z.strictObject({
  repository: repositoryName,
  repositoryId: z.number().int().positive(),
  path: manifestPath,
  branch: branchName.optional()
});

export const createRuleSetSchema = z.strictObject({
  requestId: catalogRequestId,
  name: ruleSetNameSchema,
  description: description.optional(),
  // The manifest `owner` written on export; defaults to the name.
  owner: ruleSetNameSchema.optional(),
  repository: ruleSetRepositorySchema.optional()
});
/** Every create field is optional on update; `repository: null` unbinds the set. */
export const updateRuleSetSchema = createRuleSetSchema.extend({
  expectedVersion: catalogVersion,
  name: ruleSetNameSchema.optional(),
  repository: ruleSetRepositorySchema.nullable().optional()
});

/** `rule` is validated against designRuleSchema server-side so field errors come back per field. */
export const createDesignRuleSchema = z.strictObject({ requestId: catalogRequestId, rule: z.unknown() });
/** The rule ID in the path is immutable; `rule.id` must equal it. Renaming is delete plus create. */
export const updateDesignRuleSchema = z.strictObject({ requestId: catalogRequestId, expectedRevisionId: z.string().min(1).max(64), rule: z.unknown() });
export const deleteDesignRuleSchema = z.strictObject({ requestId: catalogRequestId, expectedRevisionId: z.string().min(1).max(64) });
/** Restores the rules a revision touched to their content as of that revision (only `ruleId` when given). */
export const restoreRuleRevisionSchema = z.strictObject({ requestId: catalogRequestId, ruleId: designRuleIdSchema.optional() });
export const ruleRevisionListSchema = z.strictObject({ ruleId: designRuleIdSchema.optional(), limit: listLimit, cursor });
export const ruleListSchema = z.strictObject({ limit: listLimit.optional(), cursor });

/** Reads a rules.json through the GitHub App and creates the named rule set, or replaces the rules of `ruleSet`. */
export const importRuleSetSchema = z.strictObject({
  requestId: catalogRequestId,
  repository: repositoryName,
  repositoryId: z.number().int().positive().optional(),
  path: manifestPath,
  // A branch name or a full commit SHA; defaults to the default branch head.
  ref: z.string().min(1).max(200).optional(),
  // Existing rule set (ID or name) to update; otherwise a new set is created with `name` (default: manifest owner).
  ruleSet: z.string().min(1).max(64).optional(),
  name: ruleSetNameSchema.optional()
});
export const exportRuleSetSchema = z.strictObject({ requestId: catalogRequestId, message: z.string().trim().min(1).max(200).optional() });

/** An Acorn project always inherits the live set first and gets a fresh, unbound extension set. */
export const acornProjectSchema = z.strictObject({
  requestId: catalogRequestId,
  key: uiReviewProjectKeySchema,
  name: z.string().trim().min(1, "Enter a name.").max(200),
  extension: ruleSetNameSchema.optional()
});
export const extensionName = (key: string) => key.replace(/[._]/g, "-").slice(0, 64);
export const createUiReviewProjectSchema = z.strictObject({
  requestId: catalogRequestId,
  key: uiReviewProjectKeySchema,
  name: z.string().trim().min(1, "Enter a name.").max(200),
  // Precedence order: the first set wins a duplicated rule ID. Put the core set first.
  ruleSets: z.array(z.string().min(1).max(64)).min(1, "Choose at least one rule set.").max(8)
    .refine(items => new Set(items).size === items.length, "Choose each rule set once."),
  clefMinConfidence: clefMinConfidenceSchema.nullable().optional(),
  // How describe-ui-change detects components and surfaces; null (or absent) means none configured.
  changeDetection: uiChangeDetectionSettingsSchema.nullable().optional()
});
export const updateUiReviewProjectSchema = z.strictObject({
  requestId: catalogRequestId,
  expectedVersion: catalogVersion,
  name: createUiReviewProjectSchema.shape.name.optional(),
  ruleSets: createUiReviewProjectSchema.shape.ruleSets.optional(),
  clefMinConfidence: createUiReviewProjectSchema.shape.clefMinConfidence,
  changeDetection: createUiReviewProjectSchema.shape.changeDetection
});
export const deleteUiReviewProjectSchema = z.strictObject({ requestId: catalogRequestId, expectedVersion: catalogVersion });
/** Seeds rule sets and projects from the BUGSPRAY_UI_REVIEW_PROJECTS fallback by importing each manifest source. */
export const importEnvironmentProjectsSchema = z.strictObject({ requestId: catalogRequestId });

export type RuleSetRepository = z.infer<typeof ruleSetRepositorySchema>;

export type RuleSetRef = { id: string; name: string };

/** Last successful export plus, when checked against GitHub, whether the repository file still matches it. */
export type RuleSetExportState = {
  /**
   * not_bound: no repository; never_exported; in_sync: the file equals the latest export and the set has no newer revision;
   * behind: the set has revisions after the last export; repository_changed: the file differs from the latest export
   * (edited or replaced in the repository); missing: the file is gone; unknown: GitHub could not be read.
   */
  status: "not_bound" | "never_exported" | "in_sync" | "behind" | "repository_changed" | "missing" | "unknown";
  lastExport: { revisionId: string; commit: string; blobSha: string; branch: string; exportedAt: string; author: string } | null;
  // Present only on export-status reads that consulted GitHub.
  repository?: { commit: string; blobSha: string | null; checkedAt: string; message?: string };
};

export type RuleSetSummary = {
  id: string;
  name: string;
  description: string | null;
  owner: string;
  repository: RuleSetRepository | null;
  version: number;
  headRevisionId: string | null;
  ruleCount: number;
  author: string;
  createdAt: string;
  updatedAt: string;
  export: RuleSetExportState;
  // Projects that use this set, in no particular order.
  projects: { key: string; name: string; position: number }[];
  capabilities: { canEdit: boolean; canAdminister: boolean };
};

export type StoredDesignRule = {
  reference?: string;
  ruleSet: RuleSetRef;
  rule: DesignRule;
  // The revision that last changed this rule.
  revisionId: string;
  author: string;
  updatedAt: string;
};

export type RuleFieldChange = { path: string; before: unknown; after: unknown };
export type RuleRevisionChange = { ruleId: string; before: DesignRule | null; after: DesignRule | null; diff: RuleFieldChange[] };
export type RuleRevision = {
  id: string;
  ruleSet: RuleSetRef;
  sequence: number;
  operation: "create" | "update" | "delete" | "restore" | "import";
  author: string;
  createdAt: string;
  // For restore: the revision whose content was restored. For import: where the rules came from.
  restoredFrom: string | null;
  source: { repository: string; path: string; commit: string } | null;
  changes: RuleRevisionChange[];
};

export type UiReviewProject = {
  id: string;
  key: string;
  name: string;
  // Precedence order; position 0 wins a duplicated rule ID.
  ruleSets: (RuleSetRef & { position: number })[];
  clefMinConfidence: number | null;
  // Null until an admin configures change detection; describe-ui-change then falls back to the Acorn preset with a warning.
  changeDetection: UiChangeDetectionSettings | null;
  // Repositories whose project link named this project in select_ui_rules or review_ui, most recently seen first.
  repositories: UiReviewProjectRepository[];
  version: number;
  author: string;
  createdAt: string;
  updatedAt: string;
};

/** A repository seen reviewing against a project. `repository` is owner/name, lowercased. */
export type UiReviewProjectRepository = { repository: string; lastSeenAt: string };
/** At most this many repositories are kept and listed per project. */
export const UI_REVIEW_PROJECT_REPOSITORY_LIMIT = 10;

/** The env-var configuration, shown read-only while no project exists in the database. */
export type EnvironmentUiReviewProject = {
  key: string;
  manifests: { repository: string; repositoryId: number; path: string; commit: string | null }[];
  legacyRuleCount: number;
  clefMinConfidence: number | null;
};

export type UiReviewProjectList = {
  // database once any project exists in the database; environment while the env var is the fallback; none otherwise.
  source: "database" | "environment" | "none";
  projects: UiReviewProject[];
  environment: { configured: boolean; valid: boolean; projects: EnvironmentUiReviewProject[] };
  capabilities: { canAdminister: boolean };
};

/** One row of a project's Rules page. `hiddenBy` names the higher-precedence set whose rule with the same ID wins. */
export type ProjectDesignRule = StoredDesignRule & { position: number; hiddenBy: RuleSetRef | null };
export type ProjectDesignRuleList = { project: UiReviewProject; items: ProjectDesignRule[]; capabilities: { canEdit: boolean } };

/** Rule-set scoped mutations return ruleSetId (and ruleId for rule edits); project mutations return projectId and key. */
export type DesignRuleMutation = {
  result: { ruleSetId?: string; ruleId?: string; projectId?: string; key?: string; revisionId: string | null; version: number };
  replayed: boolean;
};
