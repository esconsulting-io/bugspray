// The one taxonomy of changed files the pull request gate reasons about.
//
// Two runtimes read it. The route impact analysis, which runs in the disposable container,
// classifies each changed file in a checkout. The gate, which runs in the Worker, decides
// which of those classifications it may report a pass over. Those are two halves of one
// question, and they used to be two hand-maintained lists that disagreed: the analysis called
// `infrastructure` harmless and `assets` blocking, the gate called `assets` harmless and
// `infrastructure` blocking, and `hub-mediated` -- added later -- appeared in neither, so a
// change nobody had looked at was reported green. There is one list now, and the gate derives
// its verdict from it rather than restating it.
//
// This module deliberately imports nothing. The analysis needs a filesystem crawler and the
// Worker must not have one, so the taxonomy has to sit below both of them to be shared by both.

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
    reason:
      "Infrastructure decides what the application runs on and how it is served, so it can change " +
      "behaviour at every route without appearing in the module graph.",
    // Not observable through the route graph is not the same as not observable. An image tag, a
    // proxy rule or a resource limit changes what a user gets from every route, and the walk
    // followed no edge to any of it -- so there is nothing here to report a pass over.
    nonBlocking: false,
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

/**
 * The classification for a changed file whose only path to a route ran through a dispatch hub.
 *
 * It is not the same as `unreachable-source`, and saying so matters: the file is imported, and
 * the analysis declined to follow the edge rather than failing to find one. It blocks, because
 * "we could not attribute this" and "this is safe" are different answers and only one of them
 * is true here.
 */
export const HUB_MEDIATED_CLASSIFICATION = "hub-mediated";

/** A changed path that is not in the analyzed checkout at all. */
export const MISSING_FROM_CHECKOUT_CLASSIFICATION = "missing-from-checkout";

/** A changed file the checkout has, that no route component imports. */
export const UNREACHABLE_SOURCE_CLASSIFICATION = "unreachable-source";

/**
 * Every classification the analysis can put on a changed file.
 *
 * Enumerated so a test can assert the gate's verdict on all of them rather than on the handful
 * somebody remembered. A classification that reaches a reader without appearing here is exactly
 * the gap `hub-mediated` fell through.
 */
export function changedFileClassifications(rules: ChangedFileRule[] = DEFAULT_CHANGED_FILE_RULES): string[] {
  return [
    ...rules.map(({ id }) => id),
    HUB_MEDIATED_CLASSIFICATION,
    MISSING_FROM_CHECKOUT_CLASSIFICATION,
    UNREACHABLE_SOURCE_CLASSIFICATION,
  ];
}

// Classifications a caller may treat as non-blocking. Derived from the rules so the list
// cannot drift from the taxonomy, and deliberately an allowlist: the synthesised
// classifications above are absent, and so is any classification added later.
export const NON_BLOCKING_CLASSIFICATIONS: string[] = DEFAULT_CHANGED_FILE_RULES.filter(
  ({ nonBlocking }) => nonBlocking
).map(({ id }) => id);

/**
 * Whether a classification keeps a run away from success.
 *
 * The single question both runtimes ask, answered one way. It is a denylist by omission on
 * purpose: anything the taxonomy does not explicitly clear blocks, so a classification added
 * later -- by a new rule, or synthesised by the analysis the way `hub-mediated` was -- blocks
 * until somebody states why it cannot change what a user sees.
 */
export function changedFileClassificationBlocks(
  classification: string,
  rules: ChangedFileRule[] = DEFAULT_CHANGED_FILE_RULES
): boolean {
  return !rules.some((rule) => rule.id === classification && rule.nonBlocking === true);
}
