// Static reader for a Vue Router route table declared as `path` + lazy `component`
// pairs. The PR gate needs a reproducible route list, so the table is recovered by
// parsing the source rather than by executing it or asking a model to infer it.

import {
  firstStringWithin,
  maskSource,
  parseArrayLiteral,
  parseImportBindings,
  parseObjectLiteral,
  propertyRange,
  type MaskedSource,
  type ObjectLiteral,
  type SourceRange,
} from "./js-source-scan.js";

export type RouteComponentKind = "lazy-import" | "identifier" | "unresolved";

export type RouteComponent = {
  kind: RouteComponentKind;
  specifier: string | null;
  file: string | null;
  declaredBy: string;
};

export type RouteRecord = {
  path: string;
  name: string | null;
  depth: number;
  isRedirect: boolean;
  ownComponent: RouteComponent | null;
  components: RouteComponent[];
  componentFiles: string[];
  // True when at least one component this route renders -- its own or an inherited
  // ancestor's -- could not be resolved to a file. Such a route can never be marked
  // impacted by a change to that component, so a caller must not read "not impacted"
  // as "not affected".
  unresolvedComponent: boolean;
};

export type RouteManifestWarning = {
  code: "dynamic-route-source" | "missing-route-path" | "unresolved-component";
  detail: string;
  // The route the warning is about, so a caller can join warnings to routes without
  // parsing prose. Null when the warning is not attributable to one route.
  routePath: string | null;
};

export type RouteManifest = {
  routes: RouteRecord[];
  warnings: RouteManifestWarning[];
};

export type ParseRouteManifestOptions = {
  arrayName?: string;
  resolveSpecifier?: (specifier: string) => string | null;
};

export function parseAliasMap(source: string): Record<string, string> {
  const masked = maskSource(source);
  const declaration = masked.masked.match(/\baliases\s*=\s*/);
  if (!declaration || declaration.index === undefined) {
    return {};
  }
  const braceStart = masked.masked.indexOf("{", declaration.index + declaration[0].length);
  const object = braceStart === -1 ? null : parseObjectLiteral(masked, braceStart);
  if (!object) {
    return {};
  }
  const aliases: Record<string, string> = {};
  for (const property of object.properties) {
    const value = firstStringWithin(masked, property);
    if (value !== null) {
      aliases[property.key] = value;
    }
  }
  return aliases;
}

export function parseRouteManifest(
  source: string,
  options: ParseRouteManifestOptions = {}
): RouteManifest {
  const { arrayName = "routes", resolveSpecifier } = options;
  const masked = maskSource(source);
  const bindings = new Map(
    parseImportBindings(masked).map(({ local, specifier }) => [local, specifier])
  );
  const routes: RouteRecord[] = [];
  const warnings: RouteManifestWarning[] = [];
  const arrayStart = findRouteArray(masked, arrayName);
  if (arrayStart === -1) {
    return {
      routes,
      warnings: [
        { code: "dynamic-route-source", routePath: null, detail: `No \`${arrayName}\` array literal found.` },
      ],
    };
  }
  collectRoutes({
    masked,
    bindings,
    elements: parseArrayLiteral(masked, arrayStart) ?? [],
    parentPath: "",
    inherited: [],
    depth: 0,
    resolveSpecifier,
    routes,
    warnings,
  });
  return { routes, warnings };
}

export function joinRoutePath(parentPath: string, childPath: string): string {
  if (childPath.startsWith("/")) {
    return normalizeRoutePath(childPath);
  }
  if (childPath === "") {
    return parentPath === "" ? "/" : parentPath;
  }
  const base = parentPath === "/" ? "" : parentPath.replace(/\/$/, "");
  return normalizeRoutePath(`${base}/${childPath}`);
}

export function normalizeRoutePath(path: string): string {
  const collapsed = path.replace(/\/{2,}/g, "/");
  if (collapsed.length > 1 && collapsed.endsWith("/")) {
    return collapsed.slice(0, -1);
  }
  return collapsed === "" ? "/" : collapsed;
}

type RouteSegment = { text: string; isParameter: boolean; modifier: "" | "?" | "+" | "*" };

// One reader for both the matcher and the score, so a segment can never be counted as one
// shape while being matched as another.
function routeSegments(routePath: string): RouteSegment[] {
  return normalizeRoutePath(routePath)
    .split("/")
    .filter(Boolean)
    .map((text) => {
      const parameter = text.match(/^:([A-Za-z0-9_]+)(?:\(([\s\S]*)\))?([?+*])?$/);
      if (!parameter) {
        return { text, isParameter: false, modifier: "" as const };
      }
      return { text, isParameter: true, modifier: (parameter[3] ?? "") as RouteSegment["modifier"] };
    });
}

export function routePathToRegExp(routePath: string): RegExp {
  let pattern = "";
  for (const { text, isParameter, modifier } of routeSegments(routePath)) {
    if (!isParameter) {
      pattern += `/${escapeRegExp(text)}`;
    } else if (modifier === "*") {
      pattern += "(?:/[^/]+)*";
    } else if (modifier === "+") {
      pattern += "(?:/[^/]+)+";
    } else if (modifier === "?") {
      pattern += "(?:/[^/]+)?";
    } else {
      pattern += "/[^/]+";
    }
  }
  if (pattern === "") {
    return /^\/$/;
  }
  // A pattern built only from optional or zero-or-more segments matches the empty string.
  // The normalized form of that URL is `/`, which is how Vue Router's `/:pathMatch(.*)*`
  // also owns the root path -- without this a finding on `/` belongs to no route at all.
  if (new RegExp(`^${pattern}$`).test("")) {
    return new RegExp(`^(?:${pattern})$|^\\/$`);
  }
  return new RegExp(`^${pattern}$`);
}

// Higher is more specific. A static segment is the strongest evidence that a route owns a
// URL; a required parameter is weaker; an optional parameter is a penalty, because a route
// that had to elide it matched less of the URL than one that did not declare it at all.
// Without that penalty `/reports/:id?` (11) outranked `/reports` (10) for the URL
// `/reports`, so findings on `/reports` were attributed to a route the diff never touched
// and were never replayed.
export function routeSpecificity(routePath: string): number {
  let score = 0;
  for (const { isParameter, modifier } of routeSegments(routePath)) {
    if (!isParameter) {
      score += 10;
    } else if (modifier === "*" || modifier === "+") {
      score -= 100;
    } else if (modifier === "?") {
      score -= 1;
    } else {
      score += 1;
    }
  }
  return score;
}

// Why a finding URL did not yield a clean absolute route location. These are advisory:
// `path` may still be usable alongside a note.
export type FindingUrlNote = "empty" | "unparsable" | "relative" | "missing-scheme" | "hash-route";

export type ParsedFindingUrl = {
  path: string | null;
  // The deployment the finding was recorded against, including a port when one is given.
  // Null for a relative URL. A caller must check this before treating a finding as
  // evidence about this application: another product's deployment has routes too, and
  // `/records` there is not `/records` here.
  host: string | null;
  origin: string | null;
  notes: FindingUrlNote[];
};

// A scheme-less string is only worth recovering when its authority is recognizably a host:
// a dotted name or `localhost`, optionally with a port, ending the authority immediately.
// Without the dot requirement a bare word such as `records` would recover as the host
// `records` with the path `/`, which is a silent mis-resolution rather than a recovery.
const HOST_LIKE = /^(localhost(:\d+)?|[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+(:\d+)?)(\/|$|\?|#)/;

export function parseFindingUrl(url: string): ParsedFindingUrl {
  const raw = url.trim();
  if (raw === "") {
    return { path: null, host: null, origin: null, notes: ["empty"] };
  }
  const notes: FindingUrlNote[] = [];
  let parsed: URL | null = null;
  try {
    // `new URL("localhost:5173/records")` succeeds with protocol `localhost:` and no host,
    // so a parse alone does not mean the scheme was real. Require an authority.
    const candidate = new URL(raw);
    parsed = candidate.host === "" ? null : candidate;
  } catch {
    parsed = null;
  }
  if (parsed === null && !raw.startsWith("/") && HOST_LIKE.test(raw)) {
    // A finding recorded without a scheme used to return null and vanish. Recover it, but
    // say so, because the recovery is a guess about what the reporter meant.
    try {
      parsed = new URL(`https://${raw}`);
      notes.push("missing-scheme");
    } catch {
      parsed = null;
    }
  }
  if (parsed === null) {
    if (!raw.startsWith("/")) {
      return { path: null, host: null, origin: null, notes: ["unparsable"] };
    }
    notes.push("relative");
    const [beforeHash, ...hashParts] = raw.split("#");
    const hash = hashParts.join("#");
    if (hash.startsWith("/")) {
      notes.push("hash-route");
      return { path: normalizeRoutePath(hash.split("?")[0]), host: null, origin: null, notes };
    }
    return { path: normalizeRoutePath(beforeHash.split("?")[0]), host: null, origin: null, notes };
  }
  const host = parsed.host === "" ? null : parsed.host;
  const origin = host === null ? null : `${parsed.protocol}//${parsed.host}`;
  // A hash-router URL puts the route in the fragment. Reading only `pathname` resolved
  // every such finding to `/`, quietly attributing it to the root route.
  if (parsed.hash.startsWith("#/")) {
    notes.push("hash-route");
    return { path: normalizeRoutePath(parsed.hash.slice(1).split("?")[0]), host, origin, notes };
  }
  return { path: normalizeRoutePath(parsed.pathname), host, origin, notes };
}

export function urlToRoutePath(url: string): string | null {
  return parseFindingUrl(url).path;
}

export function matchRouteForUrl(routes: RouteRecord[], url: string): RouteRecord | null {
  const path = urlToRoutePath(url);
  if (path === null) {
    return null;
  }
  const matches = routes.filter((route) => routePathToRegExp(route.path).test(path));
  if (matches.length === 0) {
    return null;
  }
  return [...matches].sort(compareRouteMatches)[0];
}

function compareRouteMatches(left: RouteRecord, right: RouteRecord) {
  const specificity = routeSpecificity(right.path) - routeSpecificity(left.path);
  if (specificity !== 0) {
    return specificity;
  }
  const depth = right.depth - left.depth;
  if (depth !== 0) {
    return depth;
  }
  return left.path.localeCompare(right.path);
}

type CollectRoutesInput = {
  masked: MaskedSource;
  bindings: Map<string, string>;
  elements: SourceRange[];
  parentPath: string;
  inherited: RouteComponent[];
  depth: number;
  resolveSpecifier?: (specifier: string) => string | null;
  routes: RouteRecord[];
  warnings: RouteManifestWarning[];
};

function collectRoutes(input: CollectRoutesInput) {
  const { masked, bindings, elements, parentPath, inherited, depth, resolveSpecifier, routes, warnings } = input;
  for (const element of elements) {
    const braceOffset = masked.masked.indexOf("{", element.start);
    const isObject = braceOffset !== -1 && braceOffset < element.end
      && masked.masked.slice(element.start, braceOffset).trim() === "";
    if (!isObject) {
      warnings.push({
        code: "dynamic-route-source",
        routePath: parentPath === "" ? null : parentPath,
        detail: `Route entry \`${masked.masked.slice(element.start, element.end).trim().slice(0, 80)}\` is not a static object literal and cannot be enumerated.`,
      });
      continue;
    }
    const object = parseObjectLiteral(masked, braceOffset);
    if (!object) {
      continue;
    }
    const pathRange = propertyRange(object, "path");
    const rawPath = pathRange ? firstStringWithin(masked, pathRange) : null;
    if (rawPath === null) {
      warnings.push({
        code: "missing-route-path",
        routePath: parentPath === "" ? null : parentPath,
        detail: "Route object without a static `path` string was skipped.",
      });
      continue;
    }
    const path = joinRoutePath(parentPath, rawPath);
    const nameRange = propertyRange(object, "name");
    const name = nameRange ? firstStringWithin(masked, nameRange) : null;
    const isRedirect = propertyRange(object, "redirect") !== null;
    const componentRange = propertyRange(object, "component");
    const ownComponent = componentRange
      ? readComponent({ masked, bindings, range: componentRange, resolveSpecifier, path, warnings })
      : undeclaredComponent({ object, path, isRedirect, inherited, warnings });
    const components = ownComponent ? [...inherited, ownComponent] : [...inherited];
    routes.push({
      path,
      name,
      depth,
      isRedirect,
      ownComponent,
      components,
      componentFiles: [...new Set(components.map(({ file }) => file).filter((file): file is string => file !== null))],
      unresolvedComponent: components.some(({ file }) => file === null),
    });
    const childrenRange = propertyRange(object, "children");
    if (!childrenRange) {
      continue;
    }
    const childArrayStart = masked.masked.indexOf("[", childrenRange.start);
    const childElements = childArrayStart === -1 || childArrayStart >= childrenRange.end
      ? null
      : parseArrayLiteral(masked, childArrayStart);
    if (!childElements) {
      continue;
    }
    collectRoutes({ ...input, elements: childElements, parentPath: path, inherited: components, depth: depth + 1 });
  }
}

type ReadComponentInput = {
  masked: MaskedSource;
  bindings: Map<string, string>;
  range: SourceRange;
  resolveSpecifier?: (specifier: string) => string | null;
  path: string;
  warnings: RouteManifestWarning[];
};

function readComponent({ masked, bindings, range, resolveSpecifier, path, warnings }: ReadComponentInput): RouteComponent {
  const text = masked.masked.slice(range.start, range.end);
  const resolve = (specifier: string | null) =>
    specifier === null ? null : resolveSpecifier?.(specifier) ?? null;
  if (/\bimport\s*\(/.test(text)) {
    const specifier = firstStringWithin(masked, range);
    const file = resolve(specifier);
    if (specifier === null || file === null) {
      warnings.push({
        code: "unresolved-component",
        routePath: path,
        detail: `Route \`${path}\` imports \`${specifier ?? "<unknown>"}\`, which did not resolve to a file.`,
      });
    }
    return { kind: "lazy-import", specifier, file, declaredBy: path };
  }
  const identifier = text.trim();
  if (/^[A-Za-z_$][\w$]*$/.test(identifier)) {
    const specifier = bindings.get(identifier) ?? null;
    const file = resolve(specifier);
    if (file === null) {
      warnings.push({
        code: "unresolved-component",
        routePath: path,
        detail: `Route \`${path}\` uses component reference \`${identifier}\`, which did not resolve to a file.`,
      });
    }
    return { kind: "identifier", specifier, file, declaredBy: path };
  }
  warnings.push({
    code: "unresolved-component",
    routePath: path,
    detail: `Route \`${path}\` declares a component expression that is not statically resolvable.`,
  });
  return { kind: "unresolved", specifier: null, file: null, declaredBy: path };
}

type UndeclaredComponentInput = {
  object: ObjectLiteral;
  path: string;
  isRedirect: boolean;
  inherited: RouteComponent[];
  warnings: RouteManifestWarning[];
};

// A route with no literal `component` key is not automatically fine. It may be getting one
// from a spread, from named views, or from nowhere at all -- and a route whose component is
// unknown can never be marked impacted by a change to that component. Three shapes are
// legitimately componentless: a redirect, which renders nothing; a bare grouping parent,
// whose children carry the components; and a default child, which renders an ancestor's
// component. Everything else is reported rather than passed off as understood.
function undeclaredComponent({
  object,
  path,
  isRedirect,
  inherited,
  warnings,
}: UndeclaredComponentInput): RouteComponent | null {
  const unresolved = (detail: string): RouteComponent => {
    warnings.push({ code: "unresolved-component", routePath: path, detail });
    return { kind: "unresolved", specifier: null, file: null, declaredBy: path };
  };
  if (isRedirect) {
    return null;
  }
  // A spread or a named-view block may carry a component of this route's own, which stays
  // invisible even when an ancestor's component is known.
  if (propertyRange(object, "components") !== null) {
    return unresolved(`Route \`${path}\` declares named views via \`components\`, which are not read statically.`);
  }
  if (object.spreadCount > 0) {
    return unresolved(
      `Route \`${path}\` builds its entry from a spread, so any component it supplies cannot be read statically.`
    );
  }
  if (propertyRange(object, "children") !== null || inherited.some(({ file }) => file !== null)) {
    return null;
  }
  return unresolved(`Route \`${path}\` declares no component, no children and no redirect.`);
}

function findRouteArray(masked: MaskedSource, arrayName: string): number {
  const declaration = masked.masked.match(
    new RegExp(`\\b(?:const|let|var)\\s+${escapeRegExp(arrayName)}\\b[^=]*=\\s*`)
  );
  if (declaration && declaration.index !== undefined) {
    const bracket = masked.masked.indexOf("[", declaration.index + declaration[0].length);
    if (bracket !== -1) {
      return bracket;
    }
  }
  const fallback = masked.masked.match(/\bexport\s+default\s*/);
  if (fallback && fallback.index !== undefined) {
    const bracket = masked.masked.indexOf("[", fallback.index + fallback[0].length);
    if (bracket !== -1) {
      return bracket;
    }
  }
  return -1;
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
