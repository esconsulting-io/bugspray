import { z } from "zod";
import { componentNameSchema } from "./ui-change-detection.js";

/**
 * The app map (contract version 1): a repository's own description of its screens' regions, committed as
 * `.bugspray/app-map.json` next to the project link. describe-ui-change reads it to say which regions a change
 * touches (`targets`) so rules can attach to a region and its facts, not just to the components it imports.
 * Bugspray never stores the map; it only sees the targets and gaps computed from it. The plugin's
 * describe-ui-change.mjs mirrors these limits without zod.
 */
export const APP_MAP_PATH = ".bugspray/app-map.json";

const id = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, "Use lowercase letters, digits and hyphens, such as question-editor.");
const name = z.string().trim().min(1).max(120);
const repoFile = z.string().trim().min(1).max(300)
  .refine(value => !value.startsWith("/") && !value.split("/").includes(".."), "App map files are repository-relative paths.");
/** A region kind is an open key, like a surface: drawer, page-heading, collection, settings-section, report… */
export const regionKindSchema = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/, "Use lowercase letters, digits and hyphens, such as drawer.");
const factKey = z.string().regex(/^[a-z][a-zA-Z0-9]{0,39}$/, "Use a camelCase fact name, such as saves.");
const factValue = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, "Use a lowercase fact value, such as itself or parent-draft.");
/** What a region does that rules care about: who saves, where a row opens, what a control affects. */
export const regionFactsSchema = z.record(factKey, factValue).refine(value => Object.keys(value).length <= 12, "At most 12 facts.");

/** What every region and review target says about itself. `view` is the route or screen name, as --screen names it. */
const regionCore = { name, kind: regionKindSchema, view: z.string().trim().min(1).max(200) };

export const appMapRegionSchema = z.strictObject({
  id,
  ...regionCore,
  /** The region inside which this one sits, e.g. a drawer opened from a collection. */
  parent: id.optional(),
  /** Files that render this region. A changed file touches every region that lists it. */
  files: z.array(repoFile).min(1).max(24),
  facts: regionFactsSchema.optional(),
  /**
   * When the same region behaves differently by state, such as an editor that saves on its own for an existing
   * question but hands edits to the question-set draft. Each mode's facts extend the region's.
   */
  modes: z.array(z.strictObject({ id, name, facts: regionFactsSchema })).min(2).max(6).optional(),
  /** Where the map's facts came from, so a trace can cite it: the registry file that declared the region. */
  declaredIn: repoFile.optional()
});

/** A definition several regions render, such as a column set; a change to its files reaches every consumer. */
export const appMapSharedSchema = z.strictObject({
  id,
  name,
  kind: regionKindSchema,
  files: z.array(repoFile).min(1).max(12),
  consumers: z.array(id).min(1).max(24)
});

/**
 * The most regions a map may list: a bound on malformed input, not a cost. The map is read where the review runs and
 * Bugspray only receives the targets computed from it. Equal to MAX_APP_MAP_REGIONS in the plugin's describe-ui-change.mjs.
 */
export const MAX_APP_MAP_REGIONS = 1000;

export const appMapSchema = z.strictObject({
  version: z.literal(1),
  regions: z.array(appMapRegionSchema).min(1).max(MAX_APP_MAP_REGIONS),
  shared: z.array(appMapSharedSchema).max(100).optional(),
  /**
   * Components significant enough that one on a changed line, in a file no region or shared definition lists, is a context gap.
   * Defaults to DEFAULT_SIGNIFICANT_COMPONENTS.
   */
  significant: z.array(componentNameSchema).max(48).optional()
}).superRefine((map, context) => {
  const ids = new Set<string>();
  map.regions.forEach((region, index) => {
    if (ids.has(region.id)) context.addIssue({ code: "custom", path: ["regions", index, "id"], message: `Duplicate region ${region.id}.` });
    ids.add(region.id);
  });
  map.regions.forEach((region, index) => {
    if (region.parent && !ids.has(region.parent)) context.addIssue({ code: "custom", path: ["regions", index, "parent"], message: `Unknown parent region ${region.parent}.` });
  });
  (map.shared ?? []).forEach((shared, index) => shared.consumers.forEach(consumer => {
    if (!ids.has(consumer)) context.addIssue({ code: "custom", path: ["shared", index, "consumers"], message: `Unknown consumer region ${consumer}.` });
  }));
});

/** Equal to DEFAULT_SIGNIFICANT_COMPONENTS in the plugin's describe-ui-change.mjs. */
export const DEFAULT_SIGNIFICANT_COMPONENTS = ["Table", "DataTable", "Tabs", "Drawer", "Dialog", "FilterBar", "FilterSet", "Form", "ConfigurationForm", "Collection"] as const;

export type AppMap = z.infer<typeof appMapSchema>;
export type AppMapRegion = z.infer<typeof appMapRegionSchema>;

/**
 * One region (or region mode) a change touches, as describe-ui-change reports it. `via` is set when the region was
 * reached through a changed shared definition rather than through one of its own files.
 */
export const reviewTargetSchema = z.strictObject({
  region: id,
  ...regionCore,
  mode: z.strictObject({ id, name }).optional(),
  /** The region's facts merged with the mode's. */
  facts: regionFactsSchema,
  /** The changed file that touched it (or the shared definition's file, with via). */
  file: repoFile,
  via: z.strictObject({ shared: id, name }).optional(),
  declaredIn: repoFile.optional()
});

/** A significant component on a changed line that no region accounts for. */
export const contextGapSchema = z.strictObject({
  component: componentNameSchema,
  file: repoFile,
  line: z.number().int().positive(),
  /** What is missing, e.g. "No region or shared definition in the app map lists this file." */
  missing: z.string().trim().min(1).max(200),
  /** A region that plausibly owns it (same view, a parent of the file's other regions), when evidence supports one. */
  likelyOwner: id.optional()
});

export type ReviewTarget = z.infer<typeof reviewTargetSchema>;
export type ContextGap = z.infer<typeof contextGapSchema>;

/** A region condition as one editable line: the kind, then each fact as key=value ("drawer saves=itself"). */
export function regionLine(condition: { kind?: string; facts?: Record<string, string> }): string {
  return [condition.kind, ...Object.entries(condition.facts ?? {}).map(([key, value]) => `${key}=${value}`)].filter(Boolean).join(" ");
}

/** The inverse of regionLine: a bare word is the kind, key=value pairs are facts. Validation is the rule schema's. */
export function parseRegionLine(line: string): { kind?: string; facts?: Record<string, string> } {
  const words = line.trim().split(/\s+/).filter(Boolean);
  const facts = Object.fromEntries(words.filter(word => word.includes("=")).map(word => [word.slice(0, word.indexOf("=")), word.slice(word.indexOf("=") + 1)]));
  const kind = words.find(word => !word.includes("="));
  return { ...(kind ? { kind } : {}), ...(Object.keys(facts).length ? { facts } : {}) };
}
