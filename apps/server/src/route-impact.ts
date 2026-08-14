// Diff-to-impacted-routes analysis for the PR quality gate.
//
// Given a pull request's changed files, this returns the application routes the diff
// puts at risk, why each route is at risk (which changed file reached it, through which
// imports), how much sweep budget each route has earned from prior finding history, and
// which changed files no route can reach. Everything here is static and deterministic:
// the same inputs always produce the same output, and every route carries its own
// justification so a PR comment can explain itself.
//
// A changed file that reaches no route is never silently dropped. It is reported in
// `uncoveredChanges` and pulls `coverage` away from "covered", because a false pass on
// an api/ change is worse than having no gate at all.

import type { Finding } from "../../shared/types.js";
import {
  buildImportGraph,
  createFileSystemSourceTree,
  createSpecifierResolver,
  findHubModules,
  findImportChains,
  normalizeRepoPath,
  type HubModule,
  type ImportGraph,
  type SourceTree,
} from "./import-graph.js";
import {
  matchRouteForUrl,
  parseAliasMap,
  parseFindingUrl,
  parseRouteManifest,
  type RouteManifest,
  type RouteManifestWarning,
  type RouteRecord,
} from "./route-manifest.js";

export type ImpactVia = "route-component" | "import-chain" | "route-manifest";

export type ImpactReason = {
  changedFile: string;
  componentFile: string | null;
  via: ImpactVia;
  distance: number;
  chain: string[];
  specifiers: string[];
};

export type FindingRouteSignal = {
  id: string;
  url: string | null;
  status?: Finding["status"];
  severity?: number;
  hasReproScript?: boolean;
};

export type RouteFindingHistory = {
  total: number;
  open: number;
  withReproScript: number;
  severitySum: number;
  findingIds: string[];
};

export type ImpactWeights = {
  base: number;
  changedFile: number;
  directness: number;
  priorFinding: number;
  openFinding: number;
  reproScriptFinding: number;
  severity: number;
};

// Exported so a caller can re-weight without editing this module. The policy for what
// to do with the resulting numbers (sweep budget, gate outcome) lives with the caller.
export const DEFAULT_IMPACT_WEIGHTS: ImpactWeights = {
  base: 1,
  changedFile: 0.5,
  directness: 2,
  priorFinding: 1,
  openFinding: 1,
  reproScriptFinding: 1.5,
  severity: 0.5,
};

export type ChangedFileRule = {
  id: string;
  pattern: RegExp;
  reason: string;
  // True only when the file provably cannot alter shipped application behavior, which is
  // the sole ground for a caller to treat an unexercisable change as non-blocking.
  // Required, and never defaulted: a rule added later without a verdict blocks, because a
  // classification taxonomy that fails open is worse than one that is noisy.
  nonBlocking: boolean;
};

// First match wins. Exported and overridable so the taxonomy is data, not policy.
export const DEFAULT_CHANGED_FILE_RULES: ChangedFileRule[] = [
  {
    id: "test",
    // `__tests__`, `__mocks__`, `e2e` and `cypress` are unambiguous anywhere in the tree.
    // A bare `test`/`tests` directory is only a test location at the repository root: a
    // product feature directory may legitimately be named `tests`, and treating it as test
    // code hid shipped source from the gate.
    pattern: /(^|\/)(__tests__|__mocks__|e2e|cypress)\/|^tests?\/|\.(spec|test)\.[cm]?[jt]sx?$/,
    reason: "Test code is not shipped to a route.",
    nonBlocking: true,
  },
  {
    id: "backend",
    pattern: /^(api|apis|server|backend|lambda|lambdas|functions|workers?|migrations)\//,
    reason: "Backend code is outside the frontend route graph; a frontend sweep cannot exercise it.",
    // The UI renders what the backend returns, so a backend change is observable through
    // the routes even though no import edge reaches it. A false pass here is the worst
    // outcome this analysis can produce.
    nonBlocking: false,
  },
  {
    id: "ci",
    pattern: /^\.github\/|^\.circleci\/|^\.gitlab-ci\.yml$/,
    reason: "CI configuration does not ship to the application.",
    nonBlocking: true,
  },
  {
    id: "infrastructure",
    pattern: /^(infra|infrastructure|terraform|deploy|charts?|k8s)\/|(^|\/)(Dockerfile|docker-compose\.ya?ml)$/,
    reason: "Infrastructure changes are not observable through the SPA route graph.",
    nonBlocking: true,
  },
  {
    id: "build-config",
    pattern:
      /^[^/]*\.(config|conf)\.[cm]?[jt]s$|^(package(-lock)?\.json|pnpm-lock\.yaml|yarn\.lock|tsconfig[^/]*\.json|jsconfig\.json|\.nvmrc|\.npmrc|\.eslintrc[^/]*|\.prettierrc[^/]*)$/,
    reason: "Build or tooling configuration can change the whole bundle; route impact cannot be attributed statically.",
    // Unattributable is not the same as harmless: this can change every route at once.
    nonBlocking: false,
  },
  {
    id: "docs",
    // `.mdx` is deliberately excluded: it compiles into a real page in an MDX-routed app,
    // so only a plain `.md` file, or anything under a documentation directory, is docs.
    pattern: /\.md$|^docs\/|^instructions\/|^\.agents\/|^generators\//,
    reason: "Documentation does not ship to a route.",
    nonBlocking: true,
  },
  {
    id: "assets",
    pattern: /^public\/|^src\/assets\//,
    reason: "Static assets are referenced outside the module graph.",
    // Assets ship and are user-visible. That the module graph cannot attribute them to a
    // route is exactly why they cannot be waved through.
    nonBlocking: false,
  },
];

// Classifications a caller may treat as non-blocking. Derived from the rules so the list
// cannot drift from the taxonomy, and deliberately an allowlist: `unreachable-source` and
// `missing-from-checkout` are absent, and so is any classification added later.
export const NON_BLOCKING_CLASSIFICATIONS: string[] = DEFAULT_CHANGED_FILE_RULES.filter(
  ({ nonBlocking }) => nonBlocking
).map(({ id }) => id);

export type UncoveredChange = {
  file: string;
  classification: string;
  reason: string;
  // False only for a classification that explicitly declared itself unable to affect
  // shipped behavior. Anything unrecognized blocks.
  blocking: boolean;
};

/**
 * The classification for a changed file whose only path to a route ran through a dispatch hub.
 *
 * It is not the same as `unreachable-source`, and saying so matters: the file is imported, and
 * the analysis declined to follow the edge rather than failing to find one. It blocks, because
 * "we could not attribute this" and "this is safe" are different answers and only one of them
 * is true here.
 */
export const HUB_MEDIATED_CLASSIFICATION = "hub-mediated";

// A route whose component could not be resolved to a file. It is enumerable -- its URL is
// known -- but no changed file can ever be shown to reach it, so its absence from
// `impactedRoutes` proves nothing. Reported separately from `warnings` so a caller can act
// on it without parsing prose.
export type UnresolvedRoute = {
  path: string;
  name: string | null;
  reason: string;
};

// A finding that was not counted towards any route's history, and why. A finding recorded
// against another product's deployment resolves to a local route by pathname alone, so
// dropping it has to be visible rather than silent.
export type IgnoredFinding = {
  id: string;
  url: string | null;
  host: string | null;
  reason: "host" | "unparsable-url" | "no-url";
};

export type ImpactedRoute = {
  path: string;
  name: string | null;
  isRedirect: boolean;
  componentFiles: string[];
  changedFiles: string[];
  reasons: ImpactReason[];
  findingHistory: RouteFindingHistory;
  weight: number;
  weightBreakdown: ImpactWeights;
  budgetShare: number;
};

// "covered" means every changed file reaches at least one route, and is the only value a
// caller may report as a pass. "partial" and "not_covered" both carry changed files no
// sweep can exercise; they are reported with their classification so the caller can say
// what was not covered, never so it can ignore them.
export type RouteCoverage = "covered" | "partial" | "not_covered";

export type RouteImpactAnalysis = {
  coverage: RouteCoverage;
  impactedRoutes: ImpactedRoute[];
  uncoveredChanges: UncoveredChange[];
  uncoveredClassifications: string[];
  // The subset of `uncoveredClassifications` that no caller may wave through. Derived here
  // so the gate inverts nothing and cannot fail open by omission.
  blockingClassifications: string[];
  // Routes the reader enumerated but could not resolve a component for. Being absent from
  // `impactedRoutes` says nothing about these; the analysis could not look.
  unresolvedRoutes: UnresolvedRoute[];
  // The dispatch hubs whose edges were not followed, with the measurements that made them hubs.
  // Published so a reader can audit the call rather than take a smaller route set on trust.
  hubModules: HubModule[];
  // Findings excluded from route history, with the reason. Never silently discarded.
  ignoredFindings: IgnoredFinding[];
  changedFiles: string[];
  /**
   * Every addressable route the manifest declares, impacted or not. A consumer matching a URL
   * back to a route needs the whole table: resolving against the impacted subset alone would let
   * a broad pattern such as a catch-all claim a URL that a more specific untouched route owns.
   */
  routePaths: string[];
  routeCount: number;
  scannedFileCount: number;
  weights: ImpactWeights;
  warnings: string[];
};

export type RouteImpactInput = {
  changedFiles: string[];
  manifest: RouteManifest;
  graph: ImportGraph;
  findings?: FindingRouteSignal[];
  weights?: Partial<ImpactWeights>;
  classificationRules?: ChangedFileRule[];
  manifestFiles?: string[];
  maxDepth?: number;
  // When given, only findings recorded against one of these hosts count towards route
  // history. Omitted means no host check, which is only safe when the findings were
  // already scoped to this application.
  allowedFindingHosts?: string[];
  // Thresholds for dispatch-hub detection. Exposed so a repository whose shape defeats the
  // defaults can be tuned without a fork; `minImports: Infinity` turns the rule off entirely.
  hubDetection?: { minImports?: number; minReachRatio?: number };
};

export type AnalyzeSpaOptions = {
  tree: SourceTree;
  changedFiles: string[];
  routesFile?: string;
  aliasesFile?: string;
  roots?: string[];
  findings?: FindingRouteSignal[];
  weights?: Partial<ImpactWeights>;
  classificationRules?: ChangedFileRule[];
  maxDepth?: number;
  allowedFindingHosts?: string[];
  hubDetection?: { minImports?: number; minReachRatio?: number };
};

export function toFindingRouteSignal(finding: Finding): FindingRouteSignal {
  return {
    id: finding.id,
    url: finding.url,
    status: finding.status,
    severity: finding.severity,
    hasReproScript: finding.hasReproScript ?? finding.activeReproScriptArtifactId !== null,
  };
}

export function classifyUncoveredChange(
  file: string,
  tree: Pick<SourceTree, "exists"> | null,
  rules: ChangedFileRule[] = DEFAULT_CHANGED_FILE_RULES
): UncoveredChange {
  for (const rule of rules) {
    if (rule.pattern.test(file)) {
      // `=== true` rather than a falsy check: a rule that omits the verdict blocks.
      return { file, classification: rule.id, reason: rule.reason, blocking: rule.nonBlocking !== true };
    }
  }
  if (tree && !tree.exists(file)) {
    return {
      file,
      classification: "missing-from-checkout",
      reason: "The changed path does not exist in the analyzed checkout (deleted, renamed, or outside it).",
      blocking: true,
    };
  }
  return {
    file,
    classification: "unreachable-source",
    reason: "The file exists but no route component imports it, directly or transitively.",
    blocking: true,
  };
}

export function analyzeRouteImpact(input: RouteImpactInput): RouteImpactAnalysis {
  const {
    manifest,
    graph,
    findings = [],
    classificationRules = DEFAULT_CHANGED_FILE_RULES,
    manifestFiles = [],
    maxDepth = 15,
    allowedFindingHosts,
    hubDetection,
  } = input;
  const weights = { ...DEFAULT_IMPACT_WEIGHTS, ...input.weights };
  const changedFiles = [...new Set(input.changedFiles.map((file) => normalizeRepoPath(file)))]
    .filter((file) => file !== "")
    .sort();
  const warnings = manifest.warnings.map(({ code, detail }) => `${code}: ${detail}`);
  const normalizedManifestFiles = new Set(manifestFiles.map((file) => normalizeRepoPath(file)));

  // Vue Router lets a default child (`path: ''`) resolve to its parent's URL, so the
  // declared records are merged down to one entry per addressable path.
  const routes = mergeRoutesByPath(manifest.routes);
  const componentFiles = new Set<string>();
  for (const route of routes) {
    for (const file of route.componentFiles) {
      componentFiles.add(file);
    }
  }

  // A central store, an icon registry or a route table sits upstream of most of the
  // application, so following its edges transitively reports most of the application as
  // impacted by almost any change. Those edges are cut here, once, for every changed file.
  const hubModules = findHubModules(graph, componentFiles, {
    ...hubDetection,
    maxDepth,
    exclude: normalizedManifestFiles,
  });
  const hubFiles = new Set(hubModules.map(({ file }) => file));
  // Which hubs absorbed each changed file, so a file that reached nothing can say why.
  const hubBarriersByFile = new Map<string, Set<string>>();

  // componentFile -> how each changed file reaches it.
  const reachedComponents = new Map<string, ImpactReason[]>();
  const manifestReasons: ImpactReason[] = [];
  const reachedChangedFiles = new Set<string>();
  for (const changedFile of changedFiles) {
    if (normalizedManifestFiles.has(changedFile)) {
      manifestReasons.push({
        changedFile,
        componentFile: null,
        via: "route-manifest",
        distance: 0,
        chain: [changedFile],
        specifiers: [],
      });
      reachedChangedFiles.add(changedFile);
      continue;
    }
    const chains = findImportChains(graph, changedFile, componentFiles, {
      maxDepth,
      exclude: normalizedManifestFiles,
      barriers: hubFiles,
      onBarrier: (barrier) => {
        const barriers = hubBarriersByFile.get(changedFile) ?? new Set<string>();
        barriers.add(barrier);
        hubBarriersByFile.set(changedFile, barriers);
      },
    });
    for (const chain of chains.values()) {
      const reasons = reachedComponents.get(chain.target) ?? [];
      reasons.push({
        changedFile,
        componentFile: chain.target,
        via: chain.distance === 0 ? "route-component" : "import-chain",
        distance: chain.distance,
        chain: chain.chain,
        specifiers: chain.specifiers,
      });
      reachedComponents.set(chain.target, reasons);
      reachedChangedFiles.add(changedFile);
    }
  }

  const ignoredFindings: IgnoredFinding[] = [];
  const findingHistories = groupFindingsByRoute(routes, findings, allowedFindingHosts, ignoredFindings);
  const impactedRoutes: ImpactedRoute[] = [];
  for (const route of routes) {
    const reasons = [
      ...manifestReasons,
      ...route.componentFiles.flatMap((file) => reachedComponents.get(file) ?? []),
    ].sort(compareReasons);
    if (reasons.length === 0) {
      continue;
    }
    const history = findingHistories.get(route.path) ?? emptyHistory();
    const routeChangedFiles = [...new Set(reasons.map(({ changedFile }) => changedFile))].sort();
    const directness = Math.max(...reasons.map(({ distance }) => 1 / (1 + distance)));
    const weightBreakdown: ImpactWeights = {
      base: weights.base,
      changedFile: round(weights.changedFile * routeChangedFiles.length),
      directness: round(weights.directness * directness),
      priorFinding: round(weights.priorFinding * history.total),
      openFinding: round(weights.openFinding * history.open),
      reproScriptFinding: round(weights.reproScriptFinding * history.withReproScript),
      severity: round((weights.severity * history.severitySum) / 10),
    };
    impactedRoutes.push({
      path: route.path,
      name: route.name,
      isRedirect: route.isRedirect,
      componentFiles: route.componentFiles,
      changedFiles: routeChangedFiles,
      reasons,
      findingHistory: history,
      weight: round(Object.values(weightBreakdown).reduce((total, value) => total + value, 0)),
      weightBreakdown,
      budgetShare: 0,
    });
  }

  const totalWeight = impactedRoutes.reduce((total, route) => total + route.weight, 0);
  for (const route of impactedRoutes) {
    route.budgetShare = totalWeight > 0 ? round(route.weight / totalWeight) : 0;
  }
  impactedRoutes.sort((left, right) => right.weight - left.weight || left.path.localeCompare(right.path));

  const uncoveredChanges = applyHubMediation(
    changedFiles
      .filter((file) => !reachedChangedFiles.has(file))
      .map((file) => classifyUncoveredChange(file, null, classificationRules)),
    hubBarriersByFile
  );
  if (changedFiles.length === 0) {
    warnings.push("No changed files were supplied, so no route impact could be established.");
  }

  return {
    coverage: resolveCoverage(changedFiles.length, reachedChangedFiles.size),
    impactedRoutes,
    uncoveredChanges,
    uncoveredClassifications: [...new Set(uncoveredChanges.map(({ classification }) => classification))].sort(),
    blockingClassifications: blockingClassificationsOf(uncoveredChanges),
    unresolvedRoutes: collectUnresolvedRoutes(routes, manifest.warnings),
    hubModules,
    ignoredFindings,
    changedFiles,
    routePaths: routes.map((route) => route.path).sort(),
    routeCount: routes.length,
    scannedFileCount: graph.files.length,
    weights,
    warnings,
  };
}

export function analyzeSpaRouteImpact(options: AnalyzeSpaOptions): RouteImpactAnalysis {
  const {
    tree,
    changedFiles,
    routesFile = "src/router/routes.ts",
    aliasesFile = "aliases.config.js",
    roots = ["src"],
    findings,
    weights,
    classificationRules,
    maxDepth,
    allowedFindingHosts,
    hubDetection,
  } = options;
  const aliasSource = tree.readFile(aliasesFile);
  const aliases = aliasSource === null ? {} : parseAliasMap(aliasSource);
  const graph = buildImportGraph({ tree, aliases, roots, extraFiles: [routesFile] });
  const { resolve } = createSpecifierResolver(tree, aliases);
  const routesSource = tree.readFile(routesFile);
  const manifest: RouteManifest =
    routesSource === null
      ? {
          routes: [],
          warnings: [
            {
              code: "dynamic-route-source",
              routePath: null,
              detail: `Route file \`${routesFile}\` was not readable.`,
            },
          ],
        }
      : parseRouteManifest(routesSource, {
          resolveSpecifier: (specifier) => resolve(routesFile, specifier),
        });
  const analysis = analyzeRouteImpact({
    changedFiles,
    manifest,
    graph,
    findings,
    weights,
    classificationRules,
    manifestFiles: [routesFile, aliasesFile],
    maxDepth,
    allowedFindingHosts,
    hubDetection,
  });
  // Re-classified now that a checkout is available, which separates "deleted or renamed" from
  // "present but unreachable". A hub verdict is kept when the re-read still finds no route for
  // the file, because the checkout cannot answer what the traversal already declined to.
  const uncoveredChanges = analysis.uncoveredChanges.map((change) => {
    const reclassified = classifyUncoveredChange(change.file, tree, classificationRules);
    return change.classification === HUB_MEDIATED_CLASSIFICATION &&
      reclassified.classification === "unreachable-source"
      ? change
      : reclassified;
  });
  return {
    ...analysis,
    uncoveredChanges,
    uncoveredClassifications: [...new Set(uncoveredChanges.map(({ classification }) => classification))].sort(),
    blockingClassifications: blockingClassificationsOf(uncoveredChanges),
  };
}

function blockingClassificationsOf(changes: UncoveredChange[]): string[] {
  return [...new Set(changes.filter(({ blocking }) => blocking).map(({ classification }) => classification))].sort();
}

/**
 * Relabels "no route imports this" as "a hub absorbed it" for the files where that is what
 * actually happened.
 *
 * Only `unreachable-source` is rewritten. A test file or a README that also happened to touch a
 * hub is still a test file or a README, and stays non-blocking; a path that is not in the
 * checkout at all is better described as missing than as hub-mediated. Both replacement and
 * original block, so this changes what the gate says, never whether it passes.
 */
function applyHubMediation(
  changes: UncoveredChange[],
  hubBarriersByFile: Map<string, Set<string>>
): UncoveredChange[] {
  return changes.map((change) => {
    const barriers = hubBarriersByFile.get(change.file);
    if (change.classification !== "unreachable-source" || !barriers?.size) return change;
    const named = [...barriers].sort();
    const listed = named.slice(0, 3).map((file) => `\`${file}\``).join(", ");
    return {
      file: change.file,
      classification: HUB_MEDIATED_CLASSIFICATION,
      reason:
        `Every route this file reaches runs through ${listed}${named.length > 3 ? ` and ${named.length - 3} more` : ""}, ` +
        "which hand their importers one member of a collection rather than all of it. " +
        "The routes that use this member cannot be identified from imports alone, so no route claim is made for it.",
      blocking: true,
    };
  });
}

export function analyzeCheckoutRouteImpact(
  repoRoot: string,
  options: Omit<AnalyzeSpaOptions, "tree">
): RouteImpactAnalysis {
  return analyzeSpaRouteImpact({ ...options, tree: createFileSystemSourceTree(repoRoot) });
}

function mergeRoutesByPath(routes: RouteRecord[]): RouteRecord[] {
  const merged = new Map<string, RouteRecord>();
  for (const route of routes) {
    const existing = merged.get(route.path);
    if (!existing) {
      merged.set(route.path, { ...route, componentFiles: [...route.componentFiles] });
      continue;
    }
    existing.name = existing.name ?? route.name;
    existing.depth = Math.min(existing.depth, route.depth);
    existing.isRedirect = existing.isRedirect && route.isRedirect;
    existing.components = [...existing.components, ...route.components];
    existing.componentFiles = [...new Set([...existing.componentFiles, ...route.componentFiles])];
    // One declared record failing to resolve taints the merged URL: something rendered
    // there is still invisible to the graph.
    existing.unresolvedComponent = existing.unresolvedComponent || route.unresolvedComponent;
  }
  return [...merged.values()];
}

function collectUnresolvedRoutes(
  routes: RouteRecord[],
  warnings: RouteManifestWarning[]
): UnresolvedRoute[] {
  const detailsByRoute = new Map<string, string[]>();
  for (const { routePath, detail } of warnings) {
    if (routePath === null) {
      continue;
    }
    detailsByRoute.set(routePath, [...(detailsByRoute.get(routePath) ?? []), detail]);
  }
  return routes
    .filter(({ unresolvedComponent }) => unresolvedComponent)
    .map(({ path, name }) => ({
      path,
      name,
      reason:
        detailsByRoute.get(path)?.join(" ") ??
        `Route \`${path}\` inherits a component that did not resolve to a file, so a change to it cannot mark this route impacted.`,
    }))
    .sort((left, right) => left.path.localeCompare(right.path));
}

function groupFindingsByRoute(
  routes: RouteRecord[],
  findings: FindingRouteSignal[],
  allowedFindingHosts: string[] | undefined,
  ignored: IgnoredFinding[]
) {
  const allowed = allowedFindingHosts?.map((host) => host.trim().toLowerCase());
  const histories = new Map<string, RouteFindingHistory>();
  for (const finding of findings) {
    if (!finding.url) {
      ignored.push({ id: finding.id, url: null, host: null, reason: "no-url" });
      continue;
    }
    const { path, host } = parseFindingUrl(finding.url);
    if (path === null) {
      ignored.push({ id: finding.id, url: finding.url, host, reason: "unparsable-url" });
      continue;
    }
    // A pathname alone does not say which deployment a finding came from. When the caller
    // states which hosts are this application, anything else is another product's URL.
    if (allowed && !allowed.includes((host ?? "").toLowerCase())) {
      ignored.push({ id: finding.id, url: finding.url, host, reason: "host" });
      continue;
    }
    const route = matchRouteForUrl(routes, finding.url);
    if (!route) {
      continue;
    }
    const history = histories.get(route.path) ?? emptyHistory();
    history.total += 1;
    if (finding.status === "open" || finding.status === "in_progress" || finding.status === "needs_review") {
      history.open += 1;
    }
    if (finding.hasReproScript) {
      history.withReproScript += 1;
    }
    history.severitySum = round(history.severitySum + (finding.severity ?? 0));
    history.findingIds.push(finding.id);
    history.findingIds.sort();
    histories.set(route.path, history);
  }
  return histories;
}

function emptyHistory(): RouteFindingHistory {
  return { total: 0, open: 0, withReproScript: 0, severitySum: 0, findingIds: [] };
}

function compareReasons(left: ImpactReason, right: ImpactReason) {
  return (
    left.distance - right.distance ||
    left.changedFile.localeCompare(right.changedFile) ||
    (left.componentFile ?? "").localeCompare(right.componentFile ?? "")
  );
}

function resolveCoverage(changedCount: number, reachedCount: number): RouteCoverage {
  if (changedCount === 0 || reachedCount === 0) {
    return "not_covered";
  }
  return reachedCount === changedCount ? "covered" : "partial";
}

function round(value: number) {
  return Math.round(value * 10000) / 10000;
}
