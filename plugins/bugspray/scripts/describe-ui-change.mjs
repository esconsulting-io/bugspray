#!/usr/bin/env node
// Describe a UI change for Bugspray's select_ui_rules, deterministically, from git.
//
//   node describe-ui-change.mjs [--base origin/main] [--cwd <repo>]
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
//
// Dependency-free so it runs from the installed plugin directory in any repository.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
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

export function describeUiChange({ base = "origin/main", cwd = process.cwd() } = {}) {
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

  const components = new Set();
  let styleChanged = false;
  for (const file of changedFiles) {
    const absolute = path.join(root, file);
    if (!SOURCE_FILE.test(file) || !existsSync(absolute)) continue;
    const source = readFileSync(absolute, "utf8");
    for (const name of componentsIn(source)) components.add(name);
    if (!styleChanged && SFC_FILE.test(file)) {
      styleChanged = untrackedSet.has(file) ? styleRanges(source).length > 0
        : touchesStyle(source, git("diff", "--unified=0", "--no-renames", mergeBase, "--", file));
    }
  }

  const componentList = [...components].filter(name => COMPONENT_NAME.test(name)).sort().slice(0, MAX_COMPONENTS);
  const surfaces = Object.entries(SURFACES).filter(([, names]) => names.some(name => components.has(name))).map(([surface]) => surface);
  return {
    changedFiles,
    ...(componentList.length ? { components: componentList } : {}),
    ...(surfaces.length ? { surfaces } : {}),
    ...(styleChanged ? { styleChanged } : {})
  };
}

/** Acorn components a file renders (`<AcornX`, `<acorn-x`) or imports from an Acorn package. */
export function componentsIn(source) {
  const names = new Set();
  for (const match of source.matchAll(/<Acorn([A-Z][A-Za-z0-9]*)(?=[\s/>])/g)) names.add(match[1]);
  for (const match of source.matchAll(/<acorn-([a-z][a-z0-9-]*)(?=[\s/>])/g)) names.add(pascal(match[1]));
  for (const match of source.matchAll(/import\s+(type\s+)?\{([^}]*)\}\s*from\s*["']@esconsulting-io\/acorn-ui-[a-z-]+["']/g)) {
    if (match[1]) continue;
    for (const specifier of match[2].split(",").map(item => item.trim())) {
      if (!specifier || /^type\s/.test(specifier)) continue;
      const name = specifier.split(/\s+as\s+/)[0].match(/^Acorn([A-Z][A-Za-z0-9]*)$/)?.[1];
      if (name) names.add(name);
    }
  }
  return names;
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
  const ranges = styleRanges(source);
  if (!ranges.length) return /^-\s*<style[\s>]/m.test(diff);
  for (const match of diff.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
    const first = Number(match[1]);
    const count = match[2] === undefined ? 1 : Number(match[2]);
    // A pure deletion (count 0) sits after line `first`; treat it as touching that line.
    const last = count === 0 ? first : first + count - 1;
    const from = count === 0 ? Math.max(first, 1) : first;
    if (ranges.some(([start, end]) => from <= end && last >= start)) return true;
  }
  return false;
}

function parseArgs(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--base" || arg === "--cwd") options[arg.slice(2)] = argv[++index];
    else if (arg === "--help" || arg === "-h") options.help = true;
    else throw new Error(`Unknown argument ${arg}`);
  }
  return options;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  try {
    const options = parseArgs(process.argv.slice(2));
    if (options.help) {
      process.stdout.write("Usage: node describe-ui-change.mjs [--base origin/main] [--cwd <repo>]\n");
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
