import { z } from "zod";

/**
 * How describe-ui-change finds design-system components in a changed file and which surfaces they imply,
 * stored per UI review project. The UI review skill's script is dependency-free and keeps its own copy of ACORN_DETECTION
 * (scripts/describe-ui-change-self-check.ts keeps the two equal).
 *
 * A component source matches:
 * - named imports from a package matching one of `packages` (`*` spans any characters, so
 *   `@esconsulting-io/acorn-ui-*` matches every Acorn package), named after stripping `namePrefix`; when
 *   `namePrefix` is set, imports without it are not components;
 * - when `tagPrefix` is set, tags `<{tagPrefix}X` and their kebab form `<{tag-prefix}-x`, named X.
 */
export const componentNameSchema = z.string().regex(/^[A-Z][A-Za-z0-9]{0,63}$/, "Use a PascalCase component name, such as DataTable.");
/** Surface keys are open: a design system names its own. The six built-in keys are what Acorn uses. */
export const surfaceKeySchema = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/, "Use lowercase letters, digits and hyphens, such as table.");
export const BUILT_IN_SURFACES = ["table", "dialog", "form", "settings", "collection", "detail"] as const;
const packagePattern = z.string().trim().regex(/^(?:@[a-z0-9*~][a-z0-9*._~-]*\/)?[a-z0-9*~][a-z0-9*._~-]*(?:\/[a-z0-9*._~-]+)*$/, "Use an npm package name; * matches any characters.").max(214);
const prefix = z.string().trim().regex(/^[A-Z][A-Za-z0-9]{0,31}$/, "Use a PascalCase prefix, such as Acorn.");
/** An npm package name (no wildcards). */
export const packageNameSchema = z.string().trim().regex(/^(?:@[a-z0-9~][a-z0-9._~-]*\/)?[a-z0-9~][a-z0-9._~-]*$/, "Use an npm package name, such as @acme/ui-lint.").max(214);
/** A release version: major.minor.patch with an optional prerelease. */
export const releaseVersionSchema = z.string().trim().regex(/^\d{1,9}\.\d{1,9}\.\d{1,9}(?:-[0-9A-Za-z.-]{1,64})?$/, "Use a version such as 0.85.2.");

export const componentSourceSchema = z.strictObject({
  packages: z.array(packagePattern).max(8),
  tagPrefix: prefix.nullable(),
  namePrefix: prefix.nullable()
}).refine(source => source.packages.length || source.tagPrefix, "Add a package pattern or a tag prefix.");

const surfaceMap = z.record(surfaceKeySchema, z.array(componentNameSchema).min(1, "List at least one component.").max(48))
  .refine(map => Object.keys(map).length <= 24, "Use at most 24 surfaces.");

/** Stored on the project. `acorn` follows the built-in preset (and its future updates); `custom` holds its own values. */
export const uiChangeDetectionSettingsSchema = z.discriminatedUnion("preset", [
  z.strictObject({ preset: z.literal("acorn") }),
  z.strictObject({
    preset: z.literal("custom"),
    componentSources: z.array(componentSourceSchema).min(1, "Add at least one component source.").max(8),
    surfaces: surfaceMap
  })
]);

export type ComponentSource = z.infer<typeof componentSourceSchema>;
export type UiChangeDetectionSettings = z.infer<typeof uiChangeDetectionSettingsSchema>;
export type ResolvedUiChangeDetection = { preset: "acorn" | null; componentSources: ComponentSource[]; surfaces: Record<string, string[]> };

/** Today's Acorn behaviour, exactly. Acorn ships the same packages on GitHub Packages and, as @es-agentflow, on npmjs. */
export const ACORN_DETECTION: ResolvedUiChangeDetection = {
  preset: "acorn",
  componentSources: [{ packages: ["@esconsulting-io/acorn-ui-*", "@es-agentflow/acorn-ui-*"], tagPrefix: "Acorn", namePrefix: "Acorn" }],
  surfaces: {
    table: ["Table", "DataTable"],
    collection: ["Collection", "List", "ListItem", "ReorderableList", "FilterBar", "FilterSet"],
    dialog: ["Dialog", "ConfirmationDialog", "Drawer"],
    form: ["Form", "ConfigurationForm", "FormField", "Input", "TextArea", "Select", "Combobox", "Checkbox", "Radio", "RadioGroup", "FileUpload"],
    settings: ["Switch", "ConfigurationForm"],
    detail: ["InformationList", "SplitLayout", "MembershipLayout"]
  }
};
/** Lint package the Acorn preset reports when no project settings are passed. */
export const ACORN_LINT_PACKAGE = "@esconsulting-io/acorn-ui-lint";

export function resolveUiChangeDetection(settings: UiChangeDetectionSettings): ResolvedUiChangeDetection {
  return settings.preset === "acorn" ? ACORN_DETECTION : { preset: null, componentSources: settings.componentSources, surfaces: settings.surfaces };
}

/**
 * What get_ui_change_detection returns and describe-ui-change --detection reads. `detection` is null when the
 * project has no settings (the script then falls back to the Acorn preset and warns). `lintPackages` are the
 * packages named by the project's lint rules' `introducedIn`, so the script reports their installed versions.
 */
export type UiChangeDetectionResponse = {
  project: string;
  configured: boolean;
  detection: ResolvedUiChangeDetection | null;
  lintPackages: string[];
  notices: string[];
};

/** Numeric major.minor.patch comparison; a prerelease sorts before its release. Null when either is unparseable. */
export function compareVersions(a: string, b: string): number | null {
  const parse = (value: string) => value.trim().match(/^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/);
  const left = parse(a), right = parse(b);
  if (!left || !right) return null;
  for (let index = 1; index <= 3; index++) {
    const difference = Number(left[index]) - Number(right[index]);
    if (difference) return Math.sign(difference);
  }
  if (left[4] === right[4]) return 0;
  if (!left[4]) return 1;
  if (!right[4]) return -1;
  return left[4] < right[4] ? -1 : 1;
}

export type PackageManager = "pnpm" | "npm" | "yarn" | "bun";
export function upgradeCommand(packageManager: PackageManager | undefined, name: string, version: string) {
  const spec = `${name}@^${version}`;
  switch (packageManager ?? "pnpm") {
    case "npm": return `npm install --save-dev ${spec}`;
    case "yarn": return `yarn add --dev ${spec}`;
    case "bun": return `bun add --dev ${spec}`;
    default: return `pnpm add --save-dev ${spec}`;
  }
}
