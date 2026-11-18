#!/usr/bin/env node
// Describe a UI change for Bugspray's select_ui_rules, deterministically, from git.
//
//   node describe-ui-change.mjs [--base origin/main] [--cwd <repo>] [--screen <route or page name>] [--screen-file <path>]
//
// Prints { "project": "<key>", "repository": "owner/name", "change": { ... } } as JSON on stdout. Pass
// project, repository and change unchanged to select_ui_rules and review_ui; do not add or remove
// components or surfaces by hand.
//
// - project: the key in the repository's project link, `.bugspray/ui-review.json` at the git toplevel,
//   which is exactly { "version": 1, "project": "<project key>" }. It names the UI review project; the
//   rules themselves live in Bugspray Settings, never in the repository. A missing or invalid project link
//   exits non-zero with the problem and the file to write on stderr, and nothing on stdout.
// - repository: owner/name parsed from the GitHub `origin` remote. Omitted (with a note on stderr) when
//   there is no origin or it is not a GitHub owner/name URL. Credentials in the URL are never printed.
//
// `change` (RuleSelectionChange):
// - changedFiles: files that differ between the merge base with --base and the working tree, plus
//   untracked files (git's exclude rules apply). Repository-relative, sorted, at most 300.
// - components: design-system components that changed .vue/.ts/.tsx/.js files render or import, named
//   without the `Acorn` prefix to match manifest `appliesTo.components` (AcornButton -> Button,
//   <acorn-confirmation-dialog> -> ConfirmationDialog). The whole file counts, not just the changed lines:
//   a rule about a table applies to any edit of the screen that renders the table.
// - surfaces: derived from components with SURFACES below. Edit that map, not the output.
// - styleChanged: true when a changed .vue/.svelte file's diff touches its <style> block.
// - screen: the screen you are working on, from --screen (a route path such as /knowledge-base, or a page
//   name; never a URL) and optionally --screen-file (its main file, repository-relative). Rule traces are
//   grouped by it.
// - detections: where each of the above was found, so a rule trace can cite file and line. Per component,
//   the first 3 locations in sorted file order (`<AcornButton>`, `<acorn-confirmation-dialog>`, or
//   `import { AcornButton }`); per surface, the first location of the component that implied it (`via`);
//   for styleChanged, the first changed line of the <style> block (the <style> line for an untracked file).
//   Components, then surfaces, then style; at most 48 * 3 + 6 + 1 entries.
//
// Dependency-free so it runs from the installed plugin directory in any repository.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

/** Surface implied by each component. A component may imply none. */
export const SURFACES = {
  table: ["Table", "DataTable"],
  collection: ["Collection", "List", "ListItem", "ReorderableList", "FilterBar", "FilterSet"],
  dialog: ["Dialog", "ConfirmationDialog", "Drawer"],
  form: ["Form", "ConfigurationForm", "FormField", "Input", "TextArea", "Select", "Combobox", "Checkbox", "Radio", "RadioGroup", "FileUpload"],
  settings: ["Switch", "ConfigurationForm"],
  detail: ["InformationList", "SplitLayout", "MembershipLayout"]
};

const MAX_FILES = 300;
const MAX_COMPONENTS = 48;
const SOURCE_FILE = /\.(?:vue|svelte|[cm]?[jt]sx?)$/i;
const SFC_FILE = /\.(?:vue|svelte)$/i;
const COMPONENT_NAME = /^[A-Z][A-Za-z0-9]{0,63}$/;
const LOCATIONS_PER_COMPONENT = 3;
const MAX_MATCH = 120;

export function describeUiChange({ base = "origin/main", cwd = process.cwd(), screen, screenFile } = {}) {
  const screenName = validScreenName(screen, screenFile);
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });
  const root = git("rev-parse", "--show-toplevel").trim();
  const mergeBase = git("merge-base", base, "HEAD").trim();
  const lines = output => output.split("\n").map(line => line.trim()).filter(Boolean);
  const tracked = lines(git("diff", "--name-only", "--no-renames", mergeBase, "--"));
  const untracked = lines(git("ls-files", "--others", "--exclude-standard", "--full-name", ":/"));
  const untrackedSet = new Set(untracked);
  let changedFiles = [...new Set([...tracked, ...untracked])].sort();
  if (!changedFiles.length) throw new Error(`No changes relative to ${base} (merge base ${mergeBase.slice(0, 12)}).`);
  if (changedFiles.length > MAX_FILES) {
    process.stderr.write(`describe-ui-change: ${changedFiles.length} changed files; keeping the first ${MAX_FILES}.\n`);
    changedFiles = changedFiles.slice(0, MAX_FILES);
  }
  const screenPath = screenFile === undefined ? undefined : validScreenFile(screenFile, root, changedFiles);

  const components = new Set();
  /** Component name -> its first locations, in sorted file order then source order. */
  const locations = new Map();
  let styleChanged = false;
  let styleLocation;
  for (const file of changedFiles) {
    const absolute = path.join(root, file);
    if (!SOURCE_FILE.test(file) || !existsSync(absolute)) continue;
    const source = readFileSync(absolute, "utf8");
    for (const name of componentsIn(source)) components.add(name);
    for (const { name, line, match } of componentLocations(source)) {
      const found = locations.get(name) ?? [];
      if (found.length < LOCATIONS_PER_COMPONENT && !found.some(item => item.file === file && item.line === line && item.match === match)) {
        found.push({ file, line, match });
        locations.set(name, found);
      }
    }
    if (!styleChanged && SFC_FILE.test(file)) {
      const location = untrackedSet.has(file) ? styleOpeningLocation(source)
        : styleChangeLocation(source, git("diff", "--unified=0", "--no-renames", mergeBase, "--", file));
      if (location) {
        styleChanged = true;
        styleLocation = { file, ...location };
      }
    }
  }

  const componentList = [...components].filter(name => COMPONENT_NAME.test(name)).sort().slice(0, MAX_COMPONENTS);
  const surfaces = Object.entries(SURFACES).filter(([, names]) => names.some(name => components.has(name))).map(([surface]) => surface);
  const detections = [
    ...componentList.flatMap(name => (locations.get(name) ?? []).map(location => ({ kind: "component", name, ...location }))),
    ...surfaces.flatMap(surface => {
      // The implying component whose first location comes first (file, then line, then name).
      const first = SURFACES[surface].filter(name => componentList.includes(name) && locations.has(name))
        .map(name => ({ name, ...locations.get(name)[0] }))
        .sort((a, b) => compare(a.file, b.file) || a.line - b.line || compare(a.name, b.name))[0];
      return first ? [{ kind: "surface", name: surface, via: first.name, file: first.file, line: first.line, match: first.match }] : [];
    }),
    ...(styleLocation ? [{ kind: "style", name: "style", ...styleLocation }] : [])
  ];
  return {
    changedFiles,
    ...(componentList.length ? { components: componentList } : {}),
    ...(surfaces.length ? { surfaces } : {}),
    ...(styleChanged ? { styleChanged } : {}),
    ...(screenName ? { screen: { name: screenName, ...(screenPath ? { file: screenPath } : {}) } } : {}),
    ...(detections.length ? { detections } : {})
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

/** The screen's main file: repository-relative, inside the repository, and changed or present on disk. */
function validScreenFile(screenFile, root, changedFiles) {
  const raw = String(screenFile).trim().replaceAll("\\", "/");
  if (!raw || raw.startsWith("/") || /^[A-Za-z]:/.test(raw) || path.isAbsolute(raw)) throw new Error(`--screen-file takes a repository-relative path, not ${screenFile}.`);
  if (raw.split("/").includes("..")) throw new Error(`--screen-file must stay inside the repository; got ${screenFile}.`);
  const file = path.posix.normalize(raw).replace(/^\.\//, "");
  if (file.length > 300) throw new Error("--screen-file is longer than 300 characters.");
  if (!changedFiles.includes(file) && !(existsSync(path.join(root, file)) && statSync(path.join(root, file)).isFile())) {
    throw new Error(`--screen-file ${file} is neither a changed file nor a file in the repository at ${root}.`);
  }
  return file;
}

/** Acorn components a file renders (`<AcornX`, `<acorn-x`) or imports from an Acorn package. */
export function componentsIn(source) {
  return new Set(componentMatches(source).map(item => item.name));
}

/**
 * Every place componentsIn finds a component, in source order: `{ name, line, match }` with a 1-based line and
 * the matched snippet (`<AcornButton>`, `<acorn-confirmation-dialog>`, `import { AcornButton }`).
 */
export function componentLocations(source) {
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
  return componentMatches(source)
    .sort((a, b) => a.index - b.index)
    .map(({ name, index, match }) => ({ name, line: lineAt(index), match: match.slice(0, MAX_MATCH) }));
}

/** Matches in the order componentsIn has always added names: tags, kebab-case tags, then imports. */
function componentMatches(source) {
  const found = [];
  for (const match of source.matchAll(/<Acorn([A-Z][A-Za-z0-9]*)(?=[\s/>])/g)) found.push({ name: match[1], index: match.index, match: `<Acorn${match[1]}>` });
  for (const match of source.matchAll(/<acorn-([a-z][a-z0-9-]*)(?=[\s/>])/g)) found.push({ name: pascal(match[1]), index: match.index, match: `<acorn-${match[1]}>` });
  for (const match of source.matchAll(/import\s+(type\s+)?\{([^}]*)\}\s*from\s*["']@esconsulting-io\/acorn-ui-[a-z-]+["']/g)) {
    if (match[1]) continue;
    let offset = match.index + match[0].indexOf("{") + 1;
    for (const part of match[2].split(",")) {
      const specifier = part.trim();
      const index = offset + part.indexOf(specifier);
      offset += part.length + 1;
      if (!specifier || /^type\s/.test(specifier)) continue;
      const name = specifier.split(/\s+as\s+/)[0].match(/^Acorn([A-Z][A-Za-z0-9]*)$/)?.[1];
      if (name) found.push({ name, index, match: `import { ${specifier.replace(/\s+/g, " ")} }` });
    }
  }
  return found;
}

/** Where the project link lives, relative to the git toplevel. Mirrors UI_REVIEW_PROJECT_LINK_PATH. */
export const PROJECT_LINK_PATH = ".bugspray/ui-review.json";
// Mirrors uiReviewProjectKeySchema and repositoryNameSchema in apps/shared/design-rule-sets.ts.
const PROJECT_KEY = /^[a-z0-9][a-z0-9._-]{0,79}$/;
const REPOSITORY_NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

const toplevel = cwd => execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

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
  "Call list_ui_review_projects on the Bugspray MCP server to find the project key (or create the project in Bugspray Settings → UI review), commit the file, and rerun this script."
].join("\n");

/**
 * The repository's project link, read from `.bugspray/ui-review.json` at the git toplevel of `cwd`. Throws an Error
 * naming the problem and the file to write when the link is missing or invalid.
 */
export function readProjectLink(cwd = process.cwd()) {
  const file = path.join(toplevel(cwd), PROJECT_LINK_PATH);
  if (!existsSync(file)) {
    throw new Error(projectLinkHelp(`No project link: ${file} does not exist. It names the Bugspray UI review project this repository reviews against.`, file));
  }
  let value;
  try {
    value = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(projectLinkHelp(`${PROJECT_LINK_PATH} is not valid JSON (${error instanceof Error ? error.message : String(error)}).`, file));
  }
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

const pascal = kebab => kebab.split("-").map(part => part[0].toUpperCase() + part.slice(1)).join("");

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

const USAGE = "Usage: node describe-ui-change.mjs [--base origin/main] [--cwd <repo>] [--screen <route or page name>] [--screen-file <path>]\n";
const OPTIONS = { "--base": "base", "--cwd": "cwd", "--screen": "screen", "--screen-file": "screenFile" };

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

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  try {
    const options = parseArgs(process.argv.slice(2));
    if (options.help) {
      process.stdout.write(USAGE);
    } else {
      const cwd = options.cwd ?? process.cwd();
      const { project } = readProjectLink(cwd);
      const change = describeUiChange({ ...options, cwd });
      const repository = originRepository(cwd);
      process.stdout.write(`${JSON.stringify({ project, ...(repository ? { repository } : {}), change }, null, 2)}\n`);
    }
  } catch (error) {
    process.stderr.write(`describe-ui-change: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
}
