import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { createSpecifierResolver, findImportChains, buildImportGraph, type SourceTree } from "./import-graph.js";
import {
  matchRouteForUrl,
  parseAliasMap,
  parseFindingUrl,
  parseRouteManifest,
  routePathToRegExp,
  routeSpecificity,
} from "./route-manifest.js";
import {
  analyzeSpaRouteImpact,
  classifyUncoveredChange,
  DEFAULT_CHANGED_FILE_RULES,
  NON_BLOCKING_CLASSIFICATIONS,
  type ChangedFileRule,
  type FindingRouteSignal,
} from "./route-impact.js";

// --- these modules stay reviewable text, never binary --------------------------------
// A raw control character makes Git classify the file as binary: `git diff` reports
// "Binary files differ", `--numstat` reports `- -`, and every line of the module becomes
// invisible in code review. Separators belong in source as escape sequences.
for (const module of ["import-graph.ts", "js-source-scan.ts", "route-manifest.ts", "route-impact.ts"]) {
  const source = readFileSync(new URL(module, import.meta.url), "utf8");
  const control = source.match(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/);
  assert.equal(
    control,
    null,
    `${module} contains raw control character U+${(control?.[0].codePointAt(0) ?? 0)
      .toString(16)
      .padStart(4, "0")
      .toUpperCase()} at offset ${control?.index}, which makes Git treat the file as binary`
  );
}

const aliasesSource = `const path = require('path');
/** Restart your development server after making changes to this file. */
const aliases = {
  '@': '.',
  '@components': 'src/components',
  '@features': 'src/features',
  '@views': 'src/router/views',
  '@/types': 'src/types',
};
module.exports = { webpack: {} };
`;

const routesSource = `import store from '@state/store';
import { getAgentChatLayoutComponent } from '@features/agent/preload';
import { createExampleRoutes } from '@features/dev/examples';
import { billingRouteDefaults } from '@features/billing/routeDefaults';
import type { RouteRecordRaw } from 'vue-router';

// A comment mentioning component: () => import('@views/decoy/Decoy.vue') must be ignored.
const routes: ReadonlyArray<RouteRecordRaw> = [
  ...createExampleRoutes(),
  {
    path: '/records',
    name: 'records',
    component: () => import('@views/records/RecordsView.vue'),
    meta: { title: 'Records | Syncly', authRequired: true },
  },
  {
    path: '/revenue',
    name: 'revenue',
    component: () => import('@views/revenue/revenue-layout.vue'),
    beforeEnter: async (to: any) => {
      if (!store.getters['auth/token']) {
        return { name: 'login', query: { redirectTo: '/revenue' } };
      }
      return true;
    },
    children: [
      // A default child names the parent's layout view. It renders an ancestor component,
      // so it is legitimately componentless and must not be reported as unresolved.
      {
        path: '',
        name: 'revenue home',
      },
      {
        path: 'forecast',
        name: 'revenue forecast',
        component: () => import('@views/revenue/forecast.vue'),
      },
      {
        path: 'risk',
        component: () =>
          import(
            '@features/revenue-risk/RiskView.vue'
          ),
        children: [
          { path: '', redirect: { name: 'revenue risk overview' } },
          {
            path: 'overview',
            name: 'revenue risk overview',
            component: () => import('@features/revenue-risk/RiskOverview.vue'),
          },
        ],
      },
    ],
  },
  {
    path: '/accounts/:uuid',
    name: 'account',
    component: () => import('@views/accounts/AccountView.vue'),
  },
  {
    path: '/agent',
    component: getAgentChatLayoutComponent,
  },
  {
    // A spread supplies this route's component, so it cannot be read statically.
    path: '/billing',
    name: 'billing',
    ...billingRouteDefaults,
  },
  {
    // A template-literal specifier cannot be resolved to one file.
    path: '/insights/:section',
    name: 'insights',
    component: () => import(\`@views/insights/\${section}.vue\`),
  },
  {
    // Named views declare \`components\`, plural, which this reader does not parse.
    path: '/inbox',
    name: 'inbox',
    components: {
      default: () => import('@views/inbox/InboxView.vue'),
      sidebar: () => import('@views/inbox/InboxSidebar.vue'),
    },
  },
  {
    path: '/:pathMatch(.*)*',
    name: 'not found',
    component: () => import('@views/NotFound.vue'),
  },
];

export default routes;
`;

const files: Record<string, string> = {
  "aliases.config.js": aliasesSource,
  "src/router/routes.ts": routesSource,
  "src/router/views/records/RecordsView.vue": `<template><div /></template>
<script setup lang="ts">
import SDataTable from '@components/SDataTable.vue';
import RecordsFilter from './RecordsFilter.vue';
</script>`,
  "src/router/views/records/RecordsFilter.vue": `<script setup>
import SDataTable from '@components/SDataTable.vue';
</script>`,
  "src/router/views/records/__tests__/RecordsView.spec.ts": `import RecordsView from '../RecordsView.vue';\n`,
  "src/router/views/revenue/revenue-layout.vue": `<script setup>
import SDataTable from '@components/SDataTable.vue';
</script>`,
  "src/router/views/revenue/forecast.vue": `<script setup>
import { forecastTotals } from '@features/revenue/forecastUtils';
</script>`,
  "src/router/views/accounts/AccountView.vue": `<script setup>
import SDataTable from '@components/SDataTable.vue';
import apolloClient from '@/src/apollo/client';
</script>`,
  // The router and the Apollo client form the hub that makes every view a transitive
  // importer of every other view; the analysis must not treat that as route impact.
  "src/router/index.ts": `import routes from './routes';\nexport default routes;\n`,
  "src/apollo/client.js": `import router from '@/src/router';\nexport default router;\n`,
  "src/router/views/NotFound.vue": `<template><p>Not found</p></template>`,
  "src/features/revenue/forecastUtils.ts": `export const forecastTotals = () => [];\n`,
  "src/features/revenue-risk/RiskView.vue": `<script setup>
import SDataTable from '@components/SDataTable.vue';
</script>`,
  "src/features/revenue-risk/RiskOverview.vue": `<script setup>
import RiskChart from '../charts/RiskChart.vue';
</script>`,
  "src/features/charts/RiskChart.vue": `<template><svg /></template>`,
  "src/features/agent/preload.ts": `const loadAgentChat = () => import('@features/agent/AgentChat.vue');
export function getAgentChatLayoutComponent() {
  return loadAgentChat();
}
`,
  "src/features/agent/AgentChat.vue": `<template><main /></template>`,
  // `/billing` gets its component from this spread. The component demonstrably exists and
  // demonstrably renders SDataTable, so a change to SCell.vue really does reach the billing
  // screen -- the route reader just cannot see it, and must say so.
  "src/features/billing/routeDefaults.ts": `export const billingRouteDefaults = {
  component: () => import('@features/billing/Billing.vue'),
  meta: { authRequired: true },
};
`,
  "src/features/billing/Billing.vue": `<script setup>
import SDataTable from '@components/SDataTable.vue';
</script>`,
  "src/router/views/inbox/InboxView.vue": `<template><main /></template>`,
  "src/router/views/inbox/InboxSidebar.vue": `<template><aside /></template>`,
  "src/components/SDataTable.vue": `<script setup>
import SCell from './SCell.vue';
</script>`,
  "src/components/SCell.vue": `<template><td /></template>`,
  "src/components/index.js": `export { default as SCell } from './SCell.vue';\n`,
  "src/utils/orphan.ts": `export const orphan = true;\n`,
  "src/views/decoy/Decoy.vue": `<template><i /></template>`,
  "api/handlers/records.ts": `export const handler = async () => ({ statusCode: 200 });\n`,
  "api/package.json": `{ "name": "api" }`,
  ".github/workflows/pr-build-main.yml": `name: pr-build\n`,
};

const tree: SourceTree = {
  exists: (path) => Object.hasOwn(files, path),
  readFile: (path) => files[path] ?? null,
  listFiles: (root) =>
    Object.keys(files)
      .filter((file) => file === root || file.startsWith(`${root}/`))
      .sort(),
};

const analyze = (changedFiles: string[], findings: FindingRouteSignal[] = []) =>
  analyzeSpaRouteImpact({ tree, changedFiles, findings });

// --- alias config and route table parse deterministically from source ------------------
const aliases = parseAliasMap(aliasesSource);
assert.deepEqual(aliases, {
  "@": ".",
  "@components": "src/components",
  "@features": "src/features",
  "@views": "src/router/views",
  "@/types": "src/types",
});

const { resolve } = createSpecifierResolver(tree, aliases);
const manifest = parseRouteManifest(routesSource, {
  resolveSpecifier: (specifier) => resolve("src/router/routes.ts", specifier),
});
assert.deepEqual(
  manifest.routes.map(({ path }) => path),
  [
    "/records",
    "/revenue",
    "/revenue",
    "/revenue/forecast",
    "/revenue/risk",
    "/revenue/risk",
    "/revenue/risk/overview",
    "/accounts/:uuid",
    "/agent",
    "/billing",
    "/insights/:section",
    "/inbox",
    "/:pathMatch(.*)*",
  ]
);
// A nested route renders its ancestors too, so it inherits their component files.
assert.deepEqual(manifest.routes.find(({ path }) => path === "/revenue/risk/overview")?.componentFiles, [
  "src/router/views/revenue/revenue-layout.vue",
  "src/features/revenue-risk/RiskView.vue",
  "src/features/revenue-risk/RiskOverview.vue",
]);
// A component referenced by identifier resolves through its import binding.
assert.equal(
  manifest.routes.find(({ path }) => path === "/agent")?.ownComponent?.file,
  "src/features/agent/preload.ts"
);
// A route array entry that is not a static object literal is reported, never silently dropped.
assert.deepEqual(manifest.warnings, [
  {
    code: "dynamic-route-source",
    routePath: null,
    detail: "Route entry `...createExampleRoutes()` is not a static object literal and cannot be enumerated.",
  },
  {
    code: "unresolved-component",
    routePath: "/billing",
    detail:
      "Route `/billing` builds its entry from a spread, so any component it supplies cannot be read statically.",
  },
  {
    code: "unresolved-component",
    routePath: "/insights/:section",
    detail: "Route `/insights/:section` imports `<unknown>`, which did not resolve to a file.",
  },
  {
    code: "unresolved-component",
    routePath: "/inbox",
    detail: "Route `/inbox` declares named views via `components`, which are not read statically.",
  },
]);
// The decoy import inside a comment must not become a route.
assert.equal(manifest.routes.some((route) => route.componentFiles.includes("src/views/decoy/Decoy.vue")), false);

// --- no route may claim to be understood when its component was never resolved ---------
// Every route that ends up with no component file must be accounted for: either it is a
// redirect or a bare grouping parent (legitimately componentless), or it must be flagged.
// A route that is neither is a route the analysis would report as "seen and unimpacted"
// while being unable to see it at all.
for (const route of manifest.routes) {
  if (route.componentFiles.length > 0 || route.isRedirect) {
    continue;
  }
  assert.equal(
    route.unresolvedComponent,
    true,
    `route ${route.path} has no component file and is not flagged as unresolved`
  );
}
assert.deepEqual(
  manifest.routes.filter(({ unresolvedComponent }) => unresolvedComponent).map(({ path }) => path),
  ["/billing", "/insights/:section", "/inbox"]
);
// Every flagged route is traceable to a warning that names it.
for (const route of manifest.routes.filter(({ unresolvedComponent }) => unresolvedComponent)) {
  assert.ok(
    manifest.warnings.some((warning) => warning.routePath === route.path),
    `route ${route.path} is unresolved but no warning names it`
  );
}

// --- URL to route matching, which is how finding history is attributed -----------------
assert.equal(matchRouteForUrl(manifest.routes, "https://tenant.next.syncly-dev.net/records?tab=all")?.path, "/records");
assert.equal(matchRouteForUrl(manifest.routes, "https://tenant.next.syncly-dev.net/accounts/abc-123")?.path, "/accounts/:uuid");
assert.equal(matchRouteForUrl(manifest.routes, "/revenue/risk/overview#top")?.path, "/revenue/risk/overview");
assert.equal(matchRouteForUrl(manifest.routes, "/nothing/here")?.path, "/:pathMatch(.*)*");
assert.equal(matchRouteForUrl(manifest.routes, "not a url"), null);
assert.equal(matchRouteForUrl(manifest.routes, "https://tenant.next.syncly-dev.net/")?.path, "/:pathMatch(.*)*");

// --- a route that had to elide an optional segment is never the more specific match ------
// `/reports` and `/reports/:id?` both match the URL `/reports`. Resolving that URL to
// `/reports/:id?` sends a finding to a route the diff did not touch, and the finding is
// then never replayed against `/reports`, which it actually belongs to.
const reportRoutes = parseRouteManifest(
  `const routes = [
  { path: '/reports', name: 'reports', component: () => import('@views/records/RecordsView.vue') },
  { path: '/reports/:id?', name: 'report detail', component: () => import('@views/accounts/AccountView.vue') },
  { path: '/reports/:id/audit', name: 'report audit', component: () => import('@views/NotFound.vue') },
  { path: '/', name: 'home', component: () => import('@views/records/RecordsView.vue') },
  { path: '/:pathMatch(.*)*', name: 'catch all', component: () => import('@views/NotFound.vue') },
];`,
  { resolveSpecifier: (specifier) => resolve("src/router/routes.ts", specifier) }
).routes;
assert.equal(matchRouteForUrl(reportRoutes, "/reports")?.path, "/reports");
assert.equal(matchRouteForUrl(reportRoutes, "/reports/42")?.path, "/reports/:id?");
assert.equal(matchRouteForUrl(reportRoutes, "/reports/42/audit")?.path, "/reports/:id/audit");
// Vue Router's catch-all owns the root path, so a finding on `/` is never orphaned when
// only the catch-all is impacted. A real `/` route still outranks it.
assert.equal(routePathToRegExp("/:pathMatch(.*)*").test("/"), true);
assert.equal(matchRouteForUrl(reportRoutes, "/")?.path, "/");
assert.equal(
  matchRouteForUrl(
    reportRoutes.filter(({ path }) => path !== "/"),
    "https://tenant.next.syncly-dev.net/"
  )?.path,
  "/:pathMatch(.*)*"
);
// A static segment always beats a parameter, and a catch-all always loses to both.
assert.ok(routeSpecificity("/reports") > routeSpecificity("/reports/:id?"));
assert.ok(routeSpecificity("/reports/:id") > routeSpecificity("/reports/:id?"));
assert.ok(routeSpecificity("/reports/summary") > routeSpecificity("/reports/:id"));
assert.ok(routeSpecificity("/reports") > routeSpecificity("/:pathMatch(.*)*"));

// --- a finding URL carries its host, so a caller can tell whose deployment it came from --
// Keeping only the pathname made a finding from an entirely different product resolve to a
// local route and queue as a blocking replay.
assert.deepEqual(parseFindingUrl("https://tenant.next.syncly-dev.net/records?tab=all"), {
  path: "/records",
  host: "tenant.next.syncly-dev.net",
  origin: "https://tenant.next.syncly-dev.net",
  notes: [],
});
assert.deepEqual(parseFindingUrl("https://staging.some-other-product.example/records"), {
  path: "/records",
  host: "staging.some-other-product.example",
  origin: "https://staging.some-other-product.example",
  notes: [],
});
// A relative URL has no host to check, which is itself information the caller needs.
assert.deepEqual(parseFindingUrl("/revenue/risk/overview#top"), {
  path: "/revenue/risk/overview",
  host: null,
  origin: null,
  notes: ["relative"],
});
// A hash-router URL used to collapse to `/`, silently attributing every such finding to the
// root route instead of the view the reporter was actually looking at.
assert.deepEqual(parseFindingUrl("https://app.example/#/revenue/forecast"), {
  path: "/revenue/forecast",
  host: "app.example",
  origin: "https://app.example",
  notes: ["hash-route"],
});
assert.equal(parseFindingUrl("https://app.example/#/revenue/forecast?range=90d").path, "/revenue/forecast");
// A scheme-less URL used to return null and vanish. It is recovered and reported.
assert.deepEqual(parseFindingUrl("tenant.next.syncly-dev.net/records"), {
  path: "/records",
  host: "tenant.next.syncly-dev.net",
  origin: "https://tenant.next.syncly-dev.net",
  notes: ["missing-scheme"],
});
assert.deepEqual(parseFindingUrl("localhost:5173/records").host, "localhost:5173");
assert.deepEqual(parseFindingUrl("127.0.0.1:8080/revenue").host, "127.0.0.1:8080");
// Text that is not a URL at all is still reported rather than mistaken for a route.
assert.deepEqual(parseFindingUrl("not a url"), { path: null, host: null, origin: null, notes: ["unparsable"] });
// A bare word is not a host. Recovering it would silently resolve the finding to `/`.
for (const notAUrl of ["records", "TODO", "see the records screen"]) {
  assert.deepEqual(
    parseFindingUrl(notAUrl),
    { path: null, host: null, origin: null, notes: ["unparsable"] },
    `${notAUrl} must not be recovered as a host`
  );
}
assert.deepEqual(parseFindingUrl("   "), { path: null, host: null, origin: null, notes: ["empty"] });
assert.equal(matchRouteForUrl(manifest.routes, "https://app.example/#/revenue/forecast")?.path, "/revenue/forecast");
assert.equal(matchRouteForUrl(manifest.routes, "tenant.next.syncly-dev.net/records")?.path, "/records");

// The caller can filter by host, and a filtered finding is reported, not dropped in silence.
const foreign: FindingRouteSignal[] = [
  { id: "f-local", url: "https://tenant.next.syncly-dev.net/records", status: "open", severity: 5 },
  { id: "f-foreign", url: "https://staging.some-other-product.example/records", status: "open", severity: 9 },
];
const unfiltered = analyzeSpaRouteImpact({ tree, changedFiles: ["src/components/SCell.vue"], findings: foreign });
assert.deepEqual(
  unfiltered.impactedRoutes.find(({ path }) => path === "/records")?.findingHistory.findingIds,
  ["f-foreign", "f-local"]
);
const filtered = analyzeSpaRouteImpact({
  tree,
  changedFiles: ["src/components/SCell.vue"],
  findings: foreign,
  allowedFindingHosts: ["tenant.next.syncly-dev.net"],
});
assert.deepEqual(
  filtered.impactedRoutes.find(({ path }) => path === "/records")?.findingHistory.findingIds,
  ["f-local"]
);
assert.deepEqual(filtered.ignoredFindings, [
  { id: "f-foreign", url: "https://staging.some-other-product.example/records", host: "staging.some-other-product.example", reason: "host" },
]);

// --- a changed leaf view impacts exactly its own route ---------------------------------
const leaf = analyze(["src/router/views/revenue/forecast.vue"]);
assert.equal(leaf.coverage, "covered");
assert.deepEqual(leaf.impactedRoutes.map(({ path }) => path), ["/revenue/forecast"]);
assert.deepEqual(leaf.uncoveredChanges, []);
assert.deepEqual(leaf.impactedRoutes[0].reasons, [
  {
    changedFile: "src/router/views/revenue/forecast.vue",
    componentFile: "src/router/views/revenue/forecast.vue",
    via: "route-component",
    distance: 0,
    chain: ["src/router/views/revenue/forecast.vue"],
    specifiers: [],
  },
]);

// A leaf helper reaches the same single route, and carries the import path that proves it.
const leafHelper = analyze(["src/features/revenue/forecastUtils.ts"]);
assert.deepEqual(leafHelper.impactedRoutes.map(({ path }) => path), ["/revenue/forecast"]);
assert.deepEqual(leafHelper.impactedRoutes[0].reasons[0].chain, [
  "src/features/revenue/forecastUtils.ts",
  "src/router/views/revenue/forecast.vue",
]);
assert.deepEqual(leafHelper.impactedRoutes[0].reasons[0].specifiers, ["@features/revenue/forecastUtils"]);

// --- a changed shared component fans out to every route that renders it ----------------
const shared = analyze(["src/components/SCell.vue"]);
assert.equal(shared.coverage, "covered");
assert.deepEqual(shared.impactedRoutes.map(({ path }) => path).sort(), [
  "/accounts/:uuid",
  "/records",
  "/revenue",
  "/revenue/forecast",
  "/revenue/risk",
  "/revenue/risk/overview",
]);
const sharedRecords = shared.impactedRoutes.find(({ path }) => path === "/records");
assert.deepEqual(sharedRecords?.reasons[0].chain, [
  "src/components/SCell.vue",
  "src/components/SDataTable.vue",
  "src/router/views/records/RecordsView.vue",
]);
assert.deepEqual(sharedRecords?.reasons[0].specifiers, ["./SCell.vue", "@components/SDataTable.vue"]);
assert.equal(sharedRecords?.reasons[0].distance, 2);
// A dynamic import inside a route entry module still reaches that route.
assert.equal(
  analyze(["src/features/agent/AgentChat.vue"]).impactedRoutes.map(({ path }) => path).join(),
  "/agent"
);

// --- a route the reader could not resolve is never passed off as covered silence --------
// SCell.vue demonstrably reaches Billing.vue, which is what `/billing` renders, but the
// spread hides that. The analysis is allowed to miss the route; it is not allowed to be
// quiet about missing it.
assert.equal(shared.impactedRoutes.some(({ path }) => path === "/billing"), false);
assert.deepEqual(
  shared.unresolvedRoutes.map(({ path }) => path),
  ["/billing", "/inbox", "/insights/:section"]
);
assert.equal(
  shared.unresolvedRoutes.find(({ path }) => path === "/billing")?.reason,
  "Route `/billing` builds its entry from a spread, so any component it supplies cannot be read statically."
);
assert.ok(
  shared.warnings.some((warning) => warning.includes("/billing")),
  "a route whose component cannot be determined must reach the caller as a warning"
);
// The graph proves the miss is real, not a fixture artifact: SCell really does reach Billing.
assert.deepEqual(
  findImportChains(
    buildImportGraph({ tree, aliases, roots: ["src"] }),
    "src/components/SCell.vue",
    new Set(["src/features/billing/Billing.vue"]),
    { exclude: new Set(["src/router/routes.ts"]) }
  ).get("src/features/billing/Billing.vue")?.chain,
  ["src/components/SCell.vue", "src/components/SDataTable.vue", "src/features/billing/Billing.vue"]
);

// --- a backend-only diff is never a pass ------------------------------------------------
const backend = analyze(["api/handlers/records.ts", "api/package.json"]);
assert.equal(backend.coverage, "not_covered");
assert.deepEqual(backend.impactedRoutes, []);
assert.deepEqual(backend.uncoveredChanges, [
  {
    file: "api/handlers/records.ts",
    classification: "backend",
    reason: "Backend code is outside the frontend route graph; a frontend sweep cannot exercise it.",
    blocking: true,
  },
  {
    file: "api/package.json",
    classification: "backend",
    reason: "Backend code is outside the frontend route graph; a frontend sweep cannot exercise it.",
    blocking: true,
  },
]);
assert.deepEqual(backend.uncoveredClassifications, ["backend"]);

const ci = analyze([".github/workflows/pr-build-main.yml"]);
assert.equal(ci.coverage, "not_covered");
assert.deepEqual(ci.uncoveredClassifications, ["ci"]);

// A frontend change shipped with a backend change degrades to partial, not to a pass.
const mixed = analyze(["src/components/SCell.vue", "api/handlers/records.ts"]);
assert.equal(mixed.coverage, "partial");
assert.deepEqual(mixed.uncoveredChanges.map(({ file }) => file), ["api/handlers/records.ts"]);
assert.equal(mixed.impactedRoutes.length, 6);

// --- files that match nothing are classified, not dropped -------------------------------
const unmatched = analyze([
  "src/utils/orphan.ts",
  "src/router/views/records/__tests__/RecordsView.spec.ts",
  "docs/architecture.md",
  "deleted/gone.vue",
]);
assert.equal(unmatched.coverage, "not_covered");
assert.deepEqual(unmatched.uncoveredChanges, [
  {
    file: "deleted/gone.vue",
    classification: "missing-from-checkout",
    reason: "The changed path does not exist in the analyzed checkout (deleted, renamed, or outside it).",
    blocking: true,
  },
  {
    file: "docs/architecture.md",
    classification: "docs",
    reason: "Documentation does not ship to a route.",
    blocking: false,
  },
  {
    file: "src/router/views/records/__tests__/RecordsView.spec.ts",
    classification: "test",
    reason: "Test code is not shipped to a route.",
    blocking: false,
  },
  {
    file: "src/utils/orphan.ts",
    classification: "unreachable-source",
    reason: "The file exists but no route component imports it, directly or transitively.",
    blocking: true,
  },
]);
assert.equal(classifyUncoveredChange("src/utils/orphan.ts", null).classification, "unreachable-source");

// --- classification never swallows shipped code -----------------------------------------
// `.mdx` compiles into a real page, and a product feature directory may legitimately be
// called `tests`. Classifying either as non-shipping code hid a real change from the gate.
assert.equal(classifyUncoveredChange("src/pages/changelog.mdx", null).classification, "unreachable-source");
assert.equal(classifyUncoveredChange("docs/architecture.mdx", null).classification, "docs");
assert.equal(classifyUncoveredChange("README.md", null).classification, "docs");
assert.equal(classifyUncoveredChange("src/features/tests/TestRunner.vue", null).classification, "unreachable-source");
assert.equal(classifyUncoveredChange("src/features/test/index.ts", null).classification, "unreachable-source");
// Real test locations still classify as tests.
for (const file of [
  "tests/e2e/login.ts",
  "test/setup.ts",
  "src/features/records/__tests__/RecordsView.spec.ts",
  "src/features/records/__mocks__/api.ts",
  "cypress/support/commands.js",
  "src/features/records/RecordsView.test.ts",
]) {
  assert.equal(classifyUncoveredChange(file, null).classification, "test", `${file} should classify as test`);
}

// --- an unclassified change is blocking, so a new rule cannot fail open -------------------
// Only a change that provably cannot alter shipped behavior may be non-blocking. Anything
// unrecognized, and any classification a future rule introduces without saying otherwise,
// has to block.
// Test code, CI configuration and documentation, and nothing else. Assets ship to the client;
// infrastructure decides what the application runs on. The route walk reached neither, so
// neither can be reported as verified.
assert.deepEqual(
  DEFAULT_CHANGED_FILE_RULES.filter(({ nonBlocking }) => nonBlocking).map(({ id }) => id).sort(),
  ["ci", "docs", "test"]
);
for (const rule of DEFAULT_CHANGED_FILE_RULES) {
  assert.equal(typeof rule.nonBlocking, "boolean", `rule ${rule.id} must state whether it blocks`);
}
assert.equal(classifyUncoveredChange("src/utils/orphan.ts", null).blocking, true);
assert.equal(classifyUncoveredChange("deleted/gone.vue", null).blocking, true);
assert.equal(classifyUncoveredChange("api/handlers/records.ts", null).blocking, true);
assert.equal(classifyUncoveredChange("public/logo.svg", null).blocking, true);
assert.equal(classifyUncoveredChange("vite.config.ts", null).blocking, true);
assert.equal(classifyUncoveredChange("docs/architecture.md", null).blocking, false);
// Infrastructure changes what the application runs on and how it is served. No import edge
// reaches it, which is the reason it blocks rather than a reason to wave it through.
assert.equal(classifyUncoveredChange("infra/terraform/main.tf", null).classification, "infrastructure");
assert.equal(classifyUncoveredChange("infra/terraform/main.tf", null).blocking, true);
assert.equal(classifyUncoveredChange("Dockerfile", null).blocking, true);
assert.equal(classifyUncoveredChange("k8s/deployment.yaml", null).blocking, true);
assert.equal(classifyUncoveredChange("src/assets/hero.png", null).blocking, true);
// A rule added without an explicit verdict blocks rather than passing silently.
assert.equal(
  classifyUncoveredChange("weird/thing.xyz", null, [
    ...DEFAULT_CHANGED_FILE_RULES,
    { id: "future", pattern: /^weird\//, reason: "A classification added later." } as ChangedFileRule,
  ]).blocking,
  true
);
const blockingMix = analyze(["api/handlers/records.ts", ".github/workflows/pr-build-main.yml", "docs/architecture.md"]);
assert.deepEqual(blockingMix.uncoveredClassifications, ["backend", "ci", "docs"]);
assert.deepEqual(blockingMix.blockingClassifications, ["backend"]);

// --- a route table edit puts every route at risk ----------------------------------------
const manifestChange = analyze(["src/router/routes.ts"]);
assert.equal(manifestChange.coverage, "covered");
assert.equal(manifestChange.impactedRoutes.length, manifestChange.routeCount);
assert.equal(manifestChange.impactedRoutes[0].reasons[0].via, "route-manifest");

// --- finding history moves sweep budget, and the weighting is returned, not applied -----
const findings: FindingRouteSignal[] = [
  { id: "f-open-records", url: "https://tenant.next.syncly-dev.net/records", status: "open", severity: 8, hasReproScript: true },
  { id: "f-fixed-records", url: "https://tenant.next.syncly-dev.net/records?view=grid", status: "fixed", severity: 6, hasReproScript: true },
  { id: "f-account", url: "https://tenant.next.syncly-dev.net/accounts/abc-123", status: "open", severity: 4, hasReproScript: false },
  // The root path belongs to the catch-all here, so this finding is attributed, not lost.
  { id: "f-root", url: "https://tenant.next.syncly-dev.net/", status: "open", severity: 9, hasReproScript: true },
  { id: "f-null", url: null, status: "open", severity: 9, hasReproScript: true },
];
const weighted = analyze(["src/components/SCell.vue"], findings);
const records = weighted.impactedRoutes.find(({ path }) => path === "/records");
const forecast = weighted.impactedRoutes.find(({ path }) => path === "/revenue/forecast");
assert.deepEqual(records?.findingHistory, {
  total: 2,
  open: 1,
  withReproScript: 2,
  severitySum: 14,
  findingIds: ["f-fixed-records", "f-open-records"],
});
assert.deepEqual(records?.weightBreakdown, {
  base: 1,
  changedFile: 0.5,
  // Two import hops away from the route component: 2 * 1 / (1 + 2), rounded.
  directness: 0.6667,
  priorFinding: 2,
  openFinding: 1,
  reproScriptFinding: 3,
  severity: 0.7,
});
assert.equal(weighted.impactedRoutes[0].path, "/records");
assert.ok((records?.weight ?? 0) > (forecast?.weight ?? 0));
assert.equal(
  Math.round(weighted.impactedRoutes.reduce((total, route) => total + route.budgetShare, 0) * 100) / 100,
  1
);
// Overriding the weights changes the ranking without touching this module.
const unweighted = analyzeSpaRouteImpact({
  tree,
  changedFiles: ["src/components/SCell.vue"],
  findings,
  weights: { priorFinding: 0, openFinding: 0, reproScriptFinding: 0, severity: 0 },
});
assert.equal(unweighted.impactedRoutes.find(({ path }) => path === "/records")?.weightBreakdown.priorFinding, 0);

// --- the same inputs always produce the same output --------------------------------------
assert.deepEqual(analyze(["src/components/SCell.vue"], findings), weighted);

// --- graph traversal never crosses the route table itself ---------------------------------
const graph = buildImportGraph({ tree, aliases, roots: ["src"] });
const componentTargets = new Set(manifest.routes.flatMap(({ componentFiles }) => componentFiles));
const throughRoutes = findImportChains(graph, "src/router/views/records/RecordsView.vue", componentTargets, {
  exclude: new Set(["src/router/routes.ts"]),
});
assert.deepEqual([...throughRoutes.keys()], ["src/router/views/records/RecordsView.vue"]);
assert.ok(
  findImportChains(graph, "src/router/views/records/RecordsView.vue", componentTargets).size > 1,
  "without the route-table exclusion the reverse graph fans out through the route table"
);

// --- a dispatch hub does not turn one changed file into the whole application --------------
//
// A store barrel that registers twelve modules sits upstream of every view, so following its
// edges transitively reports every route for a change to any one module. Verified on the real
// snc-spa checkout, where a ten-file journeys change reported 68 of 107 routes that way.
// The fixture reproduces the shape: twelve modules behind one barrel behind one store, which
// all four views import, alongside a shared component that four views import directly.

const hubRoutesSource = `import type { RouteRecordRaw } from 'vue-router';
const routes: ReadonlyArray<RouteRecordRaw> = [
  { path: '/alpha', name: 'alpha', component: () => import('@views/AlphaView.vue') },
  { path: '/beta', name: 'beta', component: () => import('@views/BetaView.vue') },
  { path: '/gamma', name: 'gamma', component: () => import('@views/GammaView.vue') },
  { path: '/delta', name: 'delta', component: () => import('@views/DeltaView.vue') },
];
export default routes;
`;

const storeModuleNames = Array.from({ length: 12 }, (_, index) => `module${String(index + 1).padStart(2, "0")}`);
const hubFiles: Record<string, string> = {
  "aliases.config.js": `const aliases = {
  '@': '.',
  '@components': 'src/components',
  '@state': 'src/state',
  '@views': 'src/views',
};
module.exports = { webpack: {} };
`,
  "src/router/routes.ts": hubRoutesSource,
  // The barrel: twelve sibling modules merged into one namespace object. An importer reads
  // the slice it asked for, so a change to one module is not a change to the other eleven.
  "src/state/modules/index.js": `${storeModuleNames
    .map((name) => `import ${name} from './${name}';`)
    .join("\n")}
export default { ${storeModuleNames.join(", ")} };
`,
  "src/state/store.ts": `import modules from './modules';\nexport default { modules };\n`,
  // Imported by every view directly, and imports nothing. A change to it really does reach
  // every route, and the analysis must keep saying so.
  "src/components/SharedButton.vue": `<template><button /></template>`,
};
for (const name of storeModuleNames) {
  hubFiles[`src/state/modules/${name}.js`] = `export default { state: () => ({ ${name}: true }) };\n`;
}
for (const view of ["AlphaView", "BetaView", "GammaView", "DeltaView"]) {
  hubFiles[`src/views/${view}.vue`] = `<script setup>
import store from '@state/store';
import SharedButton from '@components/SharedButton.vue';
</script>`;
}

const hubTree: SourceTree = {
  exists: (path) => path in hubFiles,
  readFile: (path) => hubFiles[path] ?? null,
  listFiles: (root) => Object.keys(hubFiles).filter((path) => path.startsWith(`${root}/`)),
};

const analyzeHub = (changedFiles: string[], hubDetection?: { minImports?: number; minReachRatio?: number }) =>
  analyzeSpaRouteImpact({ tree: hubTree, changedFiles, ...(hubDetection ? { hubDetection } : {}) });

// The barrel is the hub, and it is the only one: the store re-exports it but collects nothing
// itself, and the shared button collects nothing either.
const hubDetected = analyzeHub(["src/state/modules/module01.js"]);
assert.deepEqual(
  hubDetected.hubModules.map(({ file }) => file),
  ["src/state/modules/index.js"],
  "the twelve-module barrel is the dispatch hub; the store and the shared button are not"
);
assert.equal(hubDetected.hubModules[0].importCount, 12);
assert.equal(hubDetected.hubModules[0].routeReach, 4);

// Without the rule the same change claims every route, which is what makes the gate useless.
assert.equal(
  analyzeHub(["src/state/modules/module01.js"], { minImports: Number.POSITIVE_INFINITY }).impactedRoutes.length,
  4,
  "with hub detection off, one store module reports every route -- the defect being fixed"
);

// With it, the change is reported as unattributable rather than as either safe or universal.
assert.equal(hubDetected.impactedRoutes.length, 0);
assert.deepEqual(
  hubDetected.uncoveredChanges.map(({ file, classification, blocking }) => ({ file, classification, blocking })),
  [{ file: "src/state/modules/module01.js", classification: "hub-mediated", blocking: true }],
  "a hub-absorbed change is blocking and named for what happened, not reported as unimported"
);
assert.ok(
  hubDetected.uncoveredChanges[0].reason.includes("src/state/modules/index.js"),
  "the reason names the hub that absorbed the change so a reader can check the call"
);
assert.deepEqual(hubDetected.blockingClassifications, ["hub-mediated"]);
assert.equal(hubDetected.coverage, "not_covered", "a hub-mediated change is never covered");
assert.ok(
  !NON_BLOCKING_CLASSIFICATIONS.includes("hub-mediated"),
  "hub-mediated must never join the classifications a caller may wave through"
);

// A genuinely shared component still fans out honestly: it is not a hub, and cutting it would
// hide real risk rather than false risk.
assert.deepEqual(
  analyzeHub(["src/components/SharedButton.vue"]).impactedRoutes.map(({ path }) => path).sort(),
  ["/alpha", "/beta", "/delta", "/gamma"],
  "a shared component every view imports still reports every route it reaches"
);

// Changing the hub itself is a real change to every importer, so the walk starts there and
// fans out. Only paths that pass through a hub are cut, never paths that begin at one.
assert.deepEqual(
  analyzeHub(["src/state/modules/index.js"]).impactedRoutes.map(({ path }) => path).sort(),
  ["/alpha", "/beta", "/delta", "/gamma"],
  "a change to the hub itself still reaches every route that imports it"
);

console.log("route impact self-check passed");
