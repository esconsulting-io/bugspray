#!/usr/bin/env node
// Describe a UI change for Bugspray's select_ui_rules, deterministically, from git.
//
//   node describe-ui-change.mjs [--base origin/main] [--cwd <repo>]
//
// Prints the `change` argument (RuleSelectionChange) as JSON on stdout. Pass it to select_ui_rules and
// review_ui unchanged; do not add or remove components or surfaces by hand.
//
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
      process.stdout.write(`${JSON.stringify(describeUiChange(options), null, 2)}\n`);
    }
  } catch (error) {
    process.stderr.write(`describe-ui-change: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
}
