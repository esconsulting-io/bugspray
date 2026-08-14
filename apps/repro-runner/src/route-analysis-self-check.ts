// Proves the route impact analysis loads and runs where it actually runs.
//
// The analysis lives in `apps/server/src`, and the container ships the handful of modules it
// needs by naming them one by one in `Dockerfile.repro`. That list is hand-maintained, so the
// obvious way to break the gate is to add a module the analysis imports and not add a COPY for
// it: every local test still passes, because locally the file is simply there, and the failure
// only appears when a real pull request reaches a real container and the import throws.
//
// So this runs as a build step. It reads a checkout off a real filesystem and asserts the route
// it should find, which exercises the whole chain -- taxonomy, import graph, route manifest,
// source scanner -- and fails the image build rather than a customer's gate run.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { analyzeCheckoutRouteImpact } from "../../server/src/route-impact.js";
import { NON_BLOCKING_CLASSIFICATIONS } from "../../server/src/changed-file-taxonomy.js";

const checkoutRoot = mkdtempSync(path.join(process.env.QA_ROUTE_ANALYSIS_SELF_CHECK_DIR || tmpdir(), "bugspray-route-analysis-"));

const files: Record<string, string> = {
  "aliases.config.js": `const aliases = {
  '@components': 'src/components',
  '@views': 'src/views',
};
module.exports = { webpack: {} };
`,
  "src/router/routes.ts": `const routes = [
  { path: '/records', name: 'records', component: () => import('@views/RecordsView.vue') },
  { path: '/settings', name: 'settings', component: () => import('@views/SettingsView.vue') },
];
export default routes;
`,
  "src/views/RecordsView.vue": `<script setup>
import SDataTable from '@components/SDataTable.vue';
</script>`,
  "src/views/SettingsView.vue": `<script setup></script>`,
  "src/components/SDataTable.vue": `<script setup></script>`
};

try {
  for (const [relative, contents] of Object.entries(files)) {
    const target = path.join(checkoutRoot, relative);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, contents);
  }

  // A shared component one route imports: the route is reported, the untouched route is not.
  const shared = analyzeCheckoutRouteImpact(checkoutRoot, { changedFiles: ["src/components/SDataTable.vue"] });
  assert.deepEqual(shared.impactedRoutes.map(({ path: routePath }) => routePath), ["/records"]);
  assert.deepEqual(shared.routePaths.slice().sort(), ["/records", "/settings"]);
  assert.equal(shared.coverage, "covered");
  assert.equal(shared.uncoveredChanges.length, 0);

  // A file no route reaches is reported rather than dropped, and it blocks.
  const orphan = analyzeCheckoutRouteImpact(checkoutRoot, { changedFiles: ["src/lib/orphan.ts"] });
  assert.equal(orphan.coverage, "not_covered");
  assert.equal(orphan.uncoveredChanges.length, 1);
  assert.equal(orphan.uncoveredChanges[0].blocking, true);
  assert.deepEqual(orphan.blockingClassifications, ["missing-from-checkout"]);

  // The taxonomy the gate derives its verdict from is present and says what it should. A
  // container carrying a different answer to this than the Worker is the drift this exists
  // to prevent, so the value is asserted here rather than merely imported.
  assert.deepEqual(NON_BLOCKING_CLASSIFICATIONS.slice().sort(), ["ci", "docs", "test"]);
} finally {
  rmSync(checkoutRoot, { recursive: true, force: true });
}

console.log("route analysis self-check passed");
