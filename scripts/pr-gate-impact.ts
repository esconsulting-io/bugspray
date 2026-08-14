// The pull request quality gate's CI caller.
//
// The gate needs two things bugspray cannot produce for itself: an impact analysis, which needs a
// checkout of the analysed repository, and the preview deployment the replays run against. Both
// exist only in the workflow that built the pull request, so this runs there -- resolving the gate
// run the webhook opened for the commit, analysing the checkout, and posting the result to
// `/api/pr-runs/:id/replays`, which selects the replays, concludes the check run and publishes the
// comment. Without it every gate run stays in progress until the stall sweep closes it neutral.
//
// It runs inside another repository's CI, so it deliberately depends on nothing but Node and the
// gate's own analysis modules (`route-impact`, `route-manifest`, `import-graph`, `js-source-scan`),
// which are dependency-free by design. A sparse checkout of `apps/` and `scripts/` plus `tsx` is
// the whole toolchain; there is no install step to keep working.
//
// Usage:
//   QA_SUITE_TOKEN=<service token with the submit scope> \
//   pnpm pr-gate-impact \
//     --bugspray-url https://tenant.example.com \
//     --checkout ./spa \
//     --changed-files changed-files.txt \
//     --preview-url https://pr-123.preview.example.com \
//     --repository owner/name \
//     --pull-request 123 \
//     --head-sha 1f0a2b3c4d5e6f708192a3b4c5d6e7f809a1b2c3
//
// Exit codes are a contract with CI. A commit with no gate run exits 0 in silence: the preview
// workflow can run on a pull request nobody asked the gate to look at, and failing that pull
// request's CI over it would be a worse outcome than not gating it. Everything else -- a missing
// credential, an unreadable checkout, an analysis that resolved no routes, a rejected payload --
// exits non-zero, because a gate that quietly does nothing is the failure this whole path exists
// to remove.

import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import type { PrRunDetail } from "../apps/shared/types.js";
import { analyzeCheckoutRouteImpact, type RouteImpactAnalysis } from "../apps/server/src/route-impact.js";

const REQUEST_TIMEOUT_MS = 60_000;

const args = new Map<string, string>();
for (let index = 2; index < process.argv.length; index += 2) {
  const key = process.argv[index];
  const value = process.argv[index + 1];
  if (!key?.startsWith("--") || value === undefined) continue;
  args.set(key.slice(2), value);
}

function required(name: string) {
  const value = args.get(name)?.trim();
  if (!value) throw new Error(`Missing --${name}`);
  return value;
}

// The token is read from the environment and never from a flag: an argument is visible in the
// process list of every other process on the runner, and in any command echo the workflow makes.
const token = (process.env.QA_SUITE_TOKEN || "").trim();
if (!token) {
  throw new Error(
    "Set QA_SUITE_TOKEN to a bugspray service token holding the `submit` scope. " +
    "Mint one in bugspray under Settings -> Tenant access."
  );
}

const bugsprayUrl = new URL(required("bugspray-url"));
const checkout = path.resolve(required("checkout"));
const previewUrl = required("preview-url");
const repository = required("repository");
const pullRequest = required("pull-request");
const headSha = required("head-sha");
const changedFiles = readChangedFiles(required("changed-files"));

if (!statSync(checkout, { throwIfNoEntry: false })?.isDirectory()) {
  throw new Error(`--checkout ${checkout} is not a directory.`);
}

/**
 * A newline- or comma-separated list, either inline or in a file. CI writes a file, because a
 * pull request's changed file list outgrows an argument.
 */
function readChangedFiles(value: string) {
  const source = statSync(value, { throwIfNoEntry: false })?.isFile() ? readFileSync(value, "utf8") : value;
  return [...new Set(
    source
      .split(/[\n,]/)
      .map((line) => line.trim().replace(/^\.\//, ""))
      .filter(Boolean)
  )];
}

async function api(pathname: string, init?: RequestInit) {
  return fetch(new URL(pathname, bugsprayUrl), {
    ...init,
    headers: { ...init?.headers, Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  });
}

// --- resolve the run before doing any work ---------------------------------------------------
// The analysis walks the whole checkout, so it runs only once there is a run waiting for it.

const lookup = new URL("/api/pr-runs/lookup", bugsprayUrl);
lookup.searchParams.set("repository", repository);
lookup.searchParams.set("pullRequest", pullRequest);
lookup.searchParams.set("headSha", headSha);

const found = await api(`${lookup.pathname}${lookup.search}`);
if (found.status === 404) {
  console.log(`No bugspray gate run is open for ${repository}#${pullRequest} at ${headSha}. Nothing to report.`);
  process.exit(0);
}
if (!found.ok) throw new Error(`bugspray could not resolve the gate run (${found.status}): ${await found.text()}`);

const prRun = await found.json() as PrRunDetail;
if (prRun.status !== "queued" && prRun.status !== "running") {
  console.log(`Gate run ${prRun.id} is already ${prRun.status}${prRun.conclusion ? ` (${prRun.conclusion})` : ""}. Nothing to report.`);
  process.exit(0);
}

console.log(`Analysing ${changedFiles.length} changed file(s) against ${checkout} for gate run ${prRun.id}.`);
const analysis = analyzeCheckoutRouteImpact(checkout, { changedFiles });

// `parsePrGateImpact` requires a non-empty route table, and is right to: matching a finding URL
// against the impacted subset alone lets a catch-all claim routes an untouched route owns. An
// empty table means the manifest did not parse, which is a broken analysis and not a diff that
// touches nothing -- so it is reported here rather than posted for the server to reject.
if (!analysis.routePaths.length) {
  throw new Error(
    `Impact analysis resolved no routes in ${checkout}. Expected a route manifest at ` +
    "src/router/routes.ts. Analysis warnings: " +
    (analysis.warnings.join("; ") || "none")
  );
}

/**
 * Exactly the fields `parsePrGateImpact` reads. The analysis owns more than the gate consumes --
 * per-route finding history, weight breakdowns, import specifiers -- and sending all of it would
 * put a third of a megabyte of unread detail on every gate run.
 */
function impactPayload(input: RouteImpactAnalysis) {
  return {
    coverage: input.coverage,
    routePaths: input.routePaths,
    impactedRoutes: input.impactedRoutes.map((route) => ({
      path: route.path,
      name: route.name,
      changedFiles: route.changedFiles,
      reasons: route.reasons.map((reason) => ({
        changedFile: reason.changedFile,
        componentFile: reason.componentFile,
        via: reason.via,
        distance: reason.distance,
        chain: reason.chain
      })),
      weight: route.weight,
      budgetShare: route.budgetShare
    })),
    uncoveredChanges: input.uncoveredChanges.map((change) => ({
      file: change.file,
      classification: change.classification,
      reason: change.reason
    })),
    changedFiles: input.changedFiles,
    warnings: input.warnings
  };
}

console.log(
  `Coverage ${analysis.coverage}: ${analysis.impactedRoutes.length} of ${analysis.routeCount} routes impacted, ` +
  `${analysis.uncoveredChanges.length} changed file(s) no route reaches, ` +
  `${analysis.scannedFileCount} files scanned, ${analysis.warnings.length} warning(s).`
);

const posted = await api(`/api/pr-runs/${encodeURIComponent(prRun.id)}/replays`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ previewUrl, impact: impactPayload(analysis) })
});
if (!posted.ok) throw new Error(`bugspray rejected the impact analysis (${posted.status}): ${await posted.text()}`);

const settled = await posted.json() as PrRunDetail;
console.log(
  `Gate run ${settled.id} is ${settled.status}` +
  `${settled.conclusion ? ` (${settled.conclusion})` : ""} with ${settled.replays.length} replay(s).`
);
if (settled.checkRunUrl) console.log(settled.checkRunUrl);
