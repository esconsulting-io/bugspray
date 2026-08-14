// Hand-rolled reverse import graph. The PR gate answers "which route entrypoints can
// reach this changed file", which only needs module specifiers and alias resolution --
// not a bundler, a type checker, or an installed toolchain for the analyzed repository.

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { scanImportSpecifiers } from "./js-source-scan.js";

export type SourceTree = {
  exists(path: string): boolean;
  readFile(path: string): string | null;
  listFiles(root: string): string[];
};

export type ImportEdge = {
  importer: string;
  specifier: string;
};

export type ImportGraph = {
  files: string[];
  importers: Map<string, ImportEdge[]>;
  unresolved: { file: string; specifier: string }[];
};

export type ImportChain = {
  target: string;
  distance: number;
  chain: string[];
  specifiers: string[];
};

export type BuildImportGraphOptions = {
  tree: SourceTree;
  aliases?: Record<string, string>;
  roots?: string[];
  extraFiles?: string[];
  extensions?: string[];
};

export const DEFAULT_SOURCE_EXTENSIONS = [
  ".ts",
  ".tsx",
  ".mts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".vue",
];

const RESOLUTION_EXTENSIONS = ["", ...DEFAULT_SOURCE_EXTENSIONS, ".json"];

export function normalizeRepoPath(path: string): string {
  const segments: string[] = [];
  for (const segment of path.split("/")) {
    if (segment === "" || segment === ".") {
      continue;
    }
    if (segment === "..") {
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return segments.join("/");
}

export function createFileSystemSourceTree(repoRoot: string): SourceTree {
  const root = repoRoot.replace(/\/$/, "");
  const absolute = (path: string) => `${root}/${normalizeRepoPath(path)}`;
  return {
    exists(path) {
      const target = absolute(path);
      return existsSync(target) && statSync(target).isFile();
    },
    readFile(path) {
      const target = absolute(path);
      if (!existsSync(target) || !statSync(target).isFile()) {
        return null;
      }
      return readFileSync(target, "utf8");
    },
    listFiles(dir) {
      const files: string[] = [];
      const walk = (relative: string) => {
        const target = absolute(relative);
        if (!existsSync(target) || !statSync(target).isDirectory()) {
          return;
        }
        for (const entry of readdirSync(target, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
          if (entry.name === "node_modules" || entry.name.startsWith(".")) {
            continue;
          }
          const child = `${relative}/${entry.name}`;
          if (entry.isDirectory()) {
            walk(child);
          } else if (entry.isFile()) {
            files.push(normalizeRepoPath(child));
          }
        }
      };
      walk(dir);
      return files;
    },
  };
}

export function createSpecifierResolver(tree: SourceTree, aliases: Record<string, string> = {}) {
  const aliasEntries = Object.entries(aliases).sort(([left], [right]) => right.length - left.length);
  const cache = new Map<string, string | null>();
  const looksInternal = (specifier: string) =>
    specifier.startsWith(".") ||
    specifier.startsWith("/") ||
    aliasEntries.some(([alias]) => specifier === alias || specifier.startsWith(`${alias}/`));

  const resolve = (fromFile: string, rawSpecifier: string): string | null => {
    const specifier = rawSpecifier.split("?")[0];
    if (!looksInternal(specifier)) {
      return null;
    }
    const key = `${fromFile}\x00${specifier}`;
    const cached = cache.get(key);
    if (cached !== undefined) {
      return cached;
    }
    const base = toRepoRelative(fromFile, specifier, aliasEntries);
    const resolved = base === null ? null : resolveFile(tree, base);
    cache.set(key, resolved);
    return resolved;
  };

  return { resolve, looksInternal };
}

export function buildImportGraph(options: BuildImportGraphOptions): ImportGraph {
  const { tree, aliases = {}, roots = ["src"], extraFiles = [], extensions = DEFAULT_SOURCE_EXTENSIONS } = options;
  const { resolve, looksInternal } = createSpecifierResolver(tree, aliases);
  const scannable = new Set<string>();
  for (const root of roots) {
    for (const file of tree.listFiles(root)) {
      if (extensions.some((extension) => file.endsWith(extension))) {
        scannable.add(file);
      }
    }
  }
  for (const file of extraFiles) {
    const normalized = normalizeRepoPath(file);
    if (tree.exists(normalized)) {
      scannable.add(normalized);
    }
  }
  const files = [...scannable].sort();
  const importers = new Map<string, ImportEdge[]>();
  const unresolved: { file: string; specifier: string }[] = [];
  for (const file of files) {
    const source = tree.readFile(file);
    if (source === null) {
      continue;
    }
    for (const specifier of scanImportSpecifiers(source, file)) {
      const target = resolve(file, specifier);
      if (target === null) {
        if (looksInternal(specifier)) {
          unresolved.push({ file, specifier });
        }
        continue;
      }
      const edges = importers.get(target) ?? [];
      if (!edges.some((edge) => edge.importer === file && edge.specifier === specifier)) {
        edges.push({ importer: file, specifier });
      }
      importers.set(target, edges);
    }
  }
  for (const edges of importers.values()) {
    edges.sort((left, right) => left.importer.localeCompare(right.importer) || left.specifier.localeCompare(right.specifier));
  }
  return { files, importers, unresolved };
}

export type FindImportChainsOptions = {
  maxDepth?: number;
  // Files that are module-graph entrypoints rather than ordinary intermediates. A route
  // table imports every route component, so traversing through it would make every route
  // reach every other route; such files are entries, and their edges are not transitive.
  exclude?: Set<string>;
  // Dispatch hubs: modules that collect many siblings and hand their importers one of them,
  // selected at runtime. A walk may end on a hub -- changing the hub itself is real -- but
  // never continues through it, because the importer depends on the slice it asked for and
  // not on the sibling that changed. See findHubModules for how the set is derived.
  barriers?: ReadonlySet<string>;
  // Called for each hub the walk declined to expand. A caller needs this to say why a
  // changed file reached no route, instead of reporting it as unimported.
  onBarrier?: (barrier: string) => void;
};

export function findImportChains(
  graph: ImportGraph,
  from: string,
  targets: Set<string>,
  options: FindImportChainsOptions = {}
): Map<string, ImportChain> {
  const { maxDepth = 15, exclude = new Set<string>(), barriers, onBarrier } = options;
  const found = new Map<string, ImportChain>();
  const seen = new Set<string>([from, ...exclude]);
  let frontier: { file: string; chain: string[]; specifiers: string[] }[] = [
    { file: from, chain: [from], specifiers: [] },
  ];
  if (targets.has(from)) {
    found.set(from, { target: from, distance: 0, chain: [from], specifiers: [] });
  }
  for (let depth = 0; depth < maxDepth && frontier.length > 0; depth += 1) {
    const next: typeof frontier = [];
    for (const node of frontier) {
      for (const edge of graph.importers.get(node.file) ?? []) {
        if (seen.has(edge.importer)) {
          continue;
        }
        seen.add(edge.importer);
        const chain = [...node.chain, edge.importer];
        const specifiers = [...node.specifiers, edge.specifier];
        if (targets.has(edge.importer) && !found.has(edge.importer)) {
          found.set(edge.importer, { target: edge.importer, distance: depth + 1, chain, specifiers });
        }
        // Deliberately after the target check and never applied to `from`: a hub that is
        // itself a route component still counts, and changing a hub still fans out fully.
        if (barriers?.has(edge.importer)) {
          onBarrier?.(edge.importer);
          continue;
        }
        next.push({ file: edge.importer, chain, specifiers });
      }
    }
    frontier = next;
  }
  return found;
}

/**
 * A module whose edges are not transitive, with the two measurements that made it one.
 * Reported rather than applied silently: a reader has to be able to see which module
 * absorbed a changed file's blast radius, and check that call for themselves.
 */
export type HubModule = {
  file: string;
  /** Distinct internal modules this file imports. A registry collects; a component composes. */
  importCount: number;
  /** Route components reachable from it, before any hub is applied. */
  routeReach: number;
};

export type FindHubModulesOptions = {
  /** Minimum internal imports before a module can be a hub. */
  minImports?: number;
  /** Minimum share of route components it must reach, as a fraction. */
  minReachRatio?: number;
  maxDepth?: number;
  exclude?: Set<string>;
};

/**
 * Finds the dispatch hubs in a graph.
 *
 * A hub is a module that both collects many siblings (`minImports`) and sits upstream of most
 * of the application (`minReachRatio`). A Vuex module registry, an icon component that renders
 * one of two hundred glyphs by name, and a route table are all this shape: their importers ask
 * for one member, so a change to a different member is not a change to them.
 *
 * Both conditions are required, and the conjunction is the whole point. Reach alone would
 * classify a shared button that four hundred views render as a hub and stop attributing changes
 * to it, which is the opposite of the truth -- a shared button really does endanger every route
 * that renders it. Import count alone would catch any component that composes a dozen children.
 * Only a module that is both a collector and ubiquitous produces the false transitivity.
 */
export function findHubModules(
  graph: ImportGraph,
  targets: Set<string>,
  options: FindHubModulesOptions = {}
): HubModule[] {
  const { minImports = 12, minReachRatio = 0.5, maxDepth = 15, exclude = new Set<string>() } = options;
  if (targets.size === 0) return [];
  const minReach = targets.size * minReachRatio;
  const importCounts = new Map<string, number>();
  for (const edges of graph.importers.values()) {
    for (const edge of edges) {
      importCounts.set(edge.importer, (importCounts.get(edge.importer) ?? 0) + 1);
    }
  }
  const hubs: HubModule[] = [];
  // Reach is only measured for modules that already cleared the import bar, so this stays a
  // walk over a handful of candidates rather than over every file in the repository.
  for (const [file, importCount] of importCounts) {
    if (importCount < minImports || exclude.has(file)) continue;
    const routeReach = countRouteReach(graph, file, targets, maxDepth, exclude);
    if (routeReach >= minReach) hubs.push({ file, importCount, routeReach });
  }
  return hubs.sort((left, right) => right.routeReach - left.routeReach || left.file.localeCompare(right.file));
}

function countRouteReach(
  graph: ImportGraph,
  from: string,
  targets: Set<string>,
  maxDepth: number,
  exclude: Set<string>
) {
  const seen = new Set<string>([from, ...exclude]);
  let frontier = [from];
  let reached = targets.has(from) ? 1 : 0;
  for (let depth = 0; depth < maxDepth && frontier.length > 0; depth += 1) {
    const next: string[] = [];
    for (const file of frontier) {
      for (const edge of graph.importers.get(file) ?? []) {
        if (seen.has(edge.importer)) continue;
        seen.add(edge.importer);
        if (targets.has(edge.importer)) reached += 1;
        next.push(edge.importer);
      }
    }
    frontier = next;
  }
  return reached;
}

function toRepoRelative(
  fromFile: string,
  specifier: string,
  aliasEntries: [string, string][]
): string | null {
  if (specifier.startsWith(".")) {
    const directory = fromFile.split("/").slice(0, -1).join("/");
    return normalizeRepoPath(`${directory}/${specifier}`);
  }
  if (specifier.startsWith("/")) {
    return normalizeRepoPath(specifier);
  }
  for (const [alias, target] of aliasEntries) {
    if (specifier === alias) {
      return normalizeRepoPath(target);
    }
    if (specifier.startsWith(`${alias}/`)) {
      return normalizeRepoPath(`${target}/${specifier.slice(alias.length + 1)}`);
    }
  }
  return null;
}

function resolveFile(tree: SourceTree, base: string): string | null {
  for (const extension of RESOLUTION_EXTENSIONS) {
    const candidate = `${base}${extension}`;
    if (candidate !== "" && tree.exists(candidate)) {
      return candidate;
    }
  }
  for (const extension of RESOLUTION_EXTENSIONS) {
    if (extension === "") {
      continue;
    }
    const candidate = `${base}/index${extension}`;
    if (tree.exists(candidate)) {
      return candidate;
    }
  }
  return null;
}
