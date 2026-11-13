// Regression replay: the blocking tier of the pull request quality gate.
//
// Given the routes a diff puts at risk, this selects the findings that live on those routes,
// replays each one against the preview deployment through the existing fix-verification
// machinery, and turns the results into a check run conclusion.
//
// The tier is deterministic by construction. Nothing here explores, samples, or asks a model
// anything: the same findings, the same impact analysis, and the same replay outcomes always
// produce the same conclusion. That extends to repeating a run -- a replay is a hypothesis about
// a diff and never writes back to the findings it read, so re-triggering an unchanged commit
// reaches the same verdict. Only those properties make a blocking check defensible.
//
// The conclusion rules, in order:
//
//   failure   a finding that was `fixed` when the gate selected it reproduced on the preview.
//             That is a regression this pull request introduced, and the only blocking outcome.
//   neutral   the gate could not answer the question -- a diff no route reaches, no preview to
//             replay against, an analysis that admits it could not resolve something, a finding
//             with no usable repro script, or a replay that could not start or produced no
//             verdict. A false pass is worse than no gate.
//   timed_out the run stopped moving and the sweep closed it. Reported rather than left open,
//             because a required check in progress blocks a merge and looks like progress.
//   success   every selected finding was replayed and none regressed, and every changed file
//             the sweep cannot exercise is one that never ships to a route. A finding that was
//             already open and reproduced again does not block, and is named in the summary.

import type {
  FindingStatus,
  GitHubCheckRunConclusion,
  PrRun,
  PrRunDetail,
  PrRunImpact,
  PrRunReplay,
  PrRunReplayOutcome,
  PrRunReplaySelection,
  PrRunRouteCoverage,
  ReproOutcome
} from "../../shared/types.js";
import { prRunReplayOutcomeLabel } from "../../shared/pr-gate.js";
import { z } from "zod";
import { changedFileClassificationBlocks } from "./changed-file-taxonomy.js";
import { all, first, run, type BugsprayBindings } from "./cloudflare-storage.js";
import type { GitHubCheckRunOutput } from "./github-app.js";
import { completePrGateRun, getPrRun, type PrGateConnection } from "./pr-gate.js";
import { routePathToRegExp, routeSpecificity, urlToRoutePath } from "./route-manifest.js";
import { nowIso } from "./utils.js";
import { badRequest, HttpError } from "./validation.js";

/**
 * Whether an uncovered change keeps this run away from success.
 *
 * Derived from the route impact taxonomy rather than restated here. The gate used to keep its own
 * array of blocking classifications, and the two lists disagreed in both directions -- the
 * analysis called `infrastructure` harmless while the gate blocked it, the gate waved `assets`
 * through while the analysis blocked it -- and `hub-mediated`, introduced later, was in neither,
 * so a change whose route claim the analysis had explicitly declined to make was reported green.
 *
 * There is nothing to keep in step now: the safe set is whatever the taxonomy marks `nonBlocking`,
 * which is `test`, `ci` and `docs`. Everything else blocks, including any classification added
 * after this was written, because the question is answered by omission from an allowlist rather
 * than by presence in a denylist somebody has to remember to extend.
 *
 * The classification is read from the payload; the verdict never is. `uncoveredChangeSchema`
 * deliberately does not accept the analysis's own `blocking` flag, so a caller cannot hand the
 * gate a backend change that calls itself safe.
 */
export function prGateChangeIsUnexercisable(classification: string): boolean {
  return changedFileClassificationBlocks(classification);
}

/** Statuses whose findings are eligible for replay. Drafts and closed findings are not. */
const REPLAYABLE_FINDING_STATUSES: FindingStatus[] = ["open", "in_progress", "fixed"];

/** Repro validation states whose script the gate is willing to replay. */
const REPLAYABLE_VALIDATION_STATUSES = ["not_required", "passed"];

export type PrGateReplayCandidate = {
  findingId: string;
  title: string;
  url: string;
  status: FindingStatus;
  routePath: string;
  hasReproScript: boolean;
  validationStatus: string;
};

export type PrGateFixVerificationStarter = (
  findingId: string,
  input: { pullRequestUrl: string; commitSha: string; targetUrl: string }
) => Promise<{ reproRunId: string }>;

export type PrGateConclusionInput = {
  coverage: PrRunRouteCoverage;
  previewUrl: string | null;
  /**
   * The deployment's preview URL template, or null when none is configured. The gate derives the
   * preview deployment from it, so its absence is why there was nothing to replay -- and the one
   * thing an operator can act on. Required rather than defaulted: a caller that leaves it out is
   * a caller telling an operator to fix something that may not be broken.
   */
  previewUrlTemplate: string | null;
  impactedRouteCount: number;
  unexercisableChanges: string[];
  /**
   * Everything the analysis could not see. A route whose component would not resolve is absent
   * from the impacted set while coverage still reads `covered`, so its findings are never
   * selected -- the gate must not read silence about them as evidence.
   */
  warnings: string[];
  replays: PrRunReplay[];
};

export type PrGateConclusion = {
  conclusion: GitHubCheckRunConclusion;
  settled: boolean;
  output: GitHubCheckRunOutput;
};

const impactReasonSchema = z.object({
  changedFile: z.string(),
  componentFile: z.string().nullable(),
  via: z.string(),
  distance: z.number().int().min(0),
  chain: z.array(z.string())
});

const impactedRouteSchema = z.object({
  path: z.string().trim().min(1),
  name: z.string().nullable(),
  changedFiles: z.array(z.string()),
  reasons: z.array(impactReasonSchema),
  weight: z.number(),
  budgetShare: z.number()
});

const uncoveredChangeSchema = z.object({
  file: z.string(),
  classification: z.string(),
  reason: z.string()
});

/**
 * The analysis runs where a checkout exists, so its full output arrives as a payload. Extra keys
 * are dropped rather than rejected -- impact analysis owns fields the gate does not read -- but
 * every field the gate does read is required.
 *
 * Nothing here is defaulted, because each default is a way for a caller to change the gate's
 * behaviour by omission and never hear about it. An absent `routePaths` would silently match
 * finding URLs against the impacted subset alone, which is the catch-all over-selection that
 * matching against the whole declared table exists to prevent; an absent `warnings` would hide
 * that the analysis could not resolve something; and `{ coverage: "covered" }` on its own would
 * be a complete, passing payload describing no analysis at all.
 */
const impactSchema = z.object({
  coverage: z.enum(["covered", "partial", "not_covered"]),
  routePaths: z.array(z.string().trim().min(1)).min(1),
  impactedRoutes: z.array(impactedRouteSchema),
  uncoveredChanges: z.array(uncoveredChangeSchema),
  changedFiles: z.array(z.string()),
  warnings: z.array(z.string())
});

const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const DNS_TOP_LEVEL_LABEL = /^[a-z]{2,63}$/;
const PREVIEW_URL_HELP =
  "previewUrl must be an absolute HTTPS URL on a public host, optionally with a path, and " +
  "without credentials, a port, a query, or a fragment.";

/**
 * The preview deployment the gate replays against.
 *
 * This URL comes from whoever triggered the pull request, and the gate hands it to a browser
 * carrying the deployment's authenticated session -- so an unconstrained value is a way to point
 * that session at a host of the submitter's choosing. It was previously accepted as any http or
 * https URL at all.
 *
 * The grammar here matches the structural half of the preview-origin rules #206 introduces:
 * HTTPS, a resolvable public hostname, and nothing that could carry a credential or redirect the
 * request elsewhere. It is deliberately not the whole story. #206 also lands a per-auth-profile
 * allowlist of origins a stored session may be used against, which is the authority on whether
 * this particular preview is one this deployment's session may visit; that column does not exist
 * on this branch, so it cannot be consulted from here yet and must be applied on top once the
 * two land together.
 */
export function parsePrGatePreviewUrl(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw badRequest(PREVIEW_URL_HELP);
  const trimmed = value.trim();
  if (!URL.canParse(trimmed)) throw badRequest(PREVIEW_URL_HELP);
  const url = new URL(trimmed);
  if (url.protocol !== "https:" || url.username || url.password || url.port) throw badRequest(PREVIEW_URL_HELP);
  if (url.search || url.hash) throw badRequest(PREVIEW_URL_HELP);
  const labels = url.hostname.toLowerCase().split(".");
  if (labels.length < 2 || !labels.every((label) => DNS_LABEL.test(label))) throw badRequest(PREVIEW_URL_HELP);
  // An all-numeric final label is an IP literal, which is never a preview deployment's name and
  // is how a link-local metadata address would be reached.
  if (!DNS_TOP_LEVEL_LABEL.test(labels[labels.length - 1])) throw badRequest(PREVIEW_URL_HELP);
  return trimmed;
}

/** The only placeholder a preview URL template may contain. */
const PR_PREVIEW_URL_NUMBER_PLACEHOLDER = "{number}";

/**
 * The pull request number a template is validated with.
 *
 * Deliberately a short, ordinary number rather than a worst case: a template is accepted for the
 * shape it produces, and `renderPrGatePreviewUrl` re-validates every URL it actually builds. A
 * template that fits inside a 63-character DNS label at this number but not at a five-digit one is
 * caught there, on the pull request it fails for, instead of being rejected for every deployment
 * whose numbers never get that long.
 */
const PR_PREVIEW_URL_PROBE_NUMBER = 1;

const PREVIEW_URL_TEMPLATE_HELP =
  `prPreviewUrlTemplate must contain ${PR_PREVIEW_URL_NUMBER_PLACEHOLDER}, contain no other ` +
  "placeholder, and with the pull request number substituted be an absolute HTTPS URL on a " +
  "public host, optionally with a path, and without credentials, a port, a query, or a fragment.";

/**
 * The per-deployment template the gate derives a pull request's preview URL from.
 *
 * Validated by rendering it and running the result through `parsePrGatePreviewUrl`, so a template
 * can never be stored that produces a URL the concrete validator would reject -- the gate hands
 * that URL to a browser carrying the deployment's authenticated session, and the two must agree on
 * what is safe to visit. Rendering happens before parsing because `{` and `}` are not valid in a
 * hostname: `https://pr-{number}.example.com` parses with a mangled host rather than failing, so
 * validating the raw template would check a string no pull request ever produces.
 *
 * An unknown placeholder is an error rather than a literal. `https://pr-{pr}.example.com` is a
 * typo, and accepting it would hand every pull request the same URL with `{pr}` in the hostname.
 */
export function parsePrGatePreviewUrlTemplate(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw badRequest(PREVIEW_URL_TEMPLATE_HELP);
  const trimmed = value.trim();
  if (!trimmed.includes(PR_PREVIEW_URL_NUMBER_PLACEHOLDER)) {
    throw badRequest(PREVIEW_URL_TEMPLATE_HELP, [
      `The template does not contain ${PR_PREVIEW_URL_NUMBER_PLACEHOLDER}, so every pull request would share one preview URL.`
    ]);
  }
  const residue = trimmed.replaceAll(PR_PREVIEW_URL_NUMBER_PLACEHOLDER, "");
  if (residue.includes("{") || residue.includes("}")) {
    throw badRequest(PREVIEW_URL_TEMPLATE_HELP, [
      `${PR_PREVIEW_URL_NUMBER_PLACEHOLDER} is the only placeholder the gate substitutes, and every other brace would be left in the URL literally.`
    ]);
  }
  const rendered = substitutePrNumber(trimmed, PR_PREVIEW_URL_PROBE_NUMBER);
  try {
    parsePrGatePreviewUrl(rendered);
  } catch {
    throw badRequest(PREVIEW_URL_TEMPLATE_HELP, [`The template renders ${rendered}, which is not a preview URL the gate may visit.`]);
  }
  return trimmed;
}

/**
 * This pull request's preview URL.
 *
 * The rendered URL is validated again rather than trusted from the stored template, because the
 * two are not the same claim: a template accepted at one number can still render a URL that is
 * not one at another -- an overlong DNS label is the ordinary way -- and the column could have
 * been written by something other than the settings endpoint. The gate must fail loudly there and
 * conclude neutral, never replay against an unvalidated URL.
 */
export function renderPrGatePreviewUrl(template: string, pullRequestNumber: number): string {
  if (!Number.isSafeInteger(pullRequestNumber) || pullRequestNumber < 1) {
    throw badRequest("pullRequestNumber must be a positive integer to render a preview URL.");
  }
  const rendered = substitutePrNumber(parsePrGatePreviewUrlTemplate(template), pullRequestNumber);
  try {
    return parsePrGatePreviewUrl(rendered);
  } catch {
    throw new Error(
      `The configured preview URL template renders ${rendered} for pull request ${pullRequestNumber}, ` +
      "which is not a URL the gate may visit."
    );
  }
}

/** Substitutes every occurrence, so a template that names the number twice renders both. */
function substitutePrNumber(template: string, pullRequestNumber: number): string {
  return template.replaceAll(PR_PREVIEW_URL_NUMBER_PLACEHOLDER, String(pullRequestNumber));
}

export function parsePrGateImpact(value: unknown): PrRunImpact {
  const result = impactSchema.safeParse(value);
  if (!result.success) {
    throw badRequest("impact must be a route impact analysis.", result.error.issues.map(
      (issue) => `impact.${issue.path.join(".") || "(root)"}: ${issue.message}`
    ));
  }
  return result.data;
}

/**
 * Resolves a finding URL to the route that owns it, then reports that route only when the diff
 * put it at risk. Matching runs against the whole declared route table rather than the impacted
 * subset, because a broad pattern -- a catch-all especially -- would otherwise claim every URL
 * a more specific untouched route actually owns.
 */
export function matchImpactedRoutePath(impact: PrRunImpact, url: string | null): string | null {
  const path = urlToRoutePath(url || "");
  if (path === null) return null;
  const impactedPaths = new Set(impact.impactedRoutes.map((route) => route.path));
  const candidates = [...new Set([...impact.routePaths, ...impactedPaths])]
    .filter((routePath) => routePathToRegExp(routePath).test(path))
    .sort((left, right) => routeSpecificity(right) - routeSpecificity(left) || left.localeCompare(right));
  const owner = candidates[0];
  return owner !== undefined && impactedPaths.has(owner) ? owner : null;
}

/**
 * The host this deployment's findings live on, or null when no application URL is configured.
 *
 * Route matching resolves a URL to a path and discards its host, so without this every finding
 * bugspray holds -- including ones filed against an unrelated deployment that happens to share a
 * path -- would be replayed against this pull request's preview and blamed on its diff.
 */
export async function prGateApplicationHost(env: BugsprayBindings): Promise<string | null> {
  const row = await first<{ app_base_url: string | null }>(
    env.DB,
    "SELECT app_base_url FROM settings WHERE id = 1"
  );
  const configured = String(row?.app_base_url || "").trim();
  return configured && URL.canParse(configured) ? new URL(configured).hostname.toLowerCase() : null;
}

/**
 * The deployment's preview URL template, or null when none is configured.
 *
 * Read from settings on every use rather than captured on the run, so a template corrected after a
 * run was triggered is the one the next evaluation reports on.
 */
export async function prGatePreviewUrlTemplate(env: BugsprayBindings): Promise<string | null> {
  const row = await first<{ pr_preview_url_template: string | null }>(
    env.DB,
    "SELECT pr_preview_url_template FROM settings WHERE id = 1"
  );
  return String(row?.pr_preview_url_template || "").trim() || null;
}

/** A finding's host, or null when its URL is a bare path and so belongs to whatever serves it. */
function findingHost(url: string): string | null {
  return URL.canParse(url) ? new URL(url).hostname.toLowerCase() : null;
}

/**
 * How many findings one gate run may replay.
 *
 * Selection used to be unbounded, which is only survivable while no diff marks many routes. An
 * edit to `src/router/routes.ts` marks every route impacted and would select every replayable
 * finding in the tenant; one real run selected 14 findings on a single route and took 28 minutes.
 *
 * Eight is two full passes of the runner pool: `RUNNER_ACTIVE_LIMIT` is 4, a replay is roughly two
 * minutes, so an unauthenticated selection of this size costs about four minutes of wall time and
 * leaves the pool for ordinary repro runs and authentication validation soon after. It is written
 * as a literal rather than derived from the pool size because it decides when a run concludes
 * neutral: resizing the pool should change how fast the gate runs, never what verdicts it reports.
 */
export const PR_GATE_MAX_REPLAYS = 8;

/**
 * Which findings the cap should spend the budget on.
 *
 * Only a finding that was `fixed` when the gate selected it can come back `regressed`, and a
 * regression is the sole outcome that blocks a merge. An `open` or `in_progress` finding can only
 * come back `reproduced`, which the conclusion rules never block on, so skipping one costs the
 * verdict nothing. The budget therefore goes to `fixed` first, and the ordering within each tier
 * stays by finding id so the same commit always selects the same findings.
 */
function replayPriority(status: FindingStatus): number {
  return status === "fixed" ? 0 : 1;
}

export type PrGateReplaySelection = {
  /** The findings the gate will replay, in the order it will start them. */
  candidates: PrGateReplayCandidate[];
  /**
   * The findings the cap left out. Recorded rather than dropped: the run has to be able to report
   * how many it did not look at, and a skipped `fixed` finding is why a run concludes neutral.
   */
  skipped: PrGateReplayCandidate[];
};

/** Every finding the blocking tier will act on, in a stable order, bounded by the replay cap. */
export async function selectPrGateReplayCandidates(
  env: BugsprayBindings,
  impact: PrRunImpact
): Promise<PrGateReplaySelection> {
  if (!impact.impactedRoutes.length) return { candidates: [], skipped: [] };
  const applicationHost = await prGateApplicationHost(env);
  // Repro validation state is read, not filtered on. A finding whose script is mid-validation
  // cannot be replayed, but dropping it here would leave it out of the selection entirely, and
  // the gate would then report that nothing on the route was available to regress.
  const rows = await all<{
    id: string;
    title: string;
    url: string | null;
    status: string;
    repro_validation_status: string;
    active_repro_script_artifact_id: string | null;
  }>(
    env.DB,
    `SELECT findings.id, findings.title, findings.url, findings.status,
            findings.repro_validation_status, findings.active_repro_script_artifact_id
       FROM findings
      WHERE findings.archived_at IS NULL
        AND findings.url IS NOT NULL AND findings.url != ''
        AND findings.status IN (${REPLAYABLE_FINDING_STATUSES.map(() => "?").join(", ")})
      ORDER BY findings.id`,
    [...REPLAYABLE_FINDING_STATUSES]
  );
  const candidates: PrGateReplayCandidate[] = [];
  for (const row of rows) {
    const host = findingHost(String(row.url));
    if (applicationHost && host && host !== applicationHost) continue;
    const routePath = matchImpactedRoutePath(impact, row.url);
    if (!routePath) continue;
    candidates.push({
      findingId: String(row.id),
      title: String(row.title),
      url: String(row.url),
      status: String(row.status) as FindingStatus,
      routePath,
      hasReproScript: Boolean(row.active_repro_script_artifact_id),
      validationStatus: String(row.repro_validation_status)
    });
  }
  // Sorted, then cut. Sorting the whole selection before applying the cap is the point: the cap has
  // to fall on the findings that could not have blocked the merge, not on whichever ones the
  // database happened to return last.
  const ordered = [...candidates].sort((left, right) =>
    replayPriority(left.status) - replayPriority(right.status)
    || left.findingId.localeCompare(right.findingId)
  );
  return {
    candidates: ordered.slice(0, PR_GATE_MAX_REPLAYS),
    skipped: ordered.slice(PR_GATE_MAX_REPLAYS)
  };
}

/**
 * How long a gate run holds its replays for the head commit's preview before replaying anyway.
 * A preview normally lands in five to ten minutes after a push; past this the deploy has probably
 * failed or was never triggered, and replaying is a better answer than waiting for the sweep.
 */
export const PR_GATE_PREVIEW_WAIT_MS = 30 * 60 * 1000;

/** How often a held run checks its preview on its own, between workflow wakes. */
export const PR_GATE_PREVIEW_POLL_SECONDS = 60;

/** Whether the selection holds a replay that would actually run against the preview. */
export async function prGateSelectionNeedsPreview(env: BugsprayBindings, impact: PrRunImpact) {
  const { candidates } = await selectPrGateReplayCandidates(env, impact);
  return candidates.some((candidate) =>
    candidate.hasReproScript && REPLAYABLE_VALIDATION_STATUSES.includes(candidate.validationStatus));
}

/**
 * Whether the preview is serving this run's head commit.
 *
 * Replays used to start the moment the analysis reported, often before the preview of the commit
 * existed: one run's eight replays all failed with 403 against a preview that went live minutes
 * later, and a preview of the previous push would be replayed as though it were this one. Two
 * signals together: the pull request carries a comment naming both the preview's host and the full
 * head commit (a preview deploy announces what it built; snc-spa's says "Built from <sha>"), and
 * the preview answers without an error, which also covers the edge catching up with the deploy.
 */
export async function prGatePreviewIsLive(connection: PrGateConnection, prRun: PrRun, previewUrl: string) {
  const host = new URL(previewUrl).host;
  const repository = { id: prRun.repositoryId, fullName: prRun.repository };
  const comments = await connection.github.listComments(repository, prRun.pullRequestNumber);
  if (!comments.some((comment) => comment.body.includes(prRun.headSha) && comment.body.includes(host))) return false;
  try {
    const response = await fetch(previewUrl, { redirect: "manual", signal: AbortSignal.timeout(10_000) });
    await response.body?.cancel();
    return response.status < 400;
  } catch {
    return false;
  }
}

/** Why a finding past the cap was not replayed, recorded on its row. */
const PR_GATE_SKIPPED_REASON =
  `The gate replays at most ${PR_GATE_MAX_REPLAYS} findings per run and this one fell beyond that ` +
  "cap. Findings that were fixed are replayed first, because only those can regress.";

/**
 * Records the impact analysis on the run, then selects and starts the replays.
 *
 * Every candidate is written down before or as its replay starts, including the ones that
 * cannot run, so a finding is never dropped between selection and evaluation. The finding's
 * status is captured on the row because the verdict must be a function of what the gate saw
 * when it chose to replay, never of state that moved afterwards: two runs of the same commit
 * have to reach the same conclusion, and a re-run of a red check is the first thing anybody
 * tries. Gate replays are started as hypotheticals for the same reason -- they answer what a
 * candidate diff would do, so they never rewrite `findings.status`.
 */
export async function startPrGateReplays(
  env: BugsprayBindings,
  prRun: PrRun,
  input: { previewUrl: string | null; impact: PrRunImpact },
  startFixVerification: PrGateFixVerificationStarter
): Promise<PrRun> {
  if (prRun.status !== "running") {
    throw new HttpError(409, `The pull request gate run is ${prRun.status} and cannot start replays.`);
  }
  const timestamp = nowIso();
  await run(
    env.DB,
    "UPDATE pr_runs SET preview_url = ?, impacted_routes = ?, updated_at = ? WHERE id = ?",
    [input.previewUrl, JSON.stringify(input.impact), timestamp, prRun.id]
  );
  await run(env.DB, "DELETE FROM pr_run_replays WHERE pr_run_id = ?", [prRun.id]);

  // The whole selection is recorded before the first replay starts. Writing each row as its
  // replay begins leaves a window between one finding and the next: a callback landing in it
  // settles the run on the findings selected so far, and because a settled run is never
  // revisited, a finding selected afterwards can no longer correct that conclusion.
  const { candidates, skipped } = await selectPrGateReplayCandidates(env, input.impact);
  for (const candidate of candidates) {
    await run(
      env.DB,
      `INSERT INTO pr_run_replays
        (pr_run_id, finding_id, route_path, selected_status, selection, created_at)
       VALUES (?, ?, ?, ?, 'pending', ?)`,
      [prRun.id, candidate.findingId, candidate.routePath, candidate.status, timestamp]
    );
    await run(
      env.DB,
      `INSERT INTO pr_run_findings (pr_run_id, finding_id, relationship, created_at)
       VALUES (?, ?, 'replayed', ?)
       ON CONFLICT (pr_run_id, finding_id) DO NOTHING`,
      [prRun.id, candidate.findingId, timestamp]
    );
  }
  // Written down in the same breath as the ones that will run, and terminal from the moment they
  // are written: a skipped row is never `pending`, so it cannot hold the run open waiting for a
  // replay nobody started. No pr_run_findings link, because the gate did not replay these.
  for (const candidate of skipped) {
    await run(
      env.DB,
      `INSERT INTO pr_run_replays
        (pr_run_id, finding_id, route_path, selected_status, selection, reason, created_at)
       VALUES (?, ?, ?, ?, 'skipped', ?, ?)`,
      [prRun.id, candidate.findingId, candidate.routePath, candidate.status, PR_GATE_SKIPPED_REASON, timestamp]
    );
  }

  for (const candidate of candidates) {
    const started = await startCandidateReplay(env, prRun, candidate, input.previewUrl, startFixVerification);
    await run(
      env.DB,
      `UPDATE pr_run_replays SET selection = ?, repro_run_id = ?, reason = ?
        WHERE pr_run_id = ? AND finding_id = ?`,
      [started.selection, started.reproRunId, started.reason, prRun.id, candidate.findingId]
    );
    if (started.reproRunId) {
      await run(
        env.DB,
        `INSERT INTO pr_run_repro_runs (pr_run_id, repro_run_id, created_at) VALUES (?, ?, ?)
         ON CONFLICT (pr_run_id, repro_run_id) DO NOTHING`,
        [prRun.id, started.reproRunId, nowIso()]
      );
    }
  }
  const refreshed = await getPrRun(env, prRun.id);
  if (!refreshed) throw new HttpError(404, "The pull request gate run no longer exists.");
  return refreshed;
}

async function startCandidateReplay(
  env: BugsprayBindings,
  prRun: PrRun,
  candidate: PrGateReplayCandidate,
  previewUrl: string | null,
  startFixVerification: PrGateFixVerificationStarter
): Promise<{ selection: PrRunReplaySelection; reproRunId: string | null; reason: string | null }> {
  if (!candidate.hasReproScript) {
    return {
      selection: "uncovered",
      reproRunId: null,
      reason: "The finding has no canonical repro script, so the gate cannot replay it."
    };
  }
  if (!REPLAYABLE_VALIDATION_STATUSES.includes(candidate.validationStatus)) {
    return {
      selection: "uncovered",
      reproRunId: null,
      reason: `The finding's repro script validation is ${candidate.validationStatus}, so the gate cannot trust it to replay.`
    };
  }
  if (!previewUrl) {
    return {
      selection: "blocked",
      reproRunId: null,
      reason: "No preview deployment was supplied, so there was nothing to replay against."
    };
  }
  try {
    const { reproRunId } = await startFixVerification(candidate.findingId, {
      pullRequestUrl: prRun.pullRequestUrl,
      commitSha: prRun.headSha,
      targetUrl: previewUrl
    });
    return { selection: "replayed", reproRunId, reason: null };
  } catch (error) {
    // A finding that could not be replayed is reported, never assumed clean. One unstartable
    // replay must not abandon the rest of the tier or leave the check run stuck in progress.
    return {
      selection: "blocked",
      reproRunId: null,
      reason: error instanceof Error ? error.message : String(error)
    };
  }
}

export async function listPrGateReplays(env: BugsprayBindings, prRunId: string): Promise<PrRunReplay[]> {
  const rows = await all<Record<string, unknown>>(
    env.DB,
    `SELECT replays.*, findings.public_number AS finding_number,
            findings.title AS finding_title, findings.url AS finding_url,
            repro_runs.outcome AS repro_outcome, repro_runs.finished_at AS repro_finished_at,
            repro_runs.summary AS repro_summary, repro_runs.error AS repro_error
       FROM pr_run_replays AS replays
       JOIN findings ON findings.id = replays.finding_id
       LEFT JOIN repro_runs ON repro_runs.id = replays.repro_run_id
      WHERE replays.pr_run_id = ?
      ORDER BY replays.route_path, replays.finding_id`,
    [prRunId]
  );
  return rows.map((row) => {
    const selection = String(row.selection) as PrRunReplaySelection;
    const selectedStatus = String(row.selected_status) as FindingStatus;
    return {
      findingId: String(row.finding_id),
      findingNumber: Number(row.finding_number),
      findingTitle: String(row.finding_title),
      findingUrl: (row.finding_url as string | null) ?? null,
      routePath: String(row.route_path),
      selectedStatus,
      selection,
      reproRunId: (row.repro_run_id as string | null) ?? null,
      reason: (row.reason as string | null) ?? (row.repro_finished_at && row.repro_outcome === "failed_to_run"
        ? `Replay could not run: ${String(row.repro_error || row.repro_summary || "Runner execution failed.").slice(0, 1000)}`
        : null),
      // The recorded verdict wins once the run has concluded on it. Reading through to the repro
      // run for a settled run would let a late finish, or the run's eventual cleanup, restate
      // what the gate already reported on the pull request.
      outcome: (row.outcome as PrRunReplayOutcome | null) ?? replayOutcome(
        selection,
        selectedStatus,
        row.repro_finished_at ? (row.repro_outcome as ReproOutcome | null) : null
      ),
      createdAt: String(row.created_at)
    };
  });
}

/**
 * Reads one replay's verdict. A `reproduced` result is a regression only when the finding was
 * already `fixed` at selection time; on a finding that was open it is the bug still being open,
 * which this pull request did not cause and must not be blamed for.
 */
export function replayOutcome(
  selection: PrRunReplaySelection,
  selectedStatus: FindingStatus,
  reproOutcome: ReproOutcome | null
): PrRunReplayOutcome {
  // Selected, not yet started. It holds the run open exactly as an in-flight replay does.
  if (selection === "pending") return "pending";
  if (selection === "uncovered") return "uncovered";
  if (selection === "blocked") return "blocked";
  // Terminal immediately: the gate decided not to ask, so there is no result on the way.
  if (selection === "skipped") return "skipped";
  if (reproOutcome === null) return "pending";
  if (reproOutcome === "reproduced") return selectedStatus === "fixed" ? "regressed" : "reproduced";
  if (reproOutcome === "not_reproduced") return "not_reproduced";
  return "inconclusive";
}

export function failedPrGateReplays(replays: PrRunReplay[]) {
  return replays.filter(replay => replay.outcome === "inconclusive" && replay.reason?.startsWith("Replay could not run:"));
}

export function decidePrGateConclusion(input: PrGateConclusionInput): PrGateConclusion {
  const { replays } = input;
  const counts = countOutcomes(replays);
  const regressions = replays.filter((replay) => replay.outcome === "regressed");
  if (counts.pending > 0 && !regressions.length) {
    return {
      conclusion: "neutral",
      settled: false,
      output: {
        title: "Replaying",
        summary: `${counts.pending} of ${replays.length} regression replays are still running.`
      }
    };
  }

  const detail = replayReport(input);
  if (regressions.length) {
    return {
      conclusion: "failure",
      settled: true,
      output: {
        title: `${regressions.length} regression${regressions.length === 1 ? "" : "s"}`,
        summary: `${regressions.length} previously fixed finding${regressions.length === 1 ? "" : "s"} reproduced on this pull request's preview deployment.`,
        text: detail
      }
    };
  }
  if (input.coverage === "not_covered") {
    return {
      conclusion: "neutral",
      settled: true,
      output: {
        title: "Not covered",
        summary: "No application route can reach this diff, so the gate exercised nothing and cannot report a pass.",
        text: detail
      }
    };
  }
  // Terminal, and never a pass. The gate derives the preview deployment from the deployment's
  // template, so an unconfigured template means nothing was verified at all -- the run must say
  // so and point at the one setting that fixes it, rather than reporting a green check nobody
  // asked a question of.
  if (!input.previewUrl) {
    return {
      conclusion: "neutral",
      settled: true,
      output: {
        title: "No preview",
        summary: input.previewUrlTemplate
          ? "No preview deployment was supplied, so nothing could be replayed."
          : "No preview URL template is configured, so the gate could not determine this pull request's " +
            "preview deployment and nothing was replayed. Set the pull request preview URL in Settings.",
        text: detail
      }
    };
  }
  const executionFailures = failedPrGateReplays(replays);
  if (executionFailures.length) {
    return {
      conclusion: "neutral",
      settled: true,
      output: {
        title: "Replay execution blocked",
        summary: `${executionFailures.length} selected replay${executionFailures.length === 1 ? "" : "s"} could not run; ` +
          `this is an execution failure, not a product verdict. ${[...new Set(executionFailures.map(replay => replay.reason))].slice(0, 2).join(" ")}`,
        text: detail
      }
    };
  }
  // A warning says a route or a finding may be missing
  // from the selection altogether, so the counts below it are drawn from a short list.
  if (input.warnings.length) {
    return {
      conclusion: "neutral",
      settled: true,
      output: {
        title: "Incomplete evidence",
        summary: `${input.warnings.length} route-analysis limitation${input.warnings.length === 1 ? "" : "s"} may have excluded routes or findings from selection. These are analysis warnings, not discovered product bugs.`,
        text: detail
      }
    };
  }
  // The cap cut into the findings that could have blocked this merge, so the gate did not do the
  // job it was asked to do and must not report a pass. Terminal, and ahead of the unresolved
  // counts because this is a decision the gate made rather than a verdict it failed to get.
  //
  // A skipped finding that was `open` or `in_progress` is deliberately not counted here: it could
  // only have come back `reproduced`, which never blocks, so leaving it out changes no verdict.
  // Only `fixed` is load-bearing, and a run that skipped one can never conclude success.
  const skippedFixed = replays.filter(
    (replay) => replay.outcome === "skipped" && replay.selectedStatus === "fixed"
  ).length;
  if (skippedFixed > 0) {
    return {
      conclusion: "neutral",
      settled: true,
      output: {
        title: "Replay cap reached",
        summary: `${skippedFixed} previously fixed finding${skippedFixed === 1 ? "" : "s"} on the impacted ` +
          `route${input.impactedRouteCount === 1 ? "" : "s"} ${skippedFixed === 1 ? "was" : "were"} not ` +
          `replayed because this run reached its ${PR_GATE_MAX_REPLAYS}-replay cap, so the gate cannot ` +
          `report a pass on ${skippedFixed === 1 ? "it" : "them"}.`,
        text: detail
      }
    };
  }
  const unresolved = counts.uncovered + counts.blocked + counts.inconclusive;
  if (unresolved > 0) {
    return {
      conclusion: "neutral",
      settled: true,
      output: {
        title: "Incomplete coverage",
        summary: `${unresolved} of ${replays.length} selected finding${replays.length === 1 ? "" : "s"} produced no replay verdict, so the gate cannot report a pass.`,
        text: detail
      }
    };
  }
  if (input.unexercisableChanges.length) {
    return {
      conclusion: "neutral",
      settled: true,
      output: {
        title: "Partly covered",
        summary: `${input.unexercisableChanges.length} changed file${input.unexercisableChanges.length === 1 ? "" : "s"} no route can reach, so the gate cannot report a pass.`,
        text: detail
      }
    };
  }
  // Every replay that ran came back clean, and the cap -- if it fell at all -- fell only on
  // findings that could not have regressed. That is a pass the gate is entitled to report, and the
  // summary still names what it left alone rather than letting the count speak for the whole route.
  const replayedCount = replays.length - counts.skipped;
  return {
    conclusion: "success",
    settled: true,
    output: {
      title: "No regressions",
      summary: replayedCount
        ? passSummary(replayedCount, counts.reproduced, counts.skipped)
        : `No known finding lives on the ${input.impactedRouteCount} impacted route${input.impactedRouteCount === 1 ? "" : "s"}, so there was nothing to regress.`,
      text: detail
    }
  };
}

/**
 * A finding that was already open and still reproduces is not a regression: this pull request
 * did not cause it, and failing on it would redden every pull request that touches the route
 * until somebody fixes the bug. It is still something the gate saw, so the pass says so rather
 * than reporting a number of replays and letting a reader assume they all came back clean.
 */
function passSummary(replayCount: number, reproducedCount: number, skippedCount: number) {
  const replayed = `${replayCount} known finding${replayCount === 1 ? "" : "s"} on the impacted routes ${replayCount === 1 ? "was" : "were"} replayed`;
  const body = reproducedCount
    ? `${replayed}: none regressed, and ${reproducedCount} still reproduced and ${reproducedCount === 1 ? "was" : "were"} already open before this pull request.`
    : `${replayed} and none of them reproduced.`;
  // Named even on a pass. The cap only ever skipped findings that were already open, which could
  // not have regressed and so cannot change this verdict -- but a reader comparing the count here
  // against the route would otherwise be left to guess what happened to the rest.
  if (!skippedCount) return body;
  return `${body} ${skippedCount} already-open finding${skippedCount === 1 ? "" : "s"} on those ` +
    `route${skippedCount === 1 ? "" : "s"} ${skippedCount === 1 ? "was" : "were"} past the ` +
    `${PR_GATE_MAX_REPLAYS}-replay cap and could not have regressed.`;
}

/**
 * Reads the run's replays and decides its conclusion. Returns `settled: false` while any replay
 * is still running, so a caller can invoke this on every finishing replay and only the last one
 * completes the check.
 */
export async function evaluatePrGateRun(env: BugsprayBindings, prRun: PrRun): Promise<PrGateConclusion> {
  const replays = await listPrGateReplays(env, prRun.id);
  const uncoveredChanges = prRun.impact?.uncoveredChanges || [];
  // Recomputed from configuration on every evaluation rather than stored with the run, so the
  // reason a run could not conclude is always the reason that holds now.
  const gateWarnings = await prGateApplicationHost(env) ? [] : [
    "No application URL is configured, so findings could not be limited to the host this pull " +
    "request deploys, and findings from an unrelated deployment may have been replayed."
  ];
  return decidePrGateConclusion({
    coverage: prRun.impact?.coverage || "not_covered",
    previewUrl: prRun.previewUrl,
    previewUrlTemplate: await prGatePreviewUrlTemplate(env),
    impactedRouteCount: prRun.impact?.impactedRoutes.length || 0,
    unexercisableChanges: uncoveredChanges
      .filter((change) => prGateChangeIsUnexercisable(change.classification))
      .map((change) => change.file),
    warnings: [...(prRun.impact?.warnings || []), ...gateWarnings],
    replays
  });
}

/**
 * Completes the run when every replay has reported. Safe to call repeatedly and from any
 * finishing replay: a run that is no longer running, or that still has replays in flight, is
 * left alone.
 */
export async function settlePrGateRun(
  env: BugsprayBindings,
  connection: PrGateConnection,
  prRun: PrRun,
  onSettled?: (settled: PrRun, conclusion: PrGateConclusion) => Promise<void>
): Promise<PrRun> {
  if (prRun.status !== "running") return prRun;
  const decision = await evaluatePrGateRun(env, prRun);
  if (!decision.settled) return prRun;
  await recordPrGateReplayOutcomes(env, prRun.id, await listPrGateReplays(env, prRun.id));
  const completed = await completePrGateRun(env, connection, prRun, {
    conclusion: decision.conclusion,
    output: decision.output
  });
  const refreshed = (await getPrRun(env, prRun.id)) || completed;
  if (onSettled) await onSettled(refreshed, decision);
  return refreshed;
}

/**
 * Writes down what each replay concluded, as the run concludes on it.
 *
 * A replay still in flight is left alone: a run that settles on a regression does not wait for
 * the rest, and those replays keep reporting live until they finish. Everything the conclusion
 * was drawn from is fixed here, so the run page and the pull request comment keep agreeing with
 * the check run after the repro runs behind them are cleaned up.
 */
async function recordPrGateReplayOutcomes(env: BugsprayBindings, prRunId: string, replays: PrRunReplay[]) {
  for (const replay of replays) {
    if (replay.outcome === "pending") continue;
    await run(
      env.DB,
      "UPDATE pr_run_replays SET outcome = ?, reason = COALESCE(reason, ?) WHERE pr_run_id = ? AND finding_id = ? AND outcome IS NULL",
      [replay.outcome, replay.reason, prRunId, replay.findingId]
    );
  }
}

/**
 * How long a gate run may stay open. Generous on purpose: a replay queues behind the runner
 * concurrency limit, and cutting a run short is a false answer where waiting is only a slow one.
 */
export const PR_GATE_RUN_TIMEOUT_MS = 6 * 60 * 60 * 1000;

const PR_GATE_TIMEOUT_REASON = "The gate timed out before this replay reported a result.";

/**
 * Brings every gate run that stopped moving to a terminal conclusion.
 *
 * The gate publishes a required check, and a required check left in progress blocks the merge
 * indefinitely while looking exactly like one still working. Nothing else closes that gap: a run
 * concludes from its last replay's callback, so a callback that never arrives -- a container that
 * died, a worker restarted between recording the result and settling on it -- leaves the run open
 * for good.
 *
 * Two passes, because the two failures are different. A run whose replays have all reported is
 * simply settled on what is already recorded. A run that has outlived its timeout is concluded
 * whatever state it is in, with the replays still outstanding recorded as not run.
 */
export async function sweepPrGateRuns(
  env: BugsprayBindings,
  connection: PrGateConnection,
  options: { now?: Date; onSettled?: (settled: PrRun, conclusion: PrGateConclusion) => Promise<void> } = {}
): Promise<PrRun[]> {
  const deadline = (options.now || new Date()).getTime() - PR_GATE_RUN_TIMEOUT_MS;
  const rows = await all<{ id: string; preview_wait_started_at: string | null }>(
    env.DB,
    "SELECT id, preview_wait_started_at FROM pr_runs WHERE status IN ('queued', 'running') ORDER BY created_at LIMIT 100"
  );
  const swept: PrRun[] = [];
  for (const row of rows) {
    const prRun = await getPrRun(env, String(row.id));
    if (!prRun) continue;
    // Only once the impact analysis has been recorded is there a selection to conclude on.
    // Before that the run is waiting for its analysis container, not stuck, and settling it
    // would conclude every freshly triggered run as reaching no route. The timeout below is
    // what catches a container that never reports at all.
    // A run holding its replays for the preview has an impact but has not started a replay yet,
    // so settling it now would conclude on an empty selection.
    const settled = prRun.impact && prRun.status === "running" && !row.preview_wait_started_at
      ? await settlePrGateRun(env, connection, prRun, options.onSettled)
      : prRun;
    if (settled.status !== "queued" && settled.status !== "running") {
      swept.push(settled);
      continue;
    }
    if (Date.parse(settled.createdAt) > deadline) continue;
    swept.push(await timeOutPrGateRun(env, connection, settled, options.onSettled));
  }
  return swept;
}

async function timeOutPrGateRun(
  env: BugsprayBindings,
  connection: PrGateConnection,
  prRun: PrRun,
  onSettled?: (settled: PrRun, conclusion: PrGateConclusion) => Promise<void>
): Promise<PrRun> {
  const replays = await listPrGateReplays(env, prRun.id);
  await recordPrGateReplayOutcomes(env, prRun.id, replays);
  for (const replay of replays) {
    if (replay.outcome !== "pending") continue;
    await run(
      env.DB,
      `UPDATE pr_run_replays
          SET selection = CASE WHEN selection = 'pending' THEN 'blocked' ELSE selection END,
              outcome = 'blocked',
              reason = COALESCE(reason, ?)
        WHERE pr_run_id = ? AND finding_id = ?`,
      [PR_GATE_TIMEOUT_REASON, prRun.id, replay.findingId]
    );
  }
  // A regression the gate did observe is still a regression. Timing out reports the absence of
  // an answer; it does not withdraw one the gate already has.
  const decision = await evaluatePrGateRun(env, (await getPrRun(env, prRun.id)) || prRun);
  const hours = Math.round(PR_GATE_RUN_TIMEOUT_MS / (60 * 60 * 1000));
  const timedOut = decision.conclusion !== "failure";
  const completed = await completePrGateRun(env, connection, prRun, {
    conclusion: timedOut ? "timed_out" : decision.conclusion,
    output: timedOut
      ? {
        title: "Timed out",
        summary: `The pull request quality gate did not finish within ${hours} hours, so it has no verdict to report.`,
        text: decision.output.text
      }
      : decision.output,
    error: timedOut ? `The gate run did not conclude within ${hours} hours.` : null
  });
  const refreshed = (await getPrRun(env, prRun.id)) || completed;
  if (onSettled) await onSettled(refreshed, decision);
  return refreshed;
}

/** The gate run a finishing repro run belongs to, or null when it was not a gate replay. */
export async function prGateRunForReproRun(env: BugsprayBindings, reproRunId: string): Promise<PrRun | null> {
  const row = await first<{ pr_run_id: string }>(
    env.DB,
    "SELECT pr_run_id FROM pr_run_replays WHERE repro_run_id = ?",
    [reproRunId]
  );
  return row ? getPrRun(env, String(row.pr_run_id)) : null;
}

/** A gate run with its replay selection, which is how the API and the run page present one. */
export async function getPrRunDetail(env: BugsprayBindings, id: string): Promise<PrRunDetail | null> {
  const prRun = await getPrRun(env, id);
  return prRun ? { ...prRun, replays: await listPrGateReplays(env, prRun.id) } : null;
}

function countOutcomes(replays: PrRunReplay[]) {
  const counts: Record<PrRunReplayOutcome, number> = {
    regressed: 0,
    reproduced: 0,
    not_reproduced: 0,
    inconclusive: 0,
    uncovered: 0,
    blocked: 0,
    skipped: 0,
    pending: 0
  };
  for (const replay of replays) counts[replay.outcome] += 1;
  return counts;
}

/** Markdown detail shared by the check run body and the advisory comment. */
export function replayReport(input: PrGateConclusionInput): string {
  const lines: string[] = [];
  lines.push(`Coverage: **${input.coverage.replace("_", " ")}** across ${input.impactedRouteCount} impacted route${input.impactedRouteCount === 1 ? "" : "s"}.`);
  if (!input.replays.length) {
    lines.push("", "No known finding lives on the impacted routes, so no regression replay was selected.");
  } else {
    lines.push("", "| Finding | Route | Status when selected | Replay |", "| --- | --- | --- | --- |");
    for (const replay of input.replays) {
      // The cap is explained once below; repeating its reason on hundreds of skipped rows
      // can exceed GitHub's check-output limit and hide the execution failures altogether.
      const reason = replay.reason && replay.outcome !== "skipped" ? `: ${escapeCell(replay.reason)}` : "";
      lines.push(`| ${escapeCell(replay.findingTitle)} | \`${escapeCell(replay.routePath)}\` | ${replay.selectedStatus} | ${prRunReplayOutcomeLabel(replay.outcome)}${reason} |`);
    }
  }
  const skipped = input.replays.filter((replay) => replay.outcome === "skipped");
  if (skipped.length) {
    lines.push(
      "",
      `${skipped.length} finding${skipped.length === 1 ? "" : "s"} above ${skipped.length === 1 ? "is" : "are"} ` +
      `past this run's ${PR_GATE_MAX_REPLAYS}-replay cap and ${skipped.length === 1 ? "was" : "were"} not ` +
      "replayed. Findings that were fixed when the gate selected them are replayed first, because only " +
      "those can regress."
    );
  }
  if (input.unexercisableChanges.length) {
    lines.push("", "Changed files no route can reach:", ...input.unexercisableChanges.map((file) => `- \`${escapeCell(file)}\``));
  }
  if (input.warnings.length) {
    lines.push("", "The gate could not resolve:", ...input.warnings.map((warning) => `- ${escapeCell(warning)}`));
  }
  return lines.join("\n");
}

function escapeCell(value: string) {
  return value.replaceAll("|", "\\|").replaceAll("\n", " ");
}
