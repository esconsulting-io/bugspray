#!/usr/bin/env node
// Describe a UI change for Bugspray's select_ui_rules, deterministically, from git.
//
//   node describe-ui-change.mjs [--base origin/main] [--cwd <repo>] [--detection <file>|-] [--screen <route or page name>] [--screen-file <path>]
//
// Prints { "project": "<key>", "repository": "owner/name", "change": { ... } } as JSON on stdout. Pass
// project, repository and change unchanged to select_ui_rules and review_ui; do not add or remove
// components or surfaces by hand.
//
// - project: the key in the project link, `.bugspray/ui-review.json` at the project root, which is exactly
//   { "version": 1, "project": "<project key>" }. It names the UI review project; the rules themselves live in
//   Bugspray Settings, never in the repository. A missing or invalid project link exits non-zero with the problem
//   and the file to write on stderr, and nothing on stdout.
//   The project root is the nearest directory from --cwd up to the git toplevel that holds a project link, so an
//   app in a subdirectory of its repository (`web/` in a monorepo) keeps its own `.bugspray/`; with none on the
//   way, it is the git toplevel. Changed files, --screen-file, the app map and package versions are all read
//   relative to the project root.
// - repository: owner/name parsed from the GitHub `origin` remote. Omitted (with a note on stderr) when
//   there is no origin or it is not a GitHub owner/name URL. Credentials in the URL are never printed.
//
// --detection reads the project's settings: get_ui_change_detection's whole response, or its resolved
// `detection` object, from a file or stdin (`-`). Without settings (no flag, or `detection: null`) the script
// uses the built-in Acorn preset, warns on stderr and says so in `detectionSource.warning`, naming the linked project
// and the get_ui_change_detection call to make. A response for a different project than the link is noted on stderr.
//
// `change` (RuleSelectionChange):
// - changedFiles: files that differ between the merge base with --base and the working tree, plus
//   untracked files (git's exclude rules apply), under the project root and relative to it. Sorted, at most 300.
// - components: design-system components that changed .vue/.ts/.tsx/.js files render or import, per the
//   detection's component sources. A source matches named imports from a package matching one of its
//   `packages` (`*` matches any characters, subpath imports included), named without `namePrefix`
//   (when set, imports without it are ignored; when null, every PascalCase named import counts), and,
//   with `tagPrefix`, tags `<{Prefix}X` and `<{prefix}-x`. Acorn: AcornButton -> Button,
//   <acorn-confirmation-dialog> -> ConfirmationDialog. The whole file counts, not just the changed lines:
//   a rule about a table applies to any edit of the screen that renders the table.
// - surfaces: derived from components with the detection's surface map (Acorn: SURFACES below).
// - styleChanged: true when a changed .vue/.svelte file's diff touches its <style> block.
// - screen: the screen you are working on, from --screen (a route path such as /knowledge-base, or a page
//   name; never a URL) and optionally --screen-file (its main file, relative to the project root). Rule traces are
//   grouped by it.
// - detections: where each of the above was found, so a rule trace can cite file and line. Per component,
//   the first 3 locations in sorted file order (`<AcornButton>`, `<acorn-confirmation-dialog>`, or
//   `import { AcornButton }`, with the component source's own prefixes for other design systems); per surface,
//   the first location of the component that implied it (`via`); for styleChanged, the first changed line of
//   the <style> block (the <style> line for an untracked file). Components, then surfaces, then style; at most
//   48 * 3 + 24 + 1 entries.
// - lintPackages: installed version of each lint package the project's rules name (Acorn preset without
//   settings: @esconsulting-io/acorn-ui-lint; an Acorn package installed under its other scope, @es-agentflow, counts
//   as the same package), from the project root's lockfile, or the git toplevel's when the
//   project root has none, as in a workspace member (pnpm, npm, yarn v1 and berry, bun.lock; the lowest when several
//   are locked), then node_modules, then the lowest version the project root's or its workspaces' package.json ranges
//   allow (a range without one, such as workspace:*, is reported as written; the workspace package itself reports its
//   version). `version: null, source: "missing"` when undeclared.
// - packageManager: from package.json `packageManager`, else the lockfile; the project root's, else the git toplevel's.
// - detectionSource: how components and surfaces were detected (detections says where). `source: "project"`
//   with settings, `"default"` (plus `warning`) on the Acorn fallback.
// - appMap, targets, contextGaps: when the project commits an app map at `.bugspray/app-map.json` (version 1:
//   regions with id, name, kind, view, files, optional parent, facts and modes; optional shared definitions with
//   files and consumer region ids; optional significant component names). appMap is { path, regions }. targets lists
//   every region a changed file belongs to, one entry per mode when the region has modes (facts merged), plus every
//   consumer of a shared definition whose file changed (with `via`). contextGaps lists significant components
//   (default: tables, tabs, drawers, dialogs, filter bars, forms, collections) on changed lines in files no region or
//   shared definition lists. Without a map these keys are absent and Bugspray sets region conditions aside. An invalid map is reported
//   on stderr and treated as absent, so a broken map never blocks a review.
//
// Dependency-free so it runs from the installed plugin directory in any repository.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Today's Acorn behaviour; equal to ACORN_DETECTION in apps/shared/ui-change-detection.ts. */
export const ACORN_DETECTION = {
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
/** Surface implied by each Acorn component. A component may imply none. */
export const SURFACES = ACORN_DETECTION.surfaces;
export const ACORN_LINT_PACKAGE = "@esconsulting-io/acorn-ui-lint";
/** Scopes Acorn publishes the same packages under: GitHub Packages, and npmjs. */
export const ACORN_SCOPES = ["@esconsulting-io", "@es-agentflow"];
/** The same Acorn package under its other scopes (`@es-agentflow/acorn-ui-lint` for `@esconsulting-io/acorn-ui-lint`), or []. */
export function acornAliases(name) {
  const match = /^(@[^/]+)\/(acorn-ui-[^/]+)$/.exec(name);
  return match && ACORN_SCOPES.includes(match[1]) ? ACORN_SCOPES.filter(scope => scope !== match[1]).map(scope => `${scope}/${match[2]}`) : [];
}
/**
 * The Acorn fallback warning. `passed` is true when get_ui_change_detection's response was passed and the project has
 * no settings; otherwise none were passed, and the warning names the call to make for the linked project.
 */
export const defaultWarning = (project, { passed = true } = {}) => {
  const named = typeof project === "string";
  const detected = "so only Acorn components and surfaces were detected (the built-in preset).";
  if (named && !passed) {
    return `No UI change detection settings were passed for project ${project}, ${detected} Call get_ui_change_detection with project "${project}" ` +
      "and pass its response with --detection; if the project has none, configure component sources and surfaces in Bugspray Settings → UI review.";
  }
  return `No UI change detection settings for ${named ? `project ${project}` : "this project"}, ${detected} ` +
    "Configure component sources and surfaces in Bugspray Settings → UI review, then pass get_ui_change_detection's response with --detection.";
};

const MAX_FILES = 300;
const MAX_COMPONENTS = 48;
const SOURCE_FILE = /\.(?:vue|svelte|[cm]?[jt]sx?)$/i;
const SFC_FILE = /\.(?:vue|svelte)$/i;
const COMPONENT_NAME = /^[A-Z][A-Za-z0-9]{0,63}$/;
const LOCATIONS_PER_COMPONENT = 3;
const MAX_MATCH = 120;

export function describeUiChange({ base = "origin/main", cwd = process.cwd(), detection: input, project, screen, screenFile } = {}) {
  const screenName = validScreenName(screen, screenFile);
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });
  const settings = resolveDetection(input, project);
  if (settings.meta.warning) process.stderr.write(`describe-ui-change: ${settings.meta.warning}\n`);
  const repositoryRoot = realpathSync(toplevel(cwd));
  const root = projectRoot(cwd);
  const mergeBase = git("merge-base", base, "HEAD").trim();
  const lines = output => output.split("\n").map(line => line.trim()).filter(Boolean);
  // Run from the project root, --relative and ls-files keep to its subtree and print paths relative to it.
  const tracked = lines(git("-C", root, "diff", "--relative", "--name-only", "--no-renames", mergeBase, "--"));
  const untracked = lines(git("-C", root, "ls-files", "--others", "--exclude-standard"));
  const untrackedSet = new Set(untracked);
  let changedFiles = [...new Set([...tracked, ...untracked])].sort();
  if (!changedFiles.length) throw new Error(`No changes relative to ${base} (merge base ${mergeBase.slice(0, 12)}).`);
  if (changedFiles.length > MAX_FILES) {
    process.stderr.write(`describe-ui-change: ${changedFiles.length} changed files; keeping the first ${MAX_FILES}.\n`);
    changedFiles = changedFiles.slice(0, MAX_FILES);
  }
  const screenPath = screenFile === undefined ? undefined : validScreenFile(screenFile, root, changedFiles);

  /** Component name -> its first locations, in sorted file order then source order. */
  const locations = new Map();
  /** Components with at least one location on a changed line or enclosing one. */
  const inScope = new Set();
  let styleChanged = false;
  let styleLocation;
  for (const file of changedFiles) {
    const absolute = path.join(root, file);
    if (!SOURCE_FILE.test(file) || !existsSync(absolute)) continue;
    const source = readFileSync(absolute, "utf8");
    // Example tags in comments (docs, this skill's own scripts) are not usages.
    const code = maskComments(source, file);
    const diff = untrackedSet.has(file) ? undefined : git("-C", root, "diff", "--unified=0", "--no-renames", mergeBase, "--", file);
    // Only components on changed lines count, plus the elements enclosing them; a new file is changed throughout.
    const ranges = diff === undefined ? undefined : changedLineRanges(diff);
    for (const { name, line, endLine, match } of componentLocations(code, settings.detection)) {
      if (ranges && !ranges.some(([from, to]) => line <= to && endLine >= from)) continue;
      inScope.add(name);
      const found = locations.get(name) ?? [];
      if (found.length < LOCATIONS_PER_COMPONENT && !found.some(item => item.file === file && item.line === line && item.match === match)) {
        found.push({ file, line, match });
        locations.set(name, found);
      }
    }
    if (!styleChanged && SFC_FILE.test(file)) {
      const location = diff === undefined ? styleOpeningLocation(source) : styleChangeLocation(source, diff);
      if (location) {
        styleChanged = true;
        styleLocation = { file, ...location };
      }
    }
  }

  const { components, surfaces } = summarizeComponents(inScope, settings.detection);
  const detections = [
    ...components.flatMap(name => (locations.get(name) ?? []).map(location => ({ kind: "component", name, ...location }))),
    ...surfaces.flatMap(surface => {
      // The implying component whose first location comes first (file, then line, then name).
      const first = settings.detection.surfaces[surface].filter(name => components.includes(name) && locations.has(name))
        .map(name => ({ name, ...locations.get(name)[0] }))
        .sort((a, b) => compare(a.file, b.file) || a.line - b.line || compare(a.name, b.name))[0];
      return first ? [{ kind: "surface", name: surface, via: first.name, file: first.file, line: first.line, match: first.match }] : [];
    }),
    ...(styleLocation ? [{ kind: "style", name: "style", ...styleLocation }] : [])
  ];
  const lockRoot = lockfileRoot(root, repositoryRoot);
  // A rule names one scope of an Acorn package; the project may install it under the other, which is the same build.
  const lintPackages = settings.lintPackages.map(name => ({ name, ...[name, ...acornAliases(name)].map(candidate => installedVersion(root, candidate, lockRoot))
    .find(found => found.source !== "missing") ?? installedVersion(root, name, lockRoot) }));
  const packageManager = detectPackageManager(root) ?? (lockRoot === root ? undefined : detectPackageManager(lockRoot));
  const context = describeContext(readAppMap(root), changedFiles, locations);
  return {
    changedFiles,
    ...(components.length ? { components } : {}),
    ...(surfaces.length ? { surfaces } : {}),
    ...(styleChanged ? { styleChanged } : {}),
    ...(screenName ? { screen: { name: screenName, ...(screenPath ? { file: screenPath } : {}) } } : {}),
    ...(detections.length ? { detections } : {}),
    ...(lintPackages.length ? { lintPackages } : {}),
    ...(packageManager ? { packageManager } : {}),
    detectionSource: { ...settings.meta, scope: "changed_lines" },
    ...context
  };
}

/** A JSON file's value, or the parse error's message as `problem`. */
function readJson(file) {
  try {
    return { value: JSON.parse(readFileSync(file, "utf8")) };
  } catch (error) {
    return { problem: error instanceof Error ? error.message : String(error) };
  }
}

export const APP_MAP_PATH = ".bugspray/app-map.json";
/** Equal to MAX_APP_MAP_REGIONS in apps/shared/app-map.ts. */
export const MAX_APP_MAP_REGIONS = 1000;
/** Equal to DEFAULT_SIGNIFICANT_COMPONENTS in apps/shared/app-map.ts. */
export const DEFAULT_SIGNIFICANT_COMPONENTS = ["Table", "DataTable", "Tabs", "Drawer", "Dialog", "FilterBar", "FilterSet", "Form", "ConfigurationForm", "Collection"];
const MAP_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MAP_KIND = /^[a-z][a-z0-9-]{0,39}$/;
const FACT_KEY = /^[a-z][a-zA-Z0-9]{0,39}$/;
const FACT_VALUE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MAX_TARGETS = 48;
const MAX_GAPS = 24;

/** The parsed app map at the project root `root`, null when there is none, or null with a stderr note when it is invalid. */
export function readAppMap(root) {
  const file = path.join(root, APP_MAP_PATH);
  if (!existsSync(file)) return null;
  const { value, problem: invalid } = readJson(file);
  if (invalid) {
    process.stderr.write(`describe-ui-change: ${APP_MAP_PATH} is not valid JSON (${invalid}); continuing without the app map.\n`);
    return null;
  }
  const problem = appMapProblem(value);
  if (problem) {
    process.stderr.write(`describe-ui-change: ${APP_MAP_PATH}: ${problem} Continuing without the app map, so rules that attach to regions are kept as if they had no region conditions.\n`);
    return null;
  }
  return value;
}

/** Why a parsed app map is invalid, or undefined. The same limits as appMapSchema in apps/shared/app-map.ts. */
export function appMapProblem(map) {
  if (typeof map !== "object" || map === null || Array.isArray(map)) return "The app map must be a JSON object.";
  if (map.version !== 1) return `Set "version": 1 (found ${JSON.stringify(map.version)}).`;
  if (!Array.isArray(map.regions) || !map.regions.length || map.regions.length > MAX_APP_MAP_REGIONS) return `"regions" must list 1 to ${MAX_APP_MAP_REGIONS} regions.`;
  const files = (list, max) => Array.isArray(list) && list.length >= 1 && list.length <= max
    && list.every(file => typeof file === "string" && file.length && file.length <= 300 && !file.startsWith("/") && !file.split("/").includes(".."));
  const facts = value => value === undefined || (typeof value === "object" && value !== null && !Array.isArray(value)
    && Object.keys(value).length <= 12 && Object.entries(value).every(([key, fact]) => FACT_KEY.test(key) && typeof fact === "string" && FACT_VALUE.test(fact)));
  const ids = new Set();
  for (const [index, region] of map.regions.entries()) {
    const at = `regions[${index}]`;
    if (typeof region !== "object" || region === null) return `${at} must be an object.`;
    if (typeof region.id !== "string" || !MAP_ID.test(region.id)) return `${at}.id must be lowercase letters, digits and hyphens.`;
    if (ids.has(region.id)) return `Duplicate region ${region.id}.`;
    ids.add(region.id);
    if (typeof region.name !== "string" || !region.name.trim() || region.name.length > 120) return `${at}.name must be 1-120 characters.`;
    if (typeof region.kind !== "string" || !MAP_KIND.test(region.kind)) return `${at}.kind must be lowercase letters, digits and hyphens, such as drawer.`;
    if (typeof region.view !== "string" || !region.view.trim() || region.view.length > 200) return `${at}.view must name the route or screen.`;
    if (!files(region.files, 24)) return `${at}.files must list 1 to 24 files relative to the project root.`;
    if (!facts(region.facts)) return `${at}.facts must map camelCase names to lowercase values, at most 12.`;
    if (region.modes !== undefined && !(Array.isArray(region.modes) && region.modes.length >= 2 && region.modes.length <= 6
      && region.modes.every(mode => typeof mode?.id === "string" && MAP_ID.test(mode.id) && typeof mode.name === "string" && mode.name.trim() && facts(mode.facts) && mode.facts))) {
      return `${at}.modes must list 2 to 6 modes, each with id, name and facts.`;
    }
  }
  for (const [index, region] of map.regions.entries()) {
    if (region.parent !== undefined && !ids.has(region.parent)) return `regions[${index}].parent names unknown region ${JSON.stringify(region.parent)}.`;
  }
  if (map.shared !== undefined) {
    if (!Array.isArray(map.shared) || map.shared.length > 100) return "\"shared\" must list at most 100 shared definitions.";
    for (const [index, shared] of map.shared.entries()) {
      const at = `shared[${index}]`;
      if (typeof shared?.id !== "string" || !MAP_ID.test(shared.id) || typeof shared.name !== "string" || !shared.name.trim() || typeof shared.kind !== "string" || !MAP_KIND.test(shared.kind)) {
        return `${at} needs an id, name and kind.`;
      }
      if (!files(shared.files, 12)) return `${at}.files must list 1 to 12 files relative to the project root.`;
      if (!Array.isArray(shared.consumers) || !shared.consumers.length || shared.consumers.some(consumer => !ids.has(consumer))) {
        return `${at}.consumers must list known region ids.`;
      }
    }
  }
  if (map.significant !== undefined && !(Array.isArray(map.significant) && map.significant.length <= 48 && map.significant.every(name => COMPONENT_NAME.test(name)))) {
    return "\"significant\" must list PascalCase component names.";
  }
  return undefined;
}

/**
 * The app map's view of a change: which regions (and modes) its files touch, which consumers a changed shared
 * definition reaches, and which significant components on changed lines no region accounts for.
 */
export function describeContext(map, changedFiles, locations) {
  if (!map) return {};
  const changed = new Set(changedFiles);
  const byId = new Map(map.regions.map(region => [region.id, region]));
  const targets = new Map();
  const add = (region, file, via) => {
    const base = { region: region.id, name: region.name, kind: region.kind, view: region.view };
    const modes = region.modes ?? [undefined];
    for (const mode of modes) {
      const key = `${region.id}#${mode?.id ?? ""}`;
      // A region's own file wins over reaching it through a shared definition.
      if (targets.has(key) && (via || !targets.get(key).via)) continue;
      targets.set(key, {
        ...base,
        ...(mode ? { mode: { id: mode.id, name: mode.name } } : {}),
        facts: { ...region.facts, ...mode?.facts },
        file,
        ...(via ? { via } : {}),
        ...(region.declaredIn ? { declaredIn: region.declaredIn } : {})
      });
    }
  };
  for (const region of map.regions) {
    const file = region.files.find(candidate => changed.has(candidate));
    if (file) add(region, file);
  }
  for (const shared of map.shared ?? []) {
    const file = shared.files.find(candidate => changed.has(candidate));
    if (!file) continue;
    for (const consumer of shared.consumers) add(byId.get(consumer), file, { shared: shared.id, name: shared.name });
  }
  // A shared definition's files reach every consumer, so a component in one is accounted for, not a gap.
  const mapped = new Set([...map.regions, ...(map.shared ?? [])].flatMap(entry => entry.files));
  const significant = new Set(map.significant ?? DEFAULT_SIGNIFICANT_COMPONENTS);
  const gaps = [];
  for (const [component, found] of [...locations].sort(([a], [b]) => compare(a, b))) {
    if (!significant.has(component)) continue;
    for (const location of found) {
      if (mapped.has(location.file) || gaps.some(gap => gap.component === component && gap.file === location.file)) continue;
      // A region rendered from the same directory is the likeliest owner; with none, say nothing rather than guess.
      const directory = path.posix.dirname(location.file);
      const neighbour = map.regions.find(region => region.files.some(file => path.posix.dirname(file) === directory));
      gaps.push({ component, file: location.file, line: location.line, missing: "No region or shared definition in the app map lists this file.",
        ...(neighbour ? { likelyOwner: neighbour.id } : {}) });
    }
  }
  const list = [...targets.values()].sort((a, b) => compare(a.view, b.view) || compare(a.region, b.region) || compare(a.mode?.id ?? "", b.mode?.id ?? ""));
  if (list.length > MAX_TARGETS) process.stderr.write(`describe-ui-change: the change touches ${list.length} app map regions; keeping the first ${MAX_TARGETS}.\n`);
  return {
    appMap: { path: APP_MAP_PATH, regions: map.regions.length },
    targets: list.slice(0, MAX_TARGETS),
    ...(gaps.length ? { contextGaps: gaps.slice(0, MAX_GAPS) } : {})
  };
}

const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const URL_LIKE = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>)]+/gi;
const LOCAL_HOST = /\b(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d+)?(?:\/[^\s"'<>)]*)?/gi;

/** A route path or page name; never a URL, which would put a localhost address in the trace. */
function validScreenName(screen, screenFile) {
  if (screen === undefined) {
    if (screenFile !== undefined) throw new Error("--screen-file needs --screen <route or page name>.");
    return undefined;
  }
  const name = String(screen).trim();
  if (!name || name.length > 200) throw new Error("--screen takes a route path or page name of 1 to 200 characters, e.g. /knowledge-base.");
  if (new RegExp(URL_LIKE.source, "i").test(name) || new RegExp(LOCAL_HOST.source, "i").test(name)) {
    const route = name.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").replace(/^[^/?#]*/, "").replace(/[?#].*$/, "") || "/";
    throw new Error(`--screen takes the route path or page name, not a URL or host. Pass --screen ${route} instead of ${name}.`);
  }
  return name;
}

/** The screen's main file: relative to the project root, inside it, and changed or present on disk. */
function validScreenFile(screenFile, root, changedFiles) {
  const raw = String(screenFile).trim().replaceAll("\\", "/");
  if (!raw || raw.startsWith("/") || /^[A-Za-z]:/.test(raw) || path.isAbsolute(raw)) throw new Error(`--screen-file takes a path relative to the project root, not ${screenFile}.`);
  if (raw.split("/").includes("..")) throw new Error(`--screen-file must stay inside the project root; got ${screenFile}.`);
  const file = path.posix.normalize(raw).replace(/^\.\//, "");
  if (file.length > 300) throw new Error("--screen-file is longer than 300 characters.");
  if (!changedFiles.includes(file) && !(existsSync(path.join(root, file)) && statSync(path.join(root, file)).isFile())) {
    throw new Error(`--screen-file ${file} is neither a changed file nor a file in the project at ${root}.`);
  }
  return file;
}

/**
 * The source with its comments blanked to spaces, so offsets and line numbers are unchanged. Script files lose
 * line and block comments (string literals are kept as written); a single-file component loses HTML comments
 * anywhere and script comments inside its <script> blocks only, since template text is not script.
 */
export function maskComments(source, file = "") {
  if (!SFC_FILE.test(file)) return maskScriptComments(source);
  return source
    .replace(/<!--[\s\S]*?(?:-->|$)/g, blank)
    .replace(/(<script\b[^>]*>)([\s\S]*?)(<\/script\s*>)/gi, (_, open, body, close) => open + maskScriptComments(body) + close);
}

const blank = text => text.replace(/[^\n]/g, " ");

function maskScriptComments(source) {
  let out = "";
  let index = 0;
  while (index < source.length) {
    const char = source[index];
    const next = source[index + 1];
    let end;
    if (char === "/" && next === "/") {
      end = source.indexOf("\n", index);
      if (end < 0) end = source.length;
      out += blank(source.slice(index, end));
    } else if (char === "/" && next === "*") {
      end = source.indexOf("*/", index + 2);
      end = end < 0 ? source.length : end + 2;
      out += blank(source.slice(index, end));
    } else if (char === "\"" || char === "'" || char === "`") {
      // Quoted strings end at their quote, or at a line break unless template literals.
      end = index + 1;
      while (end < source.length && source[end] !== char && (char === "`" || source[end] !== "\n")) end += source[end] === "\\" ? 2 : 1;
      end = Math.min(end + 1, source.length);
      out += source.slice(index, end);
    } else {
      end = index + 1;
      out += char;
    }
    index = end;
  }
  return out;
}

/** Components (sorted, capped) and the surfaces they imply, over file sources. */
export function describeSources(sources, detection = ACORN_DETECTION) {
  const found = new Set();
  for (const source of sources) for (const name of componentsIn(source, detection)) found.add(name);
  return summarizeComponents(found, detection);
}

function summarizeComponents(found, detection) {
  const components = [...found].filter(name => COMPONENT_NAME.test(name)).sort().slice(0, MAX_COMPONENTS);
  const surfaces = Object.entries(detection.surfaces).filter(([, names]) => names.some(name => found.has(name))).map(([surface]) => surface);
  return { components, surfaces };
}

/** Design-system components a file renders or imports, per the detection's component sources. */
export function componentsIn(source, detection = ACORN_DETECTION) {
  return new Set(componentMatches(source, detection).map(item => item.name));
}

/**
 * Every place componentsIn finds a component, in source order: `{ name, line, match }` with a 1-based line and
 * the matched snippet (`<AcornButton>`, `<acorn-confirmation-dialog>`, `import { AcornButton }`).
 */
export function componentLocations(source, detection = ACORN_DETECTION) {
  const starts = [0];
  for (let index = source.indexOf("\n"); index !== -1; index = source.indexOf("\n", index + 1)) starts.push(index + 1);
  const lineAt = offset => {
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (starts[middle] <= offset) low = middle; else high = middle - 1;
    }
    return low + 1;
  };
  return componentMatches(source, detection)
    .sort((a, b) => a.index - b.index)
    .map(({ name, index, end, match }) => ({ name, line: lineAt(index), endLine: lineAt(end), match: match.slice(0, MAX_MATCH) }));
}

/** Matches per component source, in the order componentsIn adds names: tags, kebab-case tags, then imports. */
function componentMatches(source, detection) {
  const found = [];
  for (const { packages, tagPrefix, namePrefix } of detection.componentSources) {
    if (tagPrefix) {
      const kebabPrefix = kebab(tagPrefix);
      for (const match of source.matchAll(new RegExp(`<${tagPrefix}([A-Z][A-Za-z0-9]*)(?=[\\s/>])`, "g"))) found.push({ name: match[1], index: match.index, end: elementEnd(source, match.index, `${tagPrefix}${match[1]}`), match: `<${tagPrefix}${match[1]}>` });
      for (const match of source.matchAll(new RegExp(`<${kebabPrefix}-([a-z][a-z0-9-]*)(?=[\\s/>])`, "g"))) found.push({ name: pascal(match[1]), index: match.index, end: elementEnd(source, match.index, `${kebabPrefix}-${match[1]}`), match: `<${kebabPrefix}-${match[1]}>` });
    }
    if (!packages.length) continue;
    const fromPackage = new RegExp(`^(?:${packages.map(glob).join("|")})(?:/.*)?$`);
    const named = new RegExp(`^${namePrefix ?? ""}([A-Z][A-Za-z0-9]*)$`);
    for (const match of source.matchAll(/import\s+(type\s+)?\{([^}]*)\}\s*from\s*["']([^"']+)["']/g)) {
      if (match[1] || !fromPackage.test(match[3])) continue;
      let offset = match.index + match[0].indexOf("{") + 1;
      for (const part of match[2].split(",")) {
        const specifier = part.trim();
        const index = offset + part.indexOf(specifier);
        offset += part.length + 1;
        if (!specifier || /^type\s/.test(specifier)) continue;
        const name = specifier.split(/\s+as\s+/)[0].match(named)?.[1];
        if (name) found.push({ name, index, end: index, match: `import { ${specifier.replace(/\s+/g, " ")} }` });
      }
    }
  }
  return found;
}

/** End of the opening tag that starts at `start`: its closing `>` outside quoted attribute values. */
function openingTagEnd(source, start) {
  let quote = null;
  for (let index = start + 1; index < source.length; index++) {
    const char = source[index];
    if (quote) { if (char === quote) quote = null; }
    else if (char === "\"" || char === "'") quote = char;
    else if (char === ">") return index;
  }
  return source.length - 1;
}

/**
 * Offset of the end of the element whose opening tag `<${tag}` starts at `start`: the matching close tag, counting
 * nested elements of the same tag, or the opening tag itself when it is self-closing or never closed.
 */
export function elementEnd(source, start, tag) {
  const openEnd = openingTagEnd(source, start);
  if (source[openEnd - 1] === "/") return openEnd;
  const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`<(/?)${escaped}(?=[\\s/>])`, "g");
  pattern.lastIndex = openEnd + 1;
  let depth = 1;
  for (let match = pattern.exec(source); match; match = pattern.exec(source)) {
    const end = openingTagEnd(source, match.index);
    if (match[1]) {
      if (--depth === 0) return end;
    } else if (source[end - 1] !== "/") depth++;
    pattern.lastIndex = end + 1;
  }
  return openEnd;
}

/**
 * 1-based inclusive line ranges a `git diff --unified=0` touched in the new file. A pure deletion touches the
 * lines on either side of it, so the element that held the deleted lines still counts.
 */
export function changedLineRanges(diff) {
  const ranges = [];
  for (const match of diff.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
    const first = Number(match[1]);
    const count = match[2] === undefined ? 1 : Number(match[2]);
    ranges.push(count === 0 ? [Math.max(first, 1), first + 1] : [first, first + count - 1]);
  }
  return ranges;
}

/** Where the project link lives, relative to the project root. Mirrors UI_REVIEW_PROJECT_LINK_PATH. */
export const PROJECT_LINK_PATH = ".bugspray/ui-review.json";
// Mirrors uiReviewProjectKeySchema and repositoryNameSchema in apps/shared/design-rule-sets.ts.
const PROJECT_KEY = /^[a-z0-9][a-z0-9._-]{0,79}$/;
const REPOSITORY_NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

const toplevel = cwd => execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

/**
 * The project root for `cwd`: the nearest directory from `cwd` up to the git toplevel that holds the project link,
 * so an app in a subdirectory of its repository keeps its own `.bugspray/`; the git toplevel when none on the way does.
 */
export function projectRoot(cwd = process.cwd()) {
  const top = realpathSync(toplevel(cwd));
  for (let directory = realpathSync(cwd); ; directory = path.dirname(directory)) {
    const relative = path.relative(top, directory);
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return top;
    if (existsSync(path.join(directory, PROJECT_LINK_PATH))) return directory;
    if (!relative) return top;
  }
}

/**
 * Why a parsed project link is invalid, or undefined when it is valid. Same rules as uiReviewProjectLinkSchema:
 * an object with exactly `version` (1) and `project` (a project key).
 */
export function projectLinkProblem(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return `${PROJECT_LINK_PATH} must be a JSON object with "version" and "project", not ${Array.isArray(value) ? "an array" : value === null ? "null" : `a ${typeof value}`}.`;
  }
  const unexpected = Object.keys(value).filter(key => key !== "version" && key !== "project");
  if (unexpected.length) {
    return `${PROJECT_LINK_PATH} has unexpected ${unexpected.length === 1 ? "key" : "keys"} ${unexpected.map(key => JSON.stringify(key)).join(", ")}. `
      + `The project link holds only "version" and "project"; rules live in Bugspray Settings, not the repository.`;
  }
  if (!("version" in value)) return `${PROJECT_LINK_PATH} is missing "version". Set "version": 1.`;
  if (value.version !== 1) return `${PROJECT_LINK_PATH} has "version": ${JSON.stringify(value.version)}. Set "version": 1.`;
  if (!("project" in value)) return `${PROJECT_LINK_PATH} is missing "project".`;
  if (typeof value.project !== "string" || !PROJECT_KEY.test(value.project)) {
    return `${PROJECT_LINK_PATH} has invalid project key ${JSON.stringify(value.project)}. A project key is 1-80 characters: `
      + `a lowercase letter or digit, then lowercase letters, digits, dots, underscores or hyphens (e.g. "web-app").`;
  }
  return undefined;
}

/** The problem plus exactly how to create the project link at `file`. */
const projectLinkHelp = (problem, file) => [
  problem,
  "",
  `Write ${file} with exactly this content:`,
  "",
  `${JSON.stringify({ version: 1, project: "<project key>" }, null, 2)}`,
  "",
  "Call list_ui_review_projects on the Bugspray MCP server to find the project key (or create the project in Bugspray Settings → UI review), commit the file, and rerun this script.",
  "For a new Acorn app, the setup-acorn-project skill can connect shared rules, project extensions and Acorn detection in one step."
].join("\n");

/**
 * The project link, read from `.bugspray/ui-review.json` at the project root of `cwd` (see projectRoot). Throws an
 * Error naming the problem and the file to write when the link is missing or invalid.
 */
export function readProjectLink(cwd = process.cwd()) {
  const file = path.join(projectRoot(cwd), PROJECT_LINK_PATH);
  if (!existsSync(file)) {
    throw new Error(projectLinkHelp(`No project link: ${file} does not exist. It names the Bugspray UI review project this repository reviews against.`, file));
  }
  const { value, problem: invalid } = readJson(file);
  if (invalid) throw new Error(projectLinkHelp(`${PROJECT_LINK_PATH} is not valid JSON (${invalid}).`, file));
  const problem = projectLinkProblem(value);
  if (problem) throw new Error(projectLinkHelp(problem, file));
  return { version: 1, project: value.project };
}

/** owner/name from a GitHub remote URL (scp-like, https with or without credentials, ssh://), or undefined. */
export function parseRepositoryUrl(url) {
  const value = url.trim();
  let host, pathname;
  const scp = /^(?:[^@/:]+@)?([^/:]+):(?!\/\/)(.+)$/.exec(value);
  if (scp && !/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    [, host, pathname] = scp;
  } else {
    try {
      const parsed = new URL(value);
      if (!["https:", "http:", "ssh:", "git:"].includes(parsed.protocol)) return undefined;
      host = parsed.hostname;
      pathname = decodeURIComponent(parsed.pathname);
    } catch {
      return undefined;
    }
  }
  if (host.toLowerCase() !== "github.com") return undefined;
  const name = pathname.replace(/^\/+|\/+$/g, "").replace(/\.git$/, "");
  return REPOSITORY_NAME.test(name) && name.length <= 200 ? name : undefined;
}

/** A remote URL with any user:password@ removed, safe to print. */
const withoutCredentials = url => url.trim().replace(/^([a-z][a-z0-9+.-]*:\/\/)[^@/]*@/i, "$1");

/** owner/name of the GitHub `origin` remote of `cwd`'s repository, or undefined with a note on stderr. */
export function originRepository(cwd = process.cwd()) {
  let url;
  try {
    url = execFileSync("git", ["remote", "get-url", "origin"], { cwd: toplevel(cwd), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch {
    process.stderr.write("describe-ui-change: no origin remote; omitting repository.\n");
    return undefined;
  }
  const repository = parseRepositoryUrl(url);
  if (!repository) process.stderr.write(`describe-ui-change: origin ${withoutCredentials(url)} is not a GitHub owner/name URL; omitting repository.\n`);
  return repository;
}

const glob = pattern => pattern.split("*").map(part => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*");
const kebab = pascalName => pascalName.replace(/(?<!^)([A-Z])/g, "-$1").toLowerCase();
const pascal = kebabName => kebabName.split("-").map(part => part[0].toUpperCase() + part.slice(1)).join("");

/**
 * Settings from --detection: get_ui_change_detection's response, a resolved detection, or stored settings
 * (`{preset: "acorn"}`, `{preset: "custom", ...}`). Undefined, or a response with `detection: null`, falls back
 * to the Acorn preset with a warning naming the response's project, else `project` (the repository's linked project).
 */
export function resolveDetection(input, project) {
  const response = input && typeof input === "object" && "detection" in input ? input : null;
  const value = response ? response.detection : input;
  const lintPackages = response ? stringList(response.lintPackages ?? [], "lintPackages") : null;
  if (value == null) {
    const meta = { source: "default", preset: "acorn", warning: defaultWarning(response?.project ?? project, { passed: Boolean(response) }) };
    return { detection: ACORN_DETECTION, lintPackages: lintPackages ?? [ACORN_LINT_PACKAGE], meta };
  }
  const detection = value.preset === "acorn" && !value.componentSources ? ACORN_DETECTION : checkDetection(value);
  return { detection, lintPackages: lintPackages ?? (detection.preset === "acorn" ? [ACORN_LINT_PACKAGE] : []), meta: { source: "project", preset: detection.preset } };
}

function checkDetection(value) {
  const fail = message => { throw new Error(`--detection: ${message}`); };
  if (typeof value !== "object" || !Array.isArray(value.componentSources) || !value.componentSources.length) fail("expected get_ui_change_detection's response or a detection with componentSources and surfaces.");
  const componentSources = value.componentSources.map((source, index) => {
    const prefixOf = key => {
      const prefix = source?.[key] ?? null;
      if (prefix !== null && !/^[A-Z][A-Za-z0-9]{0,31}$/.test(prefix)) fail(`componentSources[${index}].${key} must be a PascalCase prefix or null.`);
      return prefix;
    };
    const packages = stringList(source?.packages, `componentSources[${index}].packages`);
    const tagPrefix = prefixOf("tagPrefix");
    if (!packages.length && !tagPrefix) fail(`componentSources[${index}] needs a package pattern or a tag prefix.`);
    return { packages, tagPrefix, namePrefix: prefixOf("namePrefix") };
  });
  if (!value.surfaces || typeof value.surfaces !== "object" || Array.isArray(value.surfaces)) fail("surfaces must map surface keys to component names.");
  const surfaces = Object.fromEntries(Object.entries(value.surfaces).map(([key, names]) => [key, stringList(names, `surfaces.${key}`)]));
  return { preset: value.preset === "acorn" ? "acorn" : null, componentSources, surfaces };
}

function stringList(value, label) {
  if (!Array.isArray(value) || value.some(item => typeof item !== "string")) throw new Error(`--detection: ${label} must be a list of strings.`);
  return value;
}

/**
 * Installed version of a package in the project at `root`: the lockfile in `lockRoot` (see lockfileRoot), then
 * node_modules, then the lowest version package.json allows.
 */
export function installedVersion(root, name, lockRoot = root) {
  const reader = directory => file => { try { return readFileSync(path.join(directory, file), "utf8"); } catch { return null; } };
  const read = reader(root);
  const locked = lockedVersions(reader(lockRoot), name);
  if (locked.length) return { version: lowest(locked), source: "lockfile" };
  const installed = read(`node_modules/${name}/package.json`);
  if (installed) {
    const version = parseJson(installed)?.version;
    if (typeof version === "string") return { version, source: "node_modules" };
  }
  const workspace = manifests(root, read);
  // The design system's own repository: the workspace package is the installed one.
  const own = workspace.find(manifest => manifest.name === name && typeof manifest.version === "string");
  if (own) return { version: own.version, source: "package.json" };
  const ranges = workspace.flatMap(manifest => ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]
    .map(field => manifest[field]?.[name]).filter(range => typeof range === "string" && range.trim()));
  if (!ranges.length) return { version: null, source: "missing" };
  // Ranges without a version (workspace:*, a git URL, latest) are reported raw; Bugspray treats them as unknown, not missing.
  const minimums = ranges.map(minimumOf).filter(Boolean);
  return { version: minimums.length ? lowest(minimums) : ranges[0].trim().slice(0, 64), source: "package.json" };
}

function lockedVersions(read, name) {
  const escaped = name.replace(/[.+?^${}()|[\]\\/]/g, "\\$&");
  const versions = [];
  const pnpm = read("pnpm-lock.yaml");
  if (pnpm) {
    // v6+ `'name@1.2.3(peer@x)':` and `/name@1.2.3:` keys, v5 `/name/1.2.3:` keys.
    for (const match of pnpm.matchAll(new RegExp(`^\\s+['"]?/?${escaped}[@/](\\d[^:'"(\\s]*)`, "gm"))) versions.push(match[1]);
  }
  const npm = parseJson(read("package-lock.json"));
  if (npm) {
    for (const [key, entry] of Object.entries(npm.packages ?? {})) if (key === `node_modules/${name}` || key.endsWith(`/node_modules/${name}`)) versions.push(entry?.version);
    if (!npm.packages) versions.push(npm.dependencies?.[name]?.version);
  }
  const yarn = read("yarn.lock");
  if (yarn) {
    for (const block of yarn.split(/\n\s*\n/)) {
      const [header, ...body] = block.split("\n").filter(line => line.trim() && !line.startsWith("#"));
      if (!header || /^\s/.test(header)) continue;
      const descriptors = header.replace(/:$/, "").split(",").map(item => item.trim().replace(/^"|"$/g, ""));
      if (descriptors.some(item => item.startsWith(`${name}@`))) versions.push(body.join("\n").match(/^\s+version:?\s+"?([^"\s]+)"?/m)?.[1]);
    }
  }
  const bun = read("bun.lock");
  if (bun) for (const match of bun.matchAll(new RegExp(`\\[\\s*"${escaped}@(\\d[^"]*)"`, "g"))) versions.push(match[1]);
  return versions.filter(version => typeof version === "string" && /^\d/.test(version));
}

/** Root package.json plus workspace package.json files (`dir`, `dir/*` and `dir/**` patterns). */
function manifests(root, read) {
  const rootManifest = parseJson(read("package.json"));
  const workspaces = rootManifest?.workspaces;
  const pnpmPackages = (read("pnpm-workspace.yaml") ?? "").match(/^packages:\s*\n((?:[ \t]+.*\n?|\s*\n)*)/m)?.[1] ?? "";
  const patterns = [...(Array.isArray(workspaces) ? workspaces : workspaces?.packages ?? []),
    ...[...pnpmPackages.matchAll(/^\s+-\s+['"]?([^'"#\n]+?)['"]?\s*$/gm)].map(match => match[1])];
  const directories = patterns.filter(pattern => typeof pattern === "string" && !pattern.startsWith("!")).flatMap(pattern => {
    const directory = pattern.replace(/\/\*\*?$/, "");
    if (directory === pattern) return [directory];
    try { return readdirSync(path.join(root, directory), { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => `${directory}/${entry.name}`); }
    catch { return []; }
  });
  return [rootManifest, ...directories.map(directory => parseJson(read(`${directory}/package.json`)))].filter(manifest => manifest && typeof manifest === "object");
}

/** Lowest version a range allows (`^1.2` -> 1.2.0, `>=1 || ~0.9.1` -> 0.9.1); null for tags, URLs and workspace ranges. */
export function minimumOf(range) {
  if (/^(?:workspace|file|link|git|https?|github):|^\*$|^latest$/.test(range.trim())) return null;
  const versions = [...range.matchAll(/(?<![\w.])(\d+)(?:\.(\d+))?(?:\.(\d+))?(-[0-9A-Za-z.-]+)?/g)]
    .map(([, major, minor = "0", patch = "0", pre = ""]) => `${major}.${minor}.${patch}${pre}`);
  return versions.length ? lowest(versions) : null;
}

const lowest = versions => versions.reduce((low, version) => compareVersions(version, low) < 0 ? version : low);

/** Same ordering as compareVersions in apps/shared/ui-change-detection.ts; unparseable versions sort last. */
function compareVersions(a, b) {
  const parse = value => value.trim().match(/^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/);
  const left = parse(a), right = parse(b);
  if (!left || !right) return left ? -1 : right ? 1 : 0;
  for (let index = 1; index <= 3; index++) {
    const difference = Number(left[index]) - Number(right[index]);
    if (difference) return Math.sign(difference);
  }
  if (left[4] === right[4]) return 0;
  if (!left[4]) return 1;
  if (!right[4]) return -1;
  return left[4] < right[4] ? -1 : 1;
}

const LOCKFILES = [["pnpm-lock.yaml", "pnpm"], ["bun.lock", "bun"], ["bun.lockb", "bun"], ["yarn.lock", "yarn"], ["package-lock.json", "npm"]];

/**
 * Where the project's lockfile lives: the project root when it has one, else the repository root, as for a
 * workspace member whose workspace is locked at the git toplevel.
 */
export function lockfileRoot(root, repositoryRoot = root) {
  return LOCKFILES.some(([file]) => existsSync(path.join(root, file))) ? root : repositoryRoot;
}

export function detectPackageManager(root) {
  const declared = parseJson((() => { try { return readFileSync(path.join(root, "package.json"), "utf8"); } catch { return null; } })())?.packageManager;
  const named = typeof declared === "string" ? declared.match(/^(pnpm|npm|yarn|bun)@/)?.[1] : undefined;
  if (named) return named;
  return LOCKFILES.find(([file]) => existsSync(path.join(root, file)))?.[1];
}

function parseJson(text) {
  if (!text) return null;
  try { return JSON.parse(text); } catch { return null; }
}

/** 1-based inclusive line ranges of top-level <style> blocks in a single-file component. */
export function styleRanges(source) {
  const ranges = [];
  const lines = source.split("\n");
  let start = 0;
  for (const [index, line] of lines.entries()) {
    if (!start && /^\s*<style[\s>]/.test(line)) start = index + 1;
    if (start && /<\/style>/.test(line)) { ranges.push([start, index + 1]); start = 0; }
  }
  if (start) ranges.push([start, lines.length]);
  return ranges;
}

/** Whether a zero-context diff of an SFC touches its <style> block (new-file line numbers). */
export function touchesStyle(source, diff) {
  return styleChangeLocation(source, diff) !== undefined;
}

/**
 * The first line of an SFC's <style> block that a zero-context diff touches, as `{ line, match }` (1-based, the
 * trimmed source line), or undefined. A removed <style> block reports the hunk's position with match "<style>".
 */
export function styleChangeLocation(source, diff) {
  const ranges = styleRanges(source);
  const sourceLines = source.split("\n");
  if (!ranges.length) {
    let hunkStart = 1;
    for (const line of diff.split("\n")) {
      const hunk = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)/);
      if (hunk) hunkStart = Math.max(Number(hunk[1]), 1);
      else if (/^-\s*<style[\s>]/.test(line)) return { line: Math.min(hunkStart, sourceLines.length), match: "<style>" };
    }
    return undefined;
  }
  for (const match of diff.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
    const first = Number(match[1]);
    const count = match[2] === undefined ? 1 : Number(match[2]);
    // A pure deletion (count 0) sits after line `first`; treat it as touching that line.
    const last = count === 0 ? first : first + count - 1;
    const from = count === 0 ? Math.max(first, 1) : first;
    const range = ranges.find(([start, end]) => from <= end && last >= start);
    if (range) {
      const line = Math.max(from, range[0]);
      return { line, match: snippet(sourceLines[line - 1] ?? "") };
    }
  }
  return undefined;
}

/** The opening <style> line of an SFC (for untracked files, where the whole block is new), or undefined. */
export function styleOpeningLocation(source) {
  const [range] = styleRanges(source);
  return range ? { line: range[0], match: snippet(source.split("\n")[range[0] - 1]) } : undefined;
}

/** A trimmed source line for `match`, without URLs or local addresses, at most 120 characters. */
const snippet = line => line.trim().replace(URL_LIKE, "[url]").replace(LOCAL_HOST, "[url]").slice(0, MAX_MATCH);

const OPTIONS = { "--base": "base", "--cwd": "cwd", "--detection": "detection", "--screen": "screen", "--screen-file": "screenFile" };

function parseArgs(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg in OPTIONS) {
      const value = argv[++index];
      if (value === undefined || value.startsWith("--")) throw new Error(`${arg} needs a value.`);
      options[OPTIONS[arg]] = value;
    } else if (arg === "--help" || arg === "-h") options.help = true;
    else throw new Error(`Unknown argument ${arg}`);
  }
  return options;
}

function readDetection(file) {
  const text = file === "-" ? readFileSync(0, "utf8") : readFileSync(path.resolve(file), "utf8");
  try { return JSON.parse(text); } catch (error) { throw new Error(`--detection ${file} is not JSON: ${error instanceof Error ? error.message : error}`); }
}

const USAGE = `Usage: node describe-ui-change.mjs [--base origin/main] [--cwd <repo>] [--detection <file>|-] [--screen <route or page name>] [--screen-file <path>]

  --base         Branch or commit to diff against (merge base with HEAD). Default origin/main.
  --cwd          Repository to describe. Default the current directory.
  --detection    get_ui_change_detection's response (or its detection object) as JSON; - reads stdin.
                 Without it, the built-in Acorn preset is used and a warning is printed.
  --screen       The screen you are working on: a route path such as /knowledge-base, or a page name. Never a URL.
  --screen-file  The screen's main file, repository-relative. Needs --screen.
`;

// realpath: ESM resolves symlinks in import.meta.url, so a symlinked plugin directory would otherwise never run.
if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const options = parseArgs(process.argv.slice(2));
    if (options.help) {
      process.stdout.write(USAGE);
    } else {
      const cwd = options.cwd ?? process.cwd();
      const { project } = readProjectLink(cwd);
      const input = options.detection === undefined ? undefined : readDetection(options.detection);
      for (const notice of Array.isArray(input?.notices) ? input.notices : []) process.stderr.write(`describe-ui-change: ${notice}\n`);
      if (typeof input?.project === "string" && input.project !== project) {
        process.stderr.write(`describe-ui-change: --detection is get_ui_change_detection's response for project ${input.project}, but ${PROJECT_LINK_PATH} links project ${project}. Call get_ui_change_detection with project "${project}".\n`);
      }
      const change = describeUiChange({ base: options.base, cwd, detection: input, project, screen: options.screen, screenFile: options.screenFile });
      const repository = originRepository(cwd);
      process.stdout.write(`${JSON.stringify({ project, ...(repository ? { repository } : {}), change }, null, 2)}\n`);
    }
  } catch (error) {
    process.stderr.write(`describe-ui-change: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
}
