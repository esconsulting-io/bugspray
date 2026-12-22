import { registerFindingPrReviewRoutes } from "./finding-pr-review.js";
import { githubUserReview } from "./github-user-review.js";
import { registerFindingPrMergeRoute } from "./finding-pr-merge.js";
import { linkedPullRequestReadiness } from "./merge-risk-merge.js";
import { registerApiMiddleware } from "./api-middleware.js";
import { resumeSchema, resumeStatement } from "./preflight-drift.js";
import { suitePlanReportSource } from "./suite-plan-runtime.js";
import {
  acquireDiscoveryContextLease,
  cleanupDiscoveryAuthState,
  persistDiscoveryAuthState,
  releaseDiscoveryContextLease,
  renewDiscoveryContextLease,
  type DiscoveryContextLease
} from "./discovery-auth-state.js";
import { createSlackFindingActions } from "./slack-finding-actions.js";
import { registerSlackRoutes } from "./slack-action-route.js";
import { createSlackAgentRelay, type SlackAgentDelivery } from "./slack-agent-relay.js";
import { confirmSuitePreflight } from "./registered-preflight.js";
import { createD1SuiteRegistryStore } from "./suite-registry-d1.js";
import { registerPrSuiteReportRoute } from "./pr-suite-report.js";
import { suitePlanJsonParser } from "./suite-plan-body.js";
import { SUITE_PLAN_MAX_BYTES } from "../../shared/suite-plan-bridge.js";
import { registerSuitePlanRoutes, dispatchSuitePlanRoute, suitePlanRoutePattern } from "./suite-plan-routes.js";
import { registerSuitePlanningRoute, planningRouteInput } from "./suite-planning-routes.js";
import { canManageSuiteDiscovery, registerSuiteDiscoveryRoutes } from "./suite-discovery-routes.js";
import { createMergeRiskSettings, registerMergeRiskSettingsRoutes } from "./merge-risk-settings.js";
import { registerInventoryReadRoute } from "./suite-inventory-routes.js";
import { workerCandidateInventoryImports, workerSuiteDiscovery, workerSuitePlanningCoordinator, workerSuitePlanRuntime } from "./suite-inventory-provider.js";
import { catalogVideoJsonParser, catalogVideoPartParser } from "./catalog-video-body.js";
import {
  AGENT_FEEDBACK_RECENT_LIMIT,
  isTenantRole,
  MCP_ACTIVITY_RECENT_LIMIT,
  MCP_SETTABLE_FINDING_STATUSES,
  RUNNER_TOKEN_TTL_SECONDS
} from "../../shared/types.js";
import type {
  AdminMetrics,
  Artifact,
  ArtifactKind,
  AuthProfile,
  AuthProfileStatus,
  ConsoleLogEntry,
  Finding,
  FindingActivityActor,
  FindingDetail,
  FindingStatusDetail,
  FindingStatus,
  GitHubIssueLink,
  GitHubPullRequestStatus,
  GitHubRepository,
  IngestionOutcome,
  IngestionMetrics,
  IngestionStats,
  LinearIssueLink,
  NetworkLogEntry,
  PrRun,
  ReproOutcome,
  ReproRun,
  ReproRunStatus,
  ServiceToken,
  ServiceTokenScope,
  Settings,
  TenantRole
} from "../../shared/types.js";
import { DESCRIPTION_SECTION_LABELS } from "../../shared/descriptions.js";
import { reproInputGuidance } from "../../shared/repro-inputs.js";
import { createSlackRetests } from "./slack-retests.js";
import { enforceCanonicalReproPause } from "./validation.js";
import { findingPath, parseFindingPublicNumber } from "../../shared/findings.js";
import { issueDescription } from "../../shared/issues.js";
import { findingSeverityScoreLabel } from "../../shared/severity.js";
import {
  parseReproStepTimingArtifact,
  shouldRetainReproVideo
} from "../../shared/video.js";
import express from "express";
import multer from "multer";
import path from "node:path";
import { artifactDownloadTarget, createAccessControl, requestHasReadAccess } from "./access.js";
import { runAutomaticIssueWorkflow } from "./automatic-issues.js";
import {
  asAgentFeedback,
  asIngestionEvent,
  asMcpActivity,
  summarizeIngestionOutcomeRows
} from "./activity-row.js";
import { asFinding, findingStatusDetail } from "./finding-row.js";
import { asNextOpenFinding, NEXT_OPEN_FINDING_SQL } from "./finding-navigation.js";
import * as workerSettings from "./settings.js";
import {
  asFindingActivity,
  findingActivityActor,
  findingActivityActorValues,
  findingActivityValues,
  findingStatusAfterCanonicalRepro,
  identityDisplayName,
  type FindingActivityInput,
  parseFindingAssigneeEmail,
  parseFindingComment,
  reproActivityActor,
  requireAssignableMember,
  requireExpectedFindingAssignee,
  requireExpectedFindingStatus
} from "./finding-activity.js";
import { findingSeveritySqlFilter } from "./finding-severity-filter.js";
import { asTenantMember } from "./tenant-row.js";
import { optimisticFindingUpdateGuard, parseFindingFieldUpdates } from "./finding-update.js";
import { auditStatement } from "./audit-events.js";
import { registerMcpOAuthRoutes } from "./mcp-oauth.js";
import { registerMcpGatewayTenantRoutes } from "./mcp-gateway.js";
import {
  createCloudflareAccessVerifier,
  TenantMembershipRequiredError,
  type AccessIdentity,
  type AccessJwtVerifier
} from "./cloudflare-access.js";
import {
  all,
  type BugsprayBindings,
  decryptJson,
  encryptJson,
  first,
  hashToken,
  run,
  type RunnerQueueMessage,
  runnerQueueState,
  runnerTokenExpiration,
  makeRunnerToken,
  runnerJobSharesProfile,
  wakeQueuedRunnerJobs,
  type SqlValue,
  statement,
  validateDataKey
} from "./cloudflare-storage.js";
import {
  FINDING_LIST_COLUMNS,
  FINDING_SEARCH_EXACT_MATCH_SQL,
  FINDING_SEARCH_MATCH_SQL,
  findingSearchPatterns,
  makeId,
  nowIso,
  parseJson
} from "./utils.js";
import {
  HttpError,
  badRequest,
  enforceReproScriptPreflight,
  parseAgentFeedback,
  parseAgentFeedbackUpdate,
  parseFindingMetadata,
  parseMcpActivity,
  parseReproValidationSteps,
  validateTags
} from "./validation.js";
import {
  forgetSurfaceCoverage, parseSurfaceInput, readSurfaceCoverage, recordSurfaceCoverage,
  surfaceForgetSchema, surfaceReadSchema, type SurfaceScope
} from "./surface-coverage.js";
import {
  createGitHubAppIssue,
  getGitHubInstallation,
  getGitHubPullRequestStatus,
  githubInstallationUrl,
  hashGitHubState,
  githubAppConfig,
  listGitHubRepositories,
  readGitHubWebhookSecret
} from "./github-app.js";
import { convergeGitHubFindingIssue, githubRepositoryTarget, linkedGitHubIssue, updateGitHubIssueFromFinding,
  type GitHubRepositoryRef } from "./github-app.js";
import {
  GITHUB_WEBHOOK_BODY_LIMIT,
  GITHUB_WEBHOOK_PATH,
  readGitHubWebhookHeaders
} from "./github-webhook.js";
import { completePrGateRun, getPrRun, readPrGateConnection, receiveGitHubWebhook } from "./pr-gate.js";
import {
  getPrRunDetail,
  parsePrGateImpact,
  parsePrGatePreviewUrl,
  PR_GATE_PREVIEW_POLL_SECONDS,
  PR_GATE_PREVIEW_WAIT_MS,
  prGatePreviewIsLive,
  prGatePreviewUrlTemplate,
  prGateRunForReproRun,
  prGateSelectionNeedsPreview,
  renderPrGatePreviewUrl,
  settlePrGateRun,
  startPrGateReplays,
  sweepPrGateRuns
} from "./pr-gate-replay.js";
import { publishPrGateComment } from "./pr-gate-comment.js";
import {
  DEFAULT_SLACK_API_URL,
  exchangeSlackCode,
  listSlackChannels,
  postFindingToSlack,
  readSlackAppConfig,
  slackAuthorizationUrl
} from "./slack.js";
import { readFixAgentConfig } from "./fix-agent.js";
import {
  configuredLinearTeamId,
  convergeLinearIssueAssignee,
  convergeLinearIssuePriority,
  convergeLinearIssueStatus,
  createLinearFindingIssue,
  linkedLinearIssue,
  linearIssueStatusCompensation,
  linearIssueReference,
  recoverLinearIssueChanges,
  type LinearIssueStatusCompensation,
  restoreLinearIssueStatus,
  updateLinearFindingAssignee,
  updateLinearFindingPriority,
  updateLinearFindingStatus
} from "./linear.js";
import { exchangeLinearCode, linearAuthorizationUrl } from "./linear.js";
import { listLinearTeams, revokeLinearTokens } from "./linear.js";
import { linearAccessToken, linearApiUrl, linearConfig, workerLinearAuthorization } from "./worker-linear.js";
import type { LinearOAuthTokens } from "./linear.js";
import { isMcpActivityDeployment, isSurfaceCoverageEnabled, readTenantDeployment, requestHasTenantHeader } from "./tenant.js";
import type { SlackFindingNotificationKind as WorkerSlackFindingNotificationKind } from "./slack.js";
import { isPlaywrightReadinessTimeout, TRANSIENT_REPRO_RETRY_DELAY_SECONDS } from "./repro-retry.js";
import { reproStepNumbers } from "./repro-script-preflight.js";
import { tenantRoleAllowsRequest } from "./tenant-authorization.js";
import { r2CatalogVideoStorage } from "./catalog-video-storage.js";
import { createD1CatalogStore } from "./catalog-d1.js";
import { createCatalog } from "./catalog.js";
import { registerCatalogRoutes, dispatchCatalog, catalogRoutePattern } from "./catalog-routes.js";
import { createDesignRuleService, designRuleRoutePattern, dispatchDesignRules, registerDesignRuleRoutes } from "./design-rule-routes.js";
import { createBlueprints } from "./blueprints.js";
import { hostedBlueprintDependencies } from "./blueprints-hosted.js";
import { blueprintRoutePattern, dispatchBlueprints, registerBlueprintRoutes } from "./blueprints-routes.js";
import { workerRuleRepositoryAccess } from "./suite-inventory-provider.js";
import {
  authenticateManagedServiceToken,
  serviceTokenScopes
} from "./service-tokens.js";
import {
  brokerRequest,
  readIntegrationBrokerConfig,
  verifyBrokerResult
} from "./integration-broker.js";
import {
  readOperationalHealth,
  requestIdFromHeader,
  requestPathTemplate,
  requestTelemetry,
  writeStructuredError
} from "./observability.js";
import { apiErrorResponse } from "./validation.js";

const MAX_REPRO_TIMEOUT_SECONDS = 600;
const FINDINGS_PAGE_SIZE = 50;
const MAX_DIRECT_UPLOAD_BYTES = 95 * 1024 * 1024;
const UPLOAD_PART_BYTES = 20 * 1024 * 1024;
const RUNNER_TOKEN_TTL_MS = RUNNER_TOKEN_TTL_SECONDS * 1000;
/**
 * How long the container gets to fetch, unpack and scan a repository. Real analyses of snc-spa
 * take 11 to 117 seconds, so this leaves headroom for a cold container, and stays inside the
 * analysis token's lifetime (`ANALYSIS_RUNNER_TOKEN_TTL_SECONDS`) so a job that gives up can still
 * report that it did.
 */
const PR_GATE_ANALYSIS_TIMEOUT_SECONDS = 240;
const DISCOVERY_IDLE_TTL_MS = 15 * 60 * 1000;
const DISCOVERY_HARD_TTL_MS = 2 * 60 * 60 * 1000;
const REPRO_LOG_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_PENDING_DISCOVERY_SESSIONS = 100;
const AUTOMATIC_REAUTH_FAILURE_LIMIT = 3;
const AUTOMATIC_REAUTH_BLOCK_MS = 15 * 60 * 1000;
const STORAGE_STATE_BODY_LIMIT = "6mb";
export const AUTOMATIC_REAUTH_ERROR_PREFIX = "Automatic reauthentication failed: ";
const APPLICATION_UNAVAILABLE_ERROR_PREFIX = "Application unavailable during authentication validation: ";
const VALIDATION_DELIVERY_RETRY_ERROR = "Validation publication delivery must be retried.";
const LINEAR_SETUP_STATE_TTL_MS = 10 * 60 * 1000;
const GITHUB_SETUP_STATE_TTL_MS = 10 * 60 * 1000;
const SLACK_SETUP_STATE_TTL_MS = 10 * 60 * 1000;
const accessVerifiers = new Map<string, AccessJwtVerifier>();
const statuses = new Set<FindingStatus>(["open", "in_progress", "fixed", "dismissed", "duplicate", "needs_review"]);
const outcomes = new Set<ReproOutcome>(["reproduced", "not_reproduced", "inconclusive", "failed_to_run"]);

const uploadRules: Record<
  string,
  { kind: ArtifactKind; maxBytes: number; mimes?: string[]; extensions?: string[]; maxCount: number }
> = {
  video: {
    kind: "video",
    maxBytes: 500 * 1024 * 1024,
    mimes: ["video/webm", "video/mp4"],
    extensions: [".webm", ".mp4"],
    maxCount: 1
  },
  trace: {
    kind: "trace",
    maxBytes: 200 * 1024 * 1024,
    mimes: ["application/zip", "application/x-zip-compressed"],
    extensions: [".zip"],
    maxCount: 1
  },
  screenshot: {
    kind: "screenshot",
    maxBytes: 25 * 1024 * 1024,
    mimes: ["image/png", "image/jpeg", "image/webp"],
    maxCount: 20
  },
  consoleLog: {
    kind: "console_log",
    maxBytes: 25 * 1024 * 1024,
    mimes: ["application/json", "text/json", "text/plain"],
    maxCount: 1
  },
  networkLog: {
    kind: "network_log",
    maxBytes: 25 * 1024 * 1024,
    mimes: ["application/json", "text/json", "text/plain"],
    maxCount: 1
  },
  reproScript: {
    kind: "repro_script",
    maxBytes: 2 * 1024 * 1024,
    extensions: [".ts", ".js", ".mjs"],
    maxCount: 1
  }
};

type StoredUpload = {
  field: string;
  filename: string;
  mimeType: string | null;
  sizeBytes: number;
  objectKey: string;
  stagedId?: string;
};

export type DiscoveryContainerControl = {
  request: (sessionId: string, pathname: string, init?: RequestInit) => Promise<Response>;
  stop: (sessionId: string) => Promise<void>;
};

export type DiscoveryContainerEvent =
  | "started"
  | "stopped"
  | "error"
  | "transport_error"
  | "recovery_started"
  | "recovery_succeeded"
  | "recovery_failed";


function routeParam(value: string | string[]) {
  if (typeof value !== "string" || !value) throw badRequest("Route parameter is required.");
  return value;
}

function sanitizeFilename(filename: string) {
  const base = path.basename(filename).replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^\.+/, "");
  return base || "artifact";
}

function requiredHttpUrl(value: unknown, field: string) {
  if (typeof value !== "string" || !value.trim()) throw badRequest(`${field} is required.`);
  const trimmed = value.trim();
  if (!URL.canParse(trimmed)) throw badRequest(`${field} must be an absolute http or https URL.`);
  const url = new URL(trimmed);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw badRequest(`${field} must be an absolute http or https URL without credentials.`);
  }
  return trimmed;
}

export function parseAutomaticReauthOrigins(value: unknown) {
  if (!Array.isArray(value) || value.length > 5) {
    throw badRequest("allowedOrigins must be an array of at most 5 HTTPS origins.");
  }
  const origins = value.map((candidate) => {
    if (typeof candidate !== "string" || !URL.canParse(candidate)) {
      throw badRequest("allowedOrigins must contain absolute HTTPS origins.");
    }
    const url = new URL(candidate);
    if (url.protocol !== "https:" || url.username || url.password || url.origin !== candidate.replace(/\/$/, "")) {
      throw badRequest("allowedOrigins must contain HTTPS origins without paths or credentials.");
    }
    return url.origin;
  });
  return [...new Set(origins)];
}

const PREVIEW_ORIGIN_PATTERN_LIMIT = 5;
const PREVIEW_ORIGIN_SUFFIX_LABEL_MINIMUM = 2;
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const DNS_TOP_LEVEL_LABEL = /^[a-z]{2,63}$/;
/**
 * A per-pull-request preview host's leading label: `pr-` then digits, anchored.
 *
 * This is deliberately the same shape the API enforces in `isPreviewOriginSubdomain`
 * (api PR #5268, `/^pr-\d+$/`). The two repositories have to agree on blast radius: the API
 * exempts exactly these hosts from its tenant/origin veto, so these are exactly the hosts that
 * carry no tenant identity and are therefore safe to point an authenticated session at. A looser
 * `pr-*` would cover a real tenant slugged `pr-something` on both sides at once.
 */
const PREVIEW_ORIGIN_LABEL = /^pr-\d{1,10}$/;
const PREVIEW_ORIGIN_WILDCARD_LABEL = "pr-*";
const PREVIEW_ORIGIN_PATTERN_HELP =
  "previewOriginPatterns must contain HTTPS per-pull-request preview origins such as " +
  `https://${PREVIEW_ORIGIN_WILDCARD_LABEL}.next.syncly-dev.net or https://pr-1234.next.syncly-dev.net. ` +
  `The leading label must be pr- followed by digits, or ${PREVIEW_ORIGIN_WILDCARD_LABEL} standing for ` +
  "one or more digits, over at least two further labels. Ports, paths, and credentials are not allowed.";

function previewOriginPatternHost(pattern: string) {
  return pattern.slice("https://".length);
}

/**
 * Parses one operator-configured preview origin pattern.
 *
 * A pattern names per-pull-request preview builds or it names nothing at all. The leading label is
 * required to be a preview label — `pr-` followed by digits, or the `pr-*` wildcard standing for
 * those digits — and the wildcard can appear nowhere else. That is what makes the dangerous hosts
 * *inexpressible* rather than merely unmatched:
 *
 * - `https://auth.syncly-dev.net`, the identity provider that holds the durable session cookie,
 *   has the leading label `auth`, so no pattern can name it, exactly or by wildcard.
 * - Every real tenant application (`acme`, `lumon`, `syncly`, `devcorpx10`, …) is named by its
 *   tenant slug, which is never `pr-<digits>`, so enabling preview sweeps never authorises
 *   pointing an authenticated session at a customer's app.
 * - There is no bare `*.` label form left, so no pattern can span a registrable domain or a
 *   public suffix — including multi-part ones such as `co.uk`, which a label count cannot see.
 *
 * The wildcard widens a pattern only across pull-request numbers on one suffix the operator wrote
 * out in full, so the worst a pattern can reach is the set of preview builds of that suffix.
 */
export function parsePreviewOriginPattern(value: unknown) {
  if (typeof value !== "string" || !value.trim()) throw badRequest(PREVIEW_ORIGIN_PATTERN_HELP);
  const pattern = value.trim().toLowerCase();
  if (!pattern.startsWith("https://")) throw badRequest(PREVIEW_ORIGIN_PATTERN_HELP);
  const host = previewOriginPatternHost(pattern);
  if (!host || host.length > 253) throw badRequest(PREVIEW_ORIGIN_PATTERN_HELP);
  const [label, ...suffixLabels] = host.split(".");
  if (label !== PREVIEW_ORIGIN_WILDCARD_LABEL && !PREVIEW_ORIGIN_LABEL.test(label)) {
    throw badRequest(PREVIEW_ORIGIN_PATTERN_HELP);
  }
  if (suffixLabels.length < PREVIEW_ORIGIN_SUFFIX_LABEL_MINIMUM) throw badRequest(PREVIEW_ORIGIN_PATTERN_HELP);
  if (!suffixLabels.every((suffixLabel) => DNS_LABEL.test(suffixLabel))) {
    throw badRequest(PREVIEW_ORIGIN_PATTERN_HELP);
  }
  if (!DNS_TOP_LEVEL_LABEL.test(suffixLabels[suffixLabels.length - 1])) {
    throw badRequest(PREVIEW_ORIGIN_PATTERN_HELP);
  }
  return pattern;
}

export function parsePreviewOriginPatterns(value: unknown) {
  if (!Array.isArray(value) || value.length > PREVIEW_ORIGIN_PATTERN_LIMIT) {
    throw badRequest(`previewOriginPatterns must be an array of at most ${PREVIEW_ORIGIN_PATTERN_LIMIT} origin patterns.`);
  }
  return [...new Set(value.map(parsePreviewOriginPattern))];
}

/** Reads stored patterns, treating anything unparseable as "no override permitted". */
function readPreviewOriginPatterns(profile: Record<string, unknown>) {
  try {
    return parsePreviewOriginPatterns(parseJson(profile.preview_origin_patterns, []));
  } catch {
    return [];
  }
}

/**
 * Whether one candidate origin is a preview host the configured patterns name.
 *
 * The candidate's own leading label is re-checked against {@link PREVIEW_ORIGIN_LABEL} before any
 * pattern is consulted, so "allowed implies per-pull-request preview host" holds on this side too
 * and does not rest on the parser having been the only way patterns were stored.
 */
export function previewOriginAllowed(origin: string, patterns: string[]) {
  if (!patterns.length || !URL.canParse(origin)) return false;
  const url = new URL(origin);
  if (url.protocol !== "https:" || url.port || url.username || url.password || url.origin !== origin) return false;
  const [label, ...suffixLabels] = url.hostname.split(".");
  if (!PREVIEW_ORIGIN_LABEL.test(label) || suffixLabels.length < PREVIEW_ORIGIN_SUFFIX_LABEL_MINIMUM) return false;
  const wildcardHost = `${PREVIEW_ORIGIN_WILDCARD_LABEL}.${suffixLabels.join(".")}`;
  return patterns.some((pattern) => {
    const host = previewOriginPatternHost(pattern);
    return host === url.hostname || host === wildcardHost;
  });
}

function parseAutomaticReauthCredentials(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw badRequest("Automatic reauthentication credentials are required.");
  }
  const input = value as Record<string, unknown>;
  const username = typeof input.username === "string" ? input.username.trim() : "";
  const password = typeof input.password === "string" ? input.password : "";
  if (!username || username.length > 320 || /[\u0000-\u001f\u007f]/.test(username)) {
    throw badRequest("username must be a non-empty string of 320 characters or fewer.");
  }
  if (!password || password.length > 2_048 || /[\u0000\u000a\u000d]/.test(password)) {
    throw badRequest("password must be a non-empty string of 2048 characters or fewer without line breaks.");
  }
  return { username, password };
}

function asAuthProfile(row: Record<string, unknown>): AuthProfile {
  return {
    id: String(row.id),
    name: String(row.name),
    loginUrl: String(row.login_url),
    verifyUrl: String(row.verify_url),
    status: String(row.status) as AuthProfileStatus,
    automaticReauthConfigured: Boolean(row.automatic_reauth_credentials),
    automaticReauthOrigins: parseJson(row.automatic_reauth_origins, []),
    automaticReauthBlockedUntil: row.reauth_blocked_until && String(row.reauth_blocked_until) > nowIso()
      ? String(row.reauth_blocked_until)
      : null,
    previewOriginPatterns: readPreviewOriginPatterns(row),
    activeFindingCount: Number(row.active_finding_count || 0),
    lastValidatedAt: row.last_validated_at ? String(row.last_validated_at) : null,
    error: row.error ? String(row.error) : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at)
  };
}

function asArtifact(row: Record<string, unknown>): Artifact {
  const id = String(row.id);
  return {
    id,
    findingId: row.finding_id ? String(row.finding_id) : null,
    reproRunId: row.repro_run_id ? String(row.repro_run_id) : null,
    kind: String(row.kind) as ArtifactKind,
    filename: String(row.filename),
    mimeType: row.mime_type ? String(row.mime_type) : null,
    sizeBytes: Number(row.size_bytes),
    storagePath: String(row.object_key || row.storage_path || ""),
    createdAt: String(row.created_at),
    url: `/api/artifacts/${id}`
  };
}

function asReproRun(row: Record<string, unknown>): ReproRun {
  const runnerStatus = String(row.runner_status) as ReproRunStatus;
  return {
    id: String(row.id),
    findingId: String(row.finding_id),
    queuedAt: String(row.queued_at || row.started_at),
    startedAt: row.runner_started_at ? String(row.runner_started_at) : null,
    finishedAt: row.finished_at ? String(row.finished_at) : null,
    outcome: row.outcome ? String(row.outcome) as ReproOutcome : null,
    runnerStatus,
    retryAt: row.retry_at ? String(row.retry_at) : null,
    queuePosition: null,
    activeWorkers: null,
    workerCapacity: null,
    summary: row.summary ? String(row.summary) : null,
    exitCode: row.exit_code === null || row.exit_code === undefined ? null : Number(row.exit_code),
    error: row.error ? String(row.error) : null,
    createdArtifacts: parseJson<string[]>(row.created_artifacts, []),
    reproScriptArtifactId: row.repro_script_artifact_id ? String(row.repro_script_artifact_id) : null,
    validationAttempt: row.validation_attempt === null || row.validation_attempt === undefined
      ? null
      : Number(row.validation_attempt),
    validationPurpose: row.validation_purpose
      ? String(row.validation_purpose) as ReproRun["validationPurpose"]
      : null,
    validationExpectedOutcome: row.validation_expected_outcome
      ? String(row.validation_expected_outcome) as ReproRun["validationExpectedOutcome"]
      : null,
    platformRetry: Number(row.platform_retry || 0),
    verificationPullRequestUrl: row.verification_pull_request_url
      ? String(row.verification_pull_request_url)
      : null,
    verificationCommitSha: row.verification_commit_sha ? String(row.verification_commit_sha) : null,
    verificationTargetUrl: row.verification_target_url ? String(row.verification_target_url) : null
  };
}

export async function backfillHistoricalReproMedia(
  env: Pick<BugsprayBindings, "ARTIFACTS" | "DB">,
  completedAt = new Date().toISOString()
) {
  const settings = await first(env.DB, "SELECT repro_media_backfilled_at FROM settings WHERE id = 1");
  if (!settings) throw new Error("Bugspray settings are missing.");
  if (settings.repro_media_backfilled_at) return null;

  const rows = await all(env.DB, `SELECT repro_runs.*,
      EXISTS (SELECT 1 FROM artifacts
        WHERE repro_run_id = repro_runs.id AND kind = 'video' AND size_bytes > 0) AS has_video
    FROM repro_runs
    WHERE finished_at IS NOT NULL
      AND EXISTS (SELECT 1 FROM artifacts
        WHERE repro_run_id = repro_runs.id AND kind IN ('video', 'screenshot'))
    ORDER BY finding_id, finished_at, started_at, id`);
  const previousVideos = new Map<string, ReproRun>();
  let deletedArtifacts = 0;

  for (const row of rows) {
    const current = asReproRun(row);
    const previousVideo = previousVideos.get(current.findingId) || null;
    if (shouldRetainReproVideo(current, previousVideo)) {
      if (Number(row.has_video)) previousVideos.set(current.findingId, current);
      continue;
    }

    const artifacts = await all(env.DB,
      "SELECT id, kind, object_key FROM artifacts WHERE repro_run_id = ? ORDER BY created_at, id",
      [current.id]
    );
    const media = artifacts.filter((artifact) => artifact.kind === "video" || artifact.kind === "screenshot");
    const objectKeys = media.flatMap((artifact) => artifact.object_key ? [String(artifact.object_key)] : []);
    if (objectKeys.length) await env.ARTIFACTS.delete(objectKeys);
    await env.DB.batch([
      statement(env.DB, "DELETE FROM artifacts WHERE repro_run_id = ? AND kind IN ('video', 'screenshot')", [current.id]),
      statement(env.DB, "UPDATE repro_runs SET created_artifacts = ? WHERE id = ?", [
        JSON.stringify(artifacts
          .filter((artifact) => artifact.kind !== "video" && artifact.kind !== "screenshot")
          .map((artifact) => String(artifact.id))),
        current.id
      ])
    ]);
    deletedArtifacts += media.length;
  }

  await run(env.DB, "UPDATE settings SET repro_media_backfilled_at = ? WHERE id = 1", [completedAt]);
  return deletedArtifacts;
}

export async function pruneExpiredReproLogs(
  env: Pick<BugsprayBindings, "ARTIFACTS" | "DB">,
  now = new Date()
) {
  const cutoff = new Date(now.getTime() - REPRO_LOG_RETENTION_MS).toISOString();
  const artifacts = await all(env.DB, `SELECT artifacts.id, artifacts.repro_run_id, artifacts.object_key
    FROM artifacts
    JOIN repro_runs ON repro_runs.id = artifacts.repro_run_id
    WHERE artifacts.kind IN ('stdout', 'stderr')
      AND artifacts.created_at <= ?
      AND repro_runs.finished_at IS NOT NULL
    ORDER BY artifacts.created_at, artifacts.id
    LIMIT 100`, [cutoff]);
  let deleted = 0;

  for (const artifact of artifacts) {
    const artifactId = String(artifact.id);
    const reproRunId = String(artifact.repro_run_id);
    try {
      if (artifact.object_key) await env.ARTIFACTS.delete(String(artifact.object_key));
      await env.DB.batch([
        statement(env.DB, "DELETE FROM artifacts WHERE id = ? AND kind IN ('stdout', 'stderr')", [artifactId]),
        statement(env.DB, `UPDATE repro_runs SET created_artifacts = (
          SELECT json_group_array(id) FROM (
            SELECT id FROM artifacts WHERE repro_run_id = ? ORDER BY created_at, id
          )
        ) WHERE id = ?`, [
          reproRunId,
          reproRunId
        ])
      ]);
      deleted += 1;
    } catch (error) {
      console.error(`Could not expire repro log ${artifactId}:`, error);
    }
  }

  return deleted;
}

function asServiceToken(row: Record<string, unknown>): ServiceToken {
  return {
    id: String(row.id),
    name: String(row.name),
    scopes: parseJson<ServiceTokenScope[]>(row.scopes, []),
    expiresAt: row.expires_at ? String(row.expires_at) : null,
    revokedAt: row.revoked_at ? String(row.revoked_at) : null,
    lastUsedAt: row.last_used_at ? String(row.last_used_at) : null,
    createdBy: String(row.created_by),
    createdAt: String(row.created_at)
  };
}

function ingestionGuide() {
  return {
    reproInputGuidance,
    endpoint: "POST /api/findings",
    contentType: "multipart/form-data for files under 95 MB; staged R2 uploads for larger files",
    stagedUploads: {
      create: "POST /api/uploads",
      part: "PUT /api/uploads/:id/parts/:partNumber",
      complete: "POST /api/uploads/:id/complete",
      submit: "POST /api/findings with JSON { metadata, uploadIds }"
    },
    requiredFields: { metadata: "JSON matching metadataSchema" },
    metadataSchema: {
      title: "string, required, non-empty",
      description: `string, required, with sections: ${DESCRIPTION_SECTION_LABELS.map((label) => `${label}:`).join(", ")}`,
      analysis: "string, required; best-effort internal analysis covering checks performed, likely or unknown explanation, alternatives, product-intent questions, and limitations",
      analysisConfidence: "low | medium | high, required; confidence in the analysis rather than reproduction",
      url: "string, required, absolute http or https URL",
      severity: "number, required, 1.0 through 10.0",
      reproSteps: 'string[], required; validated repro scripts must contain one sequential await test.step("Repro N", ...) marker per item',
      tags: "string[], optional, up to 10 unique non-empty tags of 32 characters or fewer",
      agentName: "string | null, optional",
      sourceRunId: "string | null, optional",
      appBaseUrl: "string | null, optional",
      requiresAuth: "boolean, optional",
      authProfileId: "string | null, required when requiresAuth is true; must identify a ready profile",
      notifySlack: "boolean, optional; overrides the default Slack notification behavior for this finding",
      reproValidationRequired: "boolean, internal; attached MCP repros set true"
    },
    fileFields: Object.fromEntries(Object.entries(uploadRules).map(([field, rule]) => [field, {
      kind: rule.kind,
      maxBytes: rule.maxBytes,
      acceptedMimeTypes: rule.mimes || null,
      acceptedExtensions: rule.extensions || null,
      multiple: rule.maxCount > 1
    }]))
  };
}

function validateFile(field: string, filename: string, mimeType: string | null, sizeBytes: number) {
  const rule = uploadRules[field];
  if (!rule) throw badRequest(`Unsupported upload field: ${field}`);
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 1 || sizeBytes > rule.maxBytes) {
    throw badRequest(`${field} must be between 1 and ${rule.maxBytes} bytes.`);
  }
  const extension = path.extname(filename).toLowerCase();
  const mimeAllowed = !rule.mimes || Boolean(mimeType && rule.mimes.includes(mimeType));
  const extensionAllowed = !rule.extensions || rule.extensions.includes(extension);
  if (rule.mimes && rule.extensions && !mimeAllowed && !extensionAllowed) {
    throw badRequest(`${field} must use one of: ${[...rule.mimes, ...rule.extensions].join(", ")}`);
  }
  if (rule.mimes && !rule.extensions && !mimeAllowed) throw badRequest(`${field} has an unsupported type.`);
  if (rule.extensions && !rule.mimes && !extensionAllowed) {
    throw badRequest(`${field} must use one of: ${rule.extensions.join(", ")}`);
  }
  return rule;
}

function validateUploadCounts(uploads: StoredUpload[]) {
  if (uploads.length > 30) throw badRequest("A finding may contain at most 30 files.");
  const counts = new Map<string, number>();
  for (const upload of uploads) counts.set(upload.field, (counts.get(upload.field) || 0) + 1);
  for (const [field, count] of counts) {
    const rule = uploadRules[field];
    if (!rule || count > rule.maxCount) throw badRequest(`${field} allows at most ${rule?.maxCount || 0} files.`);
  }
}

function metadataHint(raw: unknown) {
  const value = typeof raw === "string" ? raw : JSON.stringify(raw || null);
  try {
    const metadata = JSON.parse(value) as Record<string, unknown>;
    return {
      fields: Object.keys(metadata),
      title: typeof metadata.title === "string" ? metadata.title.trim() || null : null,
      agentName: typeof metadata.agentName === "string" ? metadata.agentName.trim() || null : null,
      sourceRunId: typeof metadata.sourceRunId === "string" ? metadata.sourceRunId.trim() || null : null
    };
  } catch {
    return { fields: [] as string[], title: null, agentName: null, sourceRunId: null };
  }
}

function classifyIngestionError(error: unknown): IngestionOutcome {
  const status = (error as { status?: number }).status;
  const message = error instanceof Error ? error.message : String(error);
  const details = (error as { details?: string[] }).details || [];
  if (status === 400 && (
    message.startsWith("metadata ") ||
    message.includes("finding schema") ||
    details.some((detail) => detail.startsWith("metadata."))
  )) return "schema_error";
  return status === 400 ? "upload_error" : "server_error";
}

export function createWorkerApp(env: BugsprayBindings, stopRunnerJob: (jobId: string) => Promise<void>) {
  validateBindings(env);
  readFixAgentConfig(env);
  const tenant = readTenantDeployment(env);
  const app = express();
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_DIRECT_UPLOAD_BYTES, files: 30 }
  });

  const getFinding = (id: string) => getWorkerFinding(env, id);
  const getAuthProfile = (id: string) => getWorkerAuthProfile(env, id);
  const listArtifacts = (where: string, values: SqlValue[] = []) => listWorkerArtifacts(env, where, values);
  const getSettings = () => getWorkerSettings(env);
  const validateAuthSelection = (requiresAuth: boolean, authProfileId: string | null) =>
    validateWorkerAuthSelection(env, requiresAuth, authProfileId);

  app.disable("x-powered-by");
  app.set("trust proxy", 1);
  app.use((_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; base-uri 'self'; connect-src 'self'; font-src 'self'; form-action 'self'; frame-ancestors 'none'; img-src 'self' data: blob:; media-src 'self' blob:; object-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'"
    );
    next();
  });
  app.use(requestTelemetry(tenant.id));

  const accessControl = createAccessControl({
    enabled: true,
    accessJwtVerifier: accessVerifier(env),
    workspaceName: tenant.name,
    workspaceDomain: new URL(tenant.publicOrigin).hostname === `${tenant.id}.bugspray.io` ? "bugspray.io" : undefined,
    authorizeIdentity: tenant.humanAuthMode === "cloudflare-access"
      ? (identity, req) => Boolean(identity.role) && tenantRoleAllowsRequest(
          identity.role!,
          req.method,
          new URL(req.originalUrl, env.QA_SUITE_PUBLIC_URL).pathname
        )
      : undefined,
    serviceTokenVerifier: (token, method, pathname) => authenticateManagedServiceToken(env, token, method, pathname),
    adminPassword: env.BUGSPRAY_ADMIN_PASSWORD || "",
    apiToken: env.QA_SUITE_TOKEN,
    publicOrigin: tenant.enforcePublicOrigin ? env.QA_SUITE_PUBLIC_URL : "",
    secureCookie: true,
    loginFailureStore: {
      async recentFailures(clientKey, since) {
        const rows = await all<{ failed_at: number }>(
          env.DB,
          "SELECT failed_at FROM login_failures WHERE client_key = ? AND failed_at >= ? ORDER BY failed_at",
          [await hashToken(clientKey), since]
        );
        return rows.map((row) => Number(row.failed_at));
      },
      async recordFailure(clientKey, at) {
        await run(env.DB, "INSERT INTO login_failures (client_key, failed_at) VALUES (?, ?)", [
          await hashToken(clientKey),
          at
        ]);
      },
      async clearFailures(clientKey) {
        await run(env.DB, "DELETE FROM login_failures WHERE client_key = ?", [await hashToken(clientKey)]);
      }
    }
  });

  registerInternalRunnerRoutes(app, env, upload, getFinding, getAuthProfile, getSettings);
  registerMcpGatewayTenantRoutes(app, env, accessControl.requireHumanAccess);
  registerMcpOAuthRoutes(app, env, accessControl.requireHumanAccess);

  app.put(
    "/api/uploads/:id/parts/:partNumber",
    express.raw({ type: "application/octet-stream", limit: `${UPLOAD_PART_BYTES + 1024}b` }),
    asyncRoute(async (req, res) => {
      await requireRequestAccess(req, env);
      const uploadId = routeParam(req.params.id);
      const partNumber = Number(routeParam(req.params.partNumber));
      if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > 10_000) {
        throw badRequest("partNumber must be between 1 and 10000.");
      }
      const staged = await first(env.DB, "SELECT * FROM staged_uploads WHERE id = ?", [uploadId]);
      if (!staged || staged.status !== "pending" || String(staged.expires_at) <= nowIso()) {
        throw new HttpError(404, "Staged upload not found or expired.");
      }
      const bytes = req.body as Buffer;
      if (!Buffer.isBuffer(bytes) || bytes.length < 1 || bytes.length > UPLOAD_PART_BYTES) {
        throw badRequest(`Each upload part must be between 1 and ${UPLOAD_PART_BYTES} bytes.`);
      }
      const multipart = env.ARTIFACTS.resumeMultipartUpload(String(staged.object_key), String(staged.upload_id));
      const uploaded = await multipart.uploadPart(partNumber, bytes);
      await run(
        env.DB,
        `INSERT INTO staged_upload_parts (upload_id, part_number, etag)
         VALUES (?, ?, ?)
         ON CONFLICT(upload_id, part_number) DO UPDATE SET etag = excluded.etag`,
        [uploadId, partNumber, uploaded.etag]
      );
      res.json({ partNumber, etag: uploaded.etag });
    })
  );

  registerPublicBrokerRoutes(app, env);
  registerSlackRoutes(app, env.BUGSPRAY_SLACK_SIGNING_SECRET, workerSlackFindingActions(env), workerSlackAgentRelay(env));
  registerPublicGitHubWebhookRoute(app, env, stopRunnerJob);
  app.post(["/api/product-workflows/:workflowId/videos", "/api/product-workflows/:workflowId/videos/:artifactId/replace"], accessControl.requireApiAccess, catalogVideoJsonParser);
  app.put("/api/product-workflows/:workflowId/video-uploads/:uploadId/parts/:partNumber", accessControl.requireApiAccess, catalogVideoPartParser);
  app.post("/api/suite-plans", accessControl.requireApiAccess, suitePlanJsonParser);
  registerApiMiddleware(app, "42mb");

  app.get("/api/health", asyncRoute(async (_req, res) => {
    await first(env.DB, "SELECT 1 AS ok");
    res.json({
      ok: true,
      releaseSha: env.BUGSPRAY_RELEASE_SHA?.trim() || null,
      tenantId: env.BUGSPRAY_TENANT_ID
    });
  }));
  app.get("/api/session", accessControl.sessionStatus);
  app.post("/api/session", accessControl.login);
  app.delete("/api/session", accessControl.logout);
  registerPublicGitHubRoutes(app, env);
  registerPublicSlackRoutes(app, env);
  registerPublicLinearRoutes(app, env);
  app.use("/api", accessControl.requireApiAccess);
  registerCatalogRoutes(app, createD1CatalogStore(env.DB), env.QA_SUITE_PUBLIC_URL, { videoStorage: r2CatalogVideoStorage(env), downloadKey: env.QA_SUITE_TOKEN });
  registerDesignRuleRoutes(app, createD1CatalogStore(env.DB), { baseUrl: env.QA_SUITE_PUBLIC_URL, environment: () => env.BUGSPRAY_UI_REVIEW_PROJECTS, access: () => workerRuleRepositoryAccess(env) });
  registerBlueprintRoutes(app, createD1CatalogStore(env.DB), { baseUrl: env.QA_SUITE_PUBLIC_URL, dependencies: () => hostedBlueprintDependencies(env) });

  registerApplicationRoutes(app, env, upload, {
    getFinding,
    getAuthProfile,
    getSettings,
    listArtifacts,
    validateAuthSelection,
    stopRunnerJob
  });

  app.use("/api", (_req, res) => res.status(404).json({ error: "API route not found." }));
  app.use((error: unknown, req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const status = error instanceof multer.MulterError
      ? error.code === "LIMIT_FILE_SIZE" ? 413 : 400
      : (error as Error & { status?: number }).status || 500;
    res.status(status).json(apiErrorResponse(
      error,
      status,
      req,
      ingestionGuide,
      "Bugspray could not complete the request."
    ));
    if (status >= 500) {
      writeStructuredError("http_request_failed", error, {
        requestId: res.locals.requestId,
        tenantId: tenant.id,
        method: req.method,
        path: requestPathTemplate(req),
        status
      });
    }
  });

  return app;
}

function asyncRoute(
  handler: (req: express.Request, res: express.Response) => Promise<unknown>
): express.RequestHandler {
  return (req, res, next) => void handler(req, res).catch(next);
}

function registerPublicGitHubRoutes(app: express.Express, env: BugsprayBindings) {
  app.get("/api/integrations/github/callback", asyncRoute(async (req, res) => {
    const config = githubAppConfig(env);
    if (!config) throw new HttpError(409, "The GitHub App is not configured for this deployment.");
    const state = typeof req.query.state === "string" ? req.query.state : "";
    const installationId = Number(req.query.installation_id);
    if (!state || !Number.isSafeInteger(installationId) || installationId < 1) {
      throw badRequest("GitHub returned an invalid installation callback.");
    }
    const claimed = await run(
      env.DB,
      `UPDATE settings
       SET github_setup_state_hash = NULL, github_setup_state_expires_at = NULL
       WHERE id = 1 AND github_setup_state_hash = ? AND github_setup_state_expires_at >= ?`,
      [await hashGitHubState(state), Date.now()]
    );
    if (!Number(claimed.meta.changes || 0)) throw badRequest("The GitHub installation link expired or was already used.");
    const installation = await getGitHubInstallation(config, installationId);
    await run(
      env.DB,
      `UPDATE settings
       SET github_installation_id = ?, github_account = ?, github_repository_id = NULL, github_repository = '',
           auto_create_github_issues = 0
       WHERE id = 1`,
      [installation.id, installation.account]
    );
    await writeAuditEventBestEffort(env, `github:${installation.account}`, "CONNECT_GITHUB", "/api/integrations/github", 200);
    res.redirect(302, "/settings?github=connected");
  }));
}

/**
 * Inbound GitHub deliveries. Registered before the shared JSON body parser because signature
 * verification needs the exact bytes GitHub signed, and left outside the Access-protected router
 * because GitHub authenticates with the webhook secret rather than a tenant session.
 */
function registerPublicGitHubWebhookRoute(
  app: express.Express,
  env: BugsprayBindings,
  stopRunnerJob: (jobId: string) => Promise<void>
) {
  const parseWebhookBody = express.raw({ type: "application/json", limit: GITHUB_WEBHOOK_BODY_LIMIT });
  app.post(
    GITHUB_WEBHOOK_PATH,
    (req, res, next) => parseWebhookBody(req, res, (error: unknown) => {
      if (error) res.locals.githubWebhookBodyError = error instanceof Error ? error.message : String(error);
      next();
    }),
    asyncRoute(async (req, res) => {
      const result = await receiveGitHubWebhook(
        env,
        {
          ...readGitHubWebhookHeaders((name) => req.header(name)),
          body: Buffer.isBuffer(req.body) ? new Uint8Array(req.body) : null,
          bodyError: typeof res.locals.githubWebhookBodyError === "string" ? res.locals.githubWebhookBodyError : null
        },
        (connection, prRun) => publishWorkerPrGateComment(env, connection, prRun),
        (connection, prRun) => startWorkerPrGateAnalysis(env, connection, prRun),
        (prRun) => cancelWorkerPrGateReplays(env, prRun, stopRunnerJob),
        () => wakeWorkerPrGatePreviewWaits(env)
      );
      res.setHeader("Cache-Control", "no-store");
      res.status(result.status).json(result.body);
    })
  );
}

function registerPublicSlackRoutes(app: express.Express, env: BugsprayBindings) {
  app.get("/api/integrations/slack/callback", asyncRoute(async (req, res) => {
    const config = slackConfig(env);
    if (!config) throw new HttpError(409, "The Slack app is not configured for this deployment.");
    if (typeof req.query.error === "string" && req.query.error) {
      throw badRequest(`Slack authorization failed: ${req.query.error}.`);
    }
    const state = typeof req.query.state === "string" ? req.query.state : "";
    const code = typeof req.query.code === "string" ? req.query.code : "";
    if (!state || !code) throw badRequest("Slack returned an invalid authorization callback.");
    const claimed = await run(
      env.DB,
      `UPDATE settings
       SET slack_setup_state_hash = NULL, slack_setup_state_expires_at = NULL
       WHERE id = 1 AND slack_setup_state_hash = ? AND slack_setup_state_expires_at >= ?`,
      [await hashToken(state), Date.now()]
    );
    if (!Number(claimed.meta.changes || 0)) throw badRequest("The Slack connection link expired or was already used.");
    const connection = await exchangeSlackCode(
      config,
      `${env.QA_SUITE_PUBLIC_URL}/api/integrations/slack/callback`,
      code
    );
    await run(
      env.DB,
      `UPDATE settings
       SET slack_access_token = ?, slack_team_id = ?, slack_team_name = ?,
           slack_channel_id = NULL, slack_channel_name = ''
       WHERE id = 1`,
      [
        await encryptJson(env.BUGSPRAY_DATA_KEY, connection.accessToken),
        connection.teamId,
        connection.teamName
      ]
    );
    await writeAuditEventBestEffort(env, `slack:${connection.teamId}`, "CONNECT_SLACK", "/api/integrations/slack", 200);
    res.redirect(302, "/settings?slack=connected");
  }));
}

function registerPublicLinearRoutes(app: express.Express, env: BugsprayBindings) {
  app.get("/api/integrations/linear/callback", asyncRoute(async (req, res) => {
    const config = linearConfig(env);
    if (!config) throw new HttpError(409, "The Linear OAuth app is not configured for this deployment.");
    if (typeof req.query.error === "string" && req.query.error) {
      throw badRequest(`Linear authorization failed: ${req.query.error}.`);
    }
    const state = typeof req.query.state === "string" ? req.query.state : "";
    const code = typeof req.query.code === "string" ? req.query.code : "";
    if (!state || !code) throw badRequest("Linear returned an invalid authorization callback.");
    const claimed = await run(
      env.DB,
      `UPDATE settings
       SET linear_setup_state_hash = NULL, linear_setup_state_expires_at = NULL
       WHERE id = 1 AND linear_setup_state_hash = ? AND linear_setup_state_expires_at >= ?`,
      [await hashToken(state), Date.now()]
    );
    if (!Number(claimed.meta.changes || 0)) throw badRequest("The Linear connection link expired or was already used.");
    const connection = await exchangeLinearCode(
      config,
      `${env.QA_SUITE_PUBLIC_URL}/api/integrations/linear/callback`,
      code
    );
    await run(
      env.DB,
      `UPDATE settings
       SET linear_oauth_tokens = ?, linear_workspace_id = ?, linear_workspace_name = ?, linear_app_user_id = ?,
           linear_team_id = '', linear_team_name = '', auto_create_linear_issues = 0
       WHERE id = 1`,
      [
        await encryptJson(env.BUGSPRAY_DATA_KEY, connection.tokens),
        connection.workspaceId,
        connection.workspaceName,
        connection.appUserId
      ]
    );
    await writeAuditEventBestEffort(env, `linear:${connection.appUserId}`, "CONNECT_LINEAR", "/api/integrations/linear", 200);
    res.redirect(302, "/settings?linear=connected");
  }));
}

function registerPublicBrokerRoutes(app: express.Express, env: BugsprayBindings) {
  const brokerJson = express.json({ limit: "32kb", type: "application/json" });
  async function signedClaims<T extends Record<string, unknown>>(result: unknown, kind: string) {
    const broker = await readIntegrationBrokerConfig(env);
    if (!broker) throw new HttpError(409, "The integration broker is not configured.");
    return verifyBrokerResult<T>(broker, String(result || ""), env.BUGSPRAY_TENANT_ID, env.QA_SUITE_PUBLIC_URL, kind);
  }
  app.post("/api/integrations/broker/suite-preflight", brokerJson, asyncRoute(async (req, res) => {
    const claims = await signedClaims(req.body?.result, "suite_preflight");
    res.json({ confirmed: await confirmSuitePreflight(createD1SuiteRegistryStore(env.DB), claims) });
  }));
  app.post("/api/integrations/broker/slack/agent", express.json({ limit: "256kb" }), asyncRoute(async (req, res) => {
    const payload = await signedClaims<{ surface: "events" | "interactivity"; delivery: SlackAgentDelivery }>(req.body?.result, "slack_agent");
    res.json(await workerSlackAgentRelay(env).accept(payload.delivery, payload.surface));
  }));
  app.post("/api/integrations/broker/slack/actions", express.json({ limit: "128kb" }), asyncRoute(async (req, res) => {
    const payload = await signedClaims<{ interaction: unknown }>(req.body?.result, "slack_action");
    res.json(await workerSlackFindingActions(env).accept(payload.interaction));
  }));
  app.post("/api/integrations/broker/slack/callback", brokerJson, asyncRoute(async (req, res) => {
    const broker = await readIntegrationBrokerConfig(env);
    if (!broker) throw new HttpError(409, "The integration broker is not configured for this deployment.");
    const result = typeof req.body?.result === "string" ? req.body.result : "";
    const payload = await verifyBrokerResult<{
      accessToken: string;
      actor: string;
      teamId: string;
      teamName: string;
      tenantState: string;
    }>(broker, result, env.BUGSPRAY_TENANT_ID, env.QA_SUITE_PUBLIC_URL, "slack");
    if (!payload.accessToken || !payload.teamId || !payload.tenantState) throw badRequest("The broker Slack result is incomplete.");
    const claimed = await run(
      env.DB,
      `UPDATE settings
       SET slack_access_token = ?, slack_team_id = ?, slack_team_name = ?,
           slack_channel_id = NULL, slack_channel_name = '',
           slack_setup_state_hash = NULL, slack_setup_state_expires_at = NULL
       WHERE id = 1 AND slack_setup_state_hash = ? AND slack_setup_state_expires_at >= ?`,
      [
        await encryptJson(env.BUGSPRAY_DATA_KEY, payload.accessToken),
        payload.teamId,
        payload.teamName || payload.teamId,
        await hashToken(payload.tenantState),
        Date.now()
      ]
    );
    if (!Number(claimed.meta.changes || 0)) throw badRequest("The Slack connection state expired or was already used.");
    await writeAuditEventBestEffort(env, payload.actor || "integration-broker", "CONNECT_SLACK", "/api/integrations/slack", 200);
    res.status(204).end();
  }));

  app.post("/api/integrations/broker/github/callback", brokerJson, asyncRoute(async (req, res) => {
    const broker = await readIntegrationBrokerConfig(env);
    if (!broker) throw new HttpError(409, "The integration broker is not configured for this deployment.");
    const result = typeof req.body?.result === "string" ? req.body.result : "";
    const payload = await verifyBrokerResult<{
      account: string;
      actor: string;
      installationId: number;
      tenantState: string;
    }>(broker, result, env.BUGSPRAY_TENANT_ID, env.QA_SUITE_PUBLIC_URL, "github");
    if (!Number.isSafeInteger(payload.installationId) || payload.installationId < 1 || !payload.account || !payload.tenantState) {
      throw badRequest("The broker GitHub result is incomplete.");
    }
    const claimed = await run(
      env.DB,
      `UPDATE settings
       SET github_installation_id = ?, github_account = ?, github_repository_id = NULL, github_repository = '',
           auto_create_github_issues = 0,
           github_setup_state_hash = NULL, github_setup_state_expires_at = NULL
       WHERE id = 1 AND github_setup_state_hash = ? AND github_setup_state_expires_at >= ?`,
      [payload.installationId, payload.account, await hashToken(payload.tenantState), Date.now()]
    );
    if (!Number(claimed.meta.changes || 0)) throw badRequest("The GitHub connection state expired or was already used.");
    await writeAuditEventBestEffort(env, payload.actor || "integration-broker", "CONNECT_GITHUB", "/api/integrations/github", 200);
    res.status(204).end();
  }));

  app.post("/api/integrations/broker/linear/callback", brokerJson, asyncRoute(async (req, res) => {
    const broker = await readIntegrationBrokerConfig(env);
    if (!broker) throw new HttpError(409, "The integration broker is not configured for this deployment.");
    const result = typeof req.body?.result === "string" ? req.body.result : "";
    const payload = await verifyBrokerResult<{
      accessToken: string;
      actor: string;
      appUserId: string;
      expiresAt: number;
      refreshToken: string;
      tenantState: string;
      workspaceId: string;
      workspaceName: string;
    }>(broker, result, env.BUGSPRAY_TENANT_ID, env.QA_SUITE_PUBLIC_URL, "linear");
    if (
      !payload.accessToken || !payload.refreshToken || !Number.isFinite(payload.expiresAt) ||
      !payload.appUserId || !payload.workspaceId || !payload.workspaceName || !payload.tenantState
    ) throw badRequest("The broker Linear result is incomplete.");
    const claimed = await run(
      env.DB,
      `UPDATE settings
       SET linear_oauth_tokens = ?, linear_workspace_id = ?, linear_workspace_name = ?, linear_app_user_id = ?,
           linear_team_id = '', linear_team_name = '', auto_create_linear_issues = 0,
           linear_setup_state_hash = NULL, linear_setup_state_expires_at = NULL
       WHERE id = 1 AND linear_setup_state_hash = ? AND linear_setup_state_expires_at >= ?`,
      [
        await encryptJson(env.BUGSPRAY_DATA_KEY, {
          accessToken: payload.accessToken,
          refreshToken: payload.refreshToken,
          expiresAt: payload.expiresAt
        } satisfies LinearOAuthTokens),
        payload.workspaceId,
        payload.workspaceName,
        payload.appUserId,
        await hashToken(payload.tenantState),
        Date.now()
      ]
    );
    if (!Number(claimed.meta.changes || 0)) throw badRequest("The Linear connection state expired or was already used.");
    await writeAuditEventBestEffort(env, payload.actor || "integration-broker", "CONNECT_LINEAR", "/api/integrations/linear", 200);
    res.status(204).end();
  }));
}

async function requireRequestAccess(req: express.Request, env: BugsprayBindings) {
  const authorization = req.header("authorization") || "";
  if (authorization === `Bearer ${env.QA_SUITE_TOKEN}`) return;
  const token = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  if (token && await authenticateManagedServiceToken(env, token, req.method, new URL(req.originalUrl, env.QA_SUITE_PUBLIC_URL).pathname)) return;
  throw new HttpError(401, "Provide a valid bugspray service token.");
}

function validateBindings(env: BugsprayBindings) {
  const tenant = readTenantDeployment(env);
  if (tenant.humanAuthMode === "password" && (env.BUGSPRAY_ADMIN_PASSWORD || "").length < 12) {
    throw new Error("BUGSPRAY_ADMIN_PASSWORD must contain at least 12 characters in password mode.");
  }
  if (env.QA_SUITE_TOKEN.length < 32) throw new Error("QA_SUITE_TOKEN must contain at least 32 characters.");
  validateDataKey(env.BUGSPRAY_DATA_KEY);
  githubAppConfig(env);
  // Validated on its own as well: a brokered tenant has no App config to carry the secret, and an
  // unusable webhook secret has to fail here rather than at the first delivery.
  readGitHubWebhookSecret(env.BUGSPRAY_GITHUB_WEBHOOK_SECRET);
  slackConfig(env);
}

function accessVerifier(env: BugsprayBindings) {
  const tenant = readTenantDeployment(env);
  if (tenant.humanAuthMode !== "cloudflare-access") return undefined;
  const key = `${tenant.accessTeamDomain}\n${tenant.accessAudience}`;
  let verifier = accessVerifiers.get(key);
  if (!verifier) {
    verifier = createCloudflareAccessVerifier(tenant.accessTeamDomain!, tenant.accessAudience!);
    accessVerifiers.set(key, verifier);
  }
  return async (assertion: string) => resolveTenantMember(env, await verifier!(assertion));
}

export async function resolveTenantMember(env: BugsprayBindings, identity: AccessIdentity): Promise<AccessIdentity> {
  let row = await first(env.DB, "SELECT role FROM tenant_memberships WHERE email = ? COLLATE NOCASE", [identity.email]);
  const bootstrapOwner = normalizeEmail(env.BUGSPRAY_BOOTSTRAP_OWNER_EMAIL);
  if (!row && bootstrapOwner && identity.email === bootstrapOwner) {
    const timestamp = nowIso();
    await env.DB.batch([
      statement(
        env.DB,
        `INSERT INTO tenant_memberships (email, role, created_at, updated_at)
         SELECT ?, 'owner', ?, ? WHERE NOT EXISTS (SELECT 1 FROM tenant_memberships)`,
        [identity.email, timestamp, timestamp]
      ),
      auditStatement(env, identity.email, "BOOTSTRAP_OWNER", "/api/members", 201)
    ]);
    row = await first(env.DB, "SELECT role FROM tenant_memberships WHERE email = ? COLLATE NOCASE", [identity.email]);
  }
  const role = String(row?.role || "");
  if (!isTenantRole(role)) throw new TenantMembershipRequiredError(identity.email);
  return { ...identity, role };
}

function normalizeEmail(value: unknown) {
  if (typeof value !== "string") return null;
  const email = value.trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 320 ? email : null;
}

function slackConfig(env: BugsprayBindings) {
  return readSlackAppConfig({
    clientId: env.BUGSPRAY_SLACK_CLIENT_ID,
    clientSecret: env.BUGSPRAY_SLACK_CLIENT_SECRET,
    apiUrl: slackApiUrl(env)
  });
}

function slackApiUrl(env: BugsprayBindings) {
  return (env.SLACK_API_URL?.trim() || DEFAULT_SLACK_API_URL).replace(/\/$/, "");
}

async function getWorkerFinding(env: BugsprayBindings, id: string) {
  const publicNumber = parseFindingPublicNumber(id);
  const row = publicNumber === null
    ? await first(env.DB, "SELECT * FROM findings WHERE id = ?", [id])
    : await first(env.DB, "SELECT * FROM findings WHERE public_number = ?", [publicNumber]);
  return row ? asFinding(row) : null;
}

async function getWorkerAuthProfile(env: BugsprayBindings, id: string) {
  const row = await first(
    env.DB,
    `SELECT auth_profiles.*,
       (SELECT COUNT(*) FROM findings
        WHERE auth_profile_id = auth_profiles.id AND archived_at IS NULL) AS active_finding_count
     FROM auth_profiles
     WHERE id = ?`,
    [id]
  );
  return row ? asAuthProfile(row) : null;
}

/** Resolve the canonical profile row for internal runner operations, or fail after its deletion. */
async function requireWorkerAuthProfileRow(env: BugsprayBindings, id: string) {
  const row = await first(env.DB, "SELECT * FROM auth_profiles WHERE id = ?", [id]);
  if (!row) throw new HttpError(404, "Authentication profile no longer exists.");
  return row;
}

async function listWorkerArtifacts(env: BugsprayBindings, where: string, values: SqlValue[] = []) {
  return (await all(env.DB, `SELECT * FROM artifacts WHERE ${where} ORDER BY created_at ASC`, values)).map(asArtifact);
}

async function getWorkerSettings(env: BugsprayBindings): Promise<Settings> {
  const row = await first(env.DB, "SELECT * FROM settings WHERE id = 1");
  if (!row) throw new Error("The settings row is missing. Apply the D1 migrations before starting bugspray.");
  const broker = await readIntegrationBrokerConfig(env);
  return workerSettings.settingsFromRow(row, {
    mcpActivityAvailable: isMcpActivityDeployment(env.QA_SUITE_PUBLIC_URL),
    mcpOauthAvailable: true,
    reproExecutionAvailable: true,
    localAuthBrowserAvailable: false,
    automaticReauthAvailable: true,
    linearAppAvailable: Boolean(broker || linearConfig(env)),
    githubAppAvailable: Boolean(broker || githubAppConfig(env)),
    githubReconnectAvailable: Boolean(broker),
    slackAppAvailable: Boolean(broker || slackConfig(env))
  });
}

async function validateWorkerAuthSelection(
  env: BugsprayBindings,
  requiresAuth: boolean,
  authProfileId: string | null,
  targetUrl: string | null = null
) {
  if (!requiresAuth && authProfileId) throw badRequest("authProfileId requires requiresAuth to be true.");
  if (requiresAuth && !authProfileId) throw badRequest("authProfileId is required when requiresAuth is true.");
  if (!authProfileId) return;
  const profile = await getWorkerAuthProfile(env, authProfileId);
  if (!profile) throw badRequest("authProfileId does not match an authentication profile.");
  if (profile.status !== "ready") throw badRequest("authProfileId must reference a ready authentication profile.");
  // Refused here rather than only when the runner asks for its bundle. By then a repro run exists,
  // and a run that cannot start records `failed_to_run` -- which the gate reads as one more
  // unresolved replay among many. Throwing before anything is created gives the gate an error to
  // record as this replay's reason, so the pull request says which origin was refused.
  reproPreviewOrigin(profile, targetUrl);
}

async function getWorkerIngestionStats(env: BugsprayBindings): Promise<IngestionStats>;
async function getWorkerIngestionStats(
  env: BugsprayBindings,
  options: { includeRecentEvents: false }
): Promise<IngestionMetrics>;
async function getWorkerIngestionStats(
  env: BugsprayBindings,
  options: { includeRecentEvents?: boolean } = {}
): Promise<IngestionStats | IngestionMetrics> {
  const outcomesPromise = all(env.DB, "SELECT outcome, COUNT(*) AS count FROM ingestion_events GROUP BY outcome");
  const validationPromise = first<Record<string, number>>(env.DB, `WITH effective_validation_runs AS (
    SELECT current.* FROM repro_runs current
    WHERE current.validation_purpose = 'submission'
      AND NOT EXISTS (
        SELECT 1 FROM repro_runs later
        WHERE later.finding_id = current.finding_id
          AND later.validation_purpose = current.validation_purpose
          AND later.validation_attempt = current.validation_attempt
          AND later.rowid > current.rowid
      )
  ) SELECT
    COUNT(DISTINCT finding_id) AS findings,
    COUNT(DISTINCT CASE WHEN validation_attempt = 1 AND outcome = 'reproduced' THEN finding_id END) AS first_attempt_reproduced,
    COUNT(DISTINCT CASE WHEN validation_attempt = 1 AND outcome IN ('not_reproduced', 'inconclusive', 'cancelled') THEN finding_id END) AS first_attempt_action_required,
    COUNT(DISTINCT CASE WHEN validation_attempt > 1 THEN finding_id END) AS agent_retries,
    COUNT(DISTINCT CASE WHEN validation_attempt = 2 AND outcome = 'reproduced' THEN finding_id END) AS second_attempt_reproduced,
    (SELECT COUNT(*) FROM repro_runs
      WHERE validation_purpose = 'submission' AND platform_retry = 1) AS platform_retries
    FROM effective_validation_runs`);
  const platformErrorsPromise = first<{ count: number }>(
    env.DB,
    "SELECT COUNT(*) AS count FROM findings WHERE repro_validation_status = 'platform_error'"
  );
  const recentEventsPromise = options.includeRecentEvents === false
    ? Promise.resolve([])
    : all(env.DB, "SELECT * FROM ingestion_events ORDER BY created_at DESC LIMIT 50");
  const [outcomeRows, validation, platformErrors, recentEventRows] = await Promise.all([
    outcomesPromise,
    validationPromise,
    platformErrorsPromise,
    recentEventsPromise
  ]);
  const { byOutcome, total, successes, errors } = summarizeIngestionOutcomeRows(outcomeRows);
  const stats: IngestionMetrics = {
    total,
    successes,
    errors,
    successRate: total ? successes / total * 100 : 0,
    errorRate: total ? errors / total * 100 : 0,
    byOutcome,
    reproValidation: {
      findings: Number(validation?.findings || 0),
      firstAttemptReproduced: Number(validation?.first_attempt_reproduced || 0),
      firstAttemptActionRequired: Number(validation?.first_attempt_action_required || 0),
      agentRetries: Number(validation?.agent_retries || 0),
      secondAttemptReproduced: Number(validation?.second_attempt_reproduced || 0),
      platformRetries: Number(validation?.platform_retries || 0),
      platformErrors: Number(platformErrors?.count || 0)
    }
  };
  return options.includeRecentEvents === false
    ? stats
    : { ...stats, recentEvents: recentEventRows.map(asIngestionEvent) };
}

async function getWorkerAdminMetrics(env: BugsprayBindings): Promise<AdminMetrics> {
  const generatedAt = nowIso();
  const [health, ingestion, row] = await Promise.all([
    readOperationalHealth(env, { checkArtifacts: true }),
    getWorkerIngestionStats(env, { includeRecentEvents: false }),
    first<Record<string, unknown>>(env.DB, `WITH
      finding_metrics AS (
        SELECT
          COUNT(*) AS findings,
          SUM(CASE WHEN archived_at IS NULL THEN 1 ELSE 0 END) AS active_findings,
          SUM(CASE WHEN archived_at IS NULL AND status = 'needs_review' THEN 1 ELSE 0 END) AS findings_needs_review,
          SUM(CASE WHEN archived_at IS NULL AND status = 'open' THEN 1 ELSE 0 END) AS findings_open,
          SUM(CASE WHEN archived_at IS NULL AND status = 'in_progress' THEN 1 ELSE 0 END) AS findings_in_progress,
          SUM(CASE WHEN archived_at IS NULL AND status = 'fixed' THEN 1 ELSE 0 END) AS findings_fixed,
          SUM(CASE WHEN archived_at IS NULL AND status = 'dismissed' THEN 1 ELSE 0 END) AS findings_dismissed,
          SUM(CASE WHEN archived_at IS NULL AND status = 'duplicate' THEN 1 ELSE 0 END) AS findings_duplicate,
          SUM(CASE WHEN archived_at IS NOT NULL THEN 1 ELSE 0 END) AS findings_archived
        FROM findings
      ),
      artifact_metrics AS (
        SELECT COUNT(*) AS artifacts, COALESCE(SUM(size_bytes), 0) AS artifact_bytes FROM artifacts
      ),
      repro_metrics AS (
        SELECT
          COUNT(*) AS repro_runs,
          SUM(CASE WHEN runner_status IN ('queued', 'starting', 'running') THEN 1 ELSE 0 END) AS active_repro_runs,
          SUM(CASE WHEN outcome = 'reproduced' THEN 1 ELSE 0 END) AS reproduced,
          SUM(CASE WHEN outcome = 'not_reproduced' THEN 1 ELSE 0 END) AS not_reproduced,
          SUM(CASE WHEN outcome = 'inconclusive' THEN 1 ELSE 0 END) AS inconclusive,
          SUM(CASE WHEN outcome = 'failed_to_run' THEN 1 ELSE 0 END) AS failed_to_run,
          SUM(CASE WHEN outcome = 'cancelled' THEN 1 ELSE 0 END) AS cancelled,
          SUM(CASE WHEN outcome = 'not_run' THEN 1 ELSE 0 END) AS not_run
        FROM repro_runs
      )
      SELECT
        finding_metrics.*,
        artifact_metrics.*,
        repro_metrics.*,
        (SELECT COUNT(*) FROM auth_profiles) AS auth_profiles,
        (SELECT COUNT(*) FROM tenant_memberships) AS members,
        (SELECT COUNT(*) FROM service_tokens
          WHERE revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)) AS active_service_tokens,
        (SELECT COUNT(*) FROM runner_jobs) AS runner_jobs,
        (SELECT COUNT(*) FROM runner_jobs WHERE status IN ('queued', 'starting', 'running')) AS active_runner_jobs,
        (SELECT COUNT(*) FROM discovery_sessions) AS discovery_sessions,
        (SELECT COUNT(*) FROM discovery_sessions WHERE status IN ('queued', 'starting', 'running')) AS active_discovery_sessions,
        (SELECT COUNT(*) FROM pr_runs) AS pr_runs,
        (SELECT COUNT(*) FROM pr_runs WHERE status IN ('queued', 'running')) AS active_pr_runs,
        (SELECT COUNT(*) FROM mcp_activity) AS mcp_calls,
        (SELECT COUNT(*) FROM agent_feedback) AS agent_feedback,
        (SELECT COUNT(*) FROM agent_feedback WHERE status = 'open') AS open_agent_feedback
      FROM finding_metrics, artifact_metrics, repro_metrics`, [generatedAt])
  ]);
  if (!row) throw new Error("The admin metrics query returned no result.");
  const metric = (name: string) => Number(row[name] || 0);
  return {
    generatedAt,
    health,
    inventory: {
      findings: metric("findings"),
      activeFindings: metric("active_findings"),
      artifacts: metric("artifacts"),
      artifactBytes: metric("artifact_bytes"),
      authProfiles: metric("auth_profiles"),
      members: metric("members"),
      activeServiceTokens: metric("active_service_tokens")
    },
    findingStatuses: {
      needsReview: metric("findings_needs_review"),
      open: metric("findings_open"),
      inProgress: metric("findings_in_progress"),
      fixed: metric("findings_fixed"),
      dismissed: metric("findings_dismissed"),
      duplicate: metric("findings_duplicate"),
      archived: metric("findings_archived")
    },
    activity: {
      reproRuns: metric("repro_runs"),
      activeReproRuns: metric("active_repro_runs"),
      runnerJobs: metric("runner_jobs"),
      activeRunnerJobs: metric("active_runner_jobs"),
      discoverySessions: metric("discovery_sessions"),
      activeDiscoverySessions: metric("active_discovery_sessions"),
      prRuns: metric("pr_runs"),
      activePrRuns: metric("active_pr_runs"),
      mcpCalls: metric("mcp_calls"),
      agentFeedback: metric("agent_feedback"),
      openAgentFeedback: metric("open_agent_feedback")
    },
    reproOutcomes: {
      reproduced: metric("reproduced"),
      notReproduced: metric("not_reproduced"),
      inconclusive: metric("inconclusive"),
      failedToRun: metric("failed_to_run"),
      cancelled: metric("cancelled"),
      notRun: metric("not_run")
    },
    ingestion
  };
}

async function submitAgentFeedback(env: BugsprayBindings, raw: unknown) {
  const feedback = parseAgentFeedback(raw);
  const id = makeId("feedback");
  const timestamp = nowIso();
  await run(
    env.DB,
    `INSERT INTO agent_feedback (id, feedback, agent_name, source_run_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [id, feedback.feedback, feedback.agentName || null, feedback.sourceRunId || null, timestamp, timestamp]
  );
  return { id, received: true };
}

async function getAgentFeedback(env: BugsprayBindings, id: string) {
  const row = await first(env.DB, "SELECT * FROM agent_feedback WHERE id = ?", [id]);
  if (!row) throw new HttpError(404, "Agent feedback not found.");
  return asAgentFeedback(row);
}

async function submitMcpActivity(env: BugsprayBindings, raw: unknown) {
  const activity = parseMcpActivity(raw);
  const id = makeId("mcp");
  await run(
    env.DB,
    `INSERT INTO mcp_activity
      (id, tool_name, status, duration_ms, service_token_id, service_token_name, client_name, client_version,
       agent_name, source_run_id, finding_id, repro_run_id, discovery_session_id,
       script_sha256, validation_errors, validation_warnings, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      activity.toolName,
      activity.status,
      activity.durationMs,
      activity.serviceTokenId || null,
      activity.serviceTokenName || null,
      activity.clientName || null,
      activity.clientVersion || null,
      activity.agentName || null,
      activity.sourceRunId || null,
      activity.findingId || null,
      activity.reproRunId || null,
      activity.discoverySessionId || null,
      activity.scriptSha256 || null,
      JSON.stringify(activity.validationErrors),
      JSON.stringify(activity.validationWarnings),
      nowIso()
    ]
  );
  return { id, received: true };
}

function asDiscoverySession(row: Record<string, unknown>, containerReady = true) {
  const now = nowIso();
  return {
    id: String(row.id),
    profileId: String(row.auth_profile_id),
    sourceRunId: row.source_run_id ? String(row.source_run_id) : null,
    applicationOrigin: row.application_origin ? String(row.application_origin) : null,
    status: String(row.status),
    ready: containerReady && row.status === "running" && String(row.idle_expires_at) > now && String(row.hard_expires_at) > now,
    createdAt: String(row.created_at),
    startedAt: row.started_at ? String(row.started_at) : null,
    lastActiveAt: String(row.last_active_at),
    idleExpiresAt: String(row.idle_expires_at),
    hardExpiresAt: String(row.hard_expires_at),
    finishedAt: row.finished_at ? String(row.finished_at) : null,
    error: row.error ? String(row.error) : null
  };
}

export async function markDiscoverySessionRunning(
  env: Pick<BugsprayBindings, "DB">,
  sessionId: string,
  claimExpiresAt: string,
  now = Date.now()
) {
  const timestamp = new Date(now).toISOString();
  return run(
    env.DB,
    `UPDATE discovery_sessions
     SET status = 'running', started_at = COALESCE(started_at, ?), last_active_at = ?,
         idle_expires_at = MIN(?, hard_expires_at)
     WHERE id = ? AND status = 'starting' AND hard_expires_at > ?
       AND claim_expires_at = ?`,
    [timestamp, timestamp, new Date(now + DISCOVERY_IDLE_TTL_MS).toISOString(), sessionId, timestamp,
      claimExpiresAt]
  );
}

async function getDiscoverySession(env: BugsprayBindings, sessionId: string) {
  const row = await first(env.DB, "SELECT * FROM discovery_sessions WHERE id = ?", [sessionId]);
  if (!row) throw new HttpError(404, "Discovery session not found.");
  return row;
}

export async function recordDiscoveryContainerEvent(
  env: BugsprayBindings,
  sessionId: string,
  event: DiscoveryContainerEvent,
  details: { detail?: unknown; exitCode?: number; stopReason?: "exit" | "runtime_signal" } = {}
) {
  const detail = details.detail === undefined
    ? null
    : (details.detail instanceof Error ? details.detail.message : String(details.detail)).slice(0, 2_000);
  try {
    await run(
      env.DB,
      `INSERT INTO discovery_container_events
        (id, discovery_session_id, event, detail, exit_code, stop_reason, created_at)
       SELECT ?, ?, ?, ?, ?, ?, ?
       WHERE EXISTS (SELECT 1 FROM discovery_sessions WHERE id = ?)`,
      [
        makeId("container_event"),
        sessionId,
        event,
        detail,
        details.exitCode ?? null,
        details.stopReason ?? null,
        nowIso(),
        sessionId
      ]
    );
  } catch (error) {
    console.error(`Could not record discovery container event ${event} for ${sessionId}:`, error);
  }
}

const DISCOVERY_CONTAINER_STATE_HEADER = "x-bugspray-container-state";

async function requestRunningDiscoveryContainer(
  control: DiscoveryContainerControl,
  sessionId: string,
  pathname: string,
  init?: RequestInit
) {
  const response = await control.request(sessionId, pathname, init);
  const state = response.headers.get(DISCOVERY_CONTAINER_STATE_HEADER);
  if (state || response.status >= 500) {
    const detail = state
      ? `Container state is ${state}.`
      : (await response.clone().text()).slice(0, 2_000) || `Container request failed with HTTP ${response.status}.`;
    throw new Error(detail);
  }
  return response;
}

async function finishUnavailableDiscoverySession(env: BugsprayBindings, sessionId: string, error: unknown) {
  const detail = error instanceof Error ? error.message : String(error);
  const message = `Discovery browser is unavailable: ${detail}`.slice(0, 2_000);
  const timestamp = nowIso();
  await run(
    env.DB,
    "UPDATE discovery_sessions SET status = 'finished', finished_at = ?, error = ? WHERE id = ? AND status != 'finished'",
    [timestamp, message, sessionId]
  );
  await cleanupDiscoveryAuthState(env, sessionId);
  return message;
}

type DiscoveryRecovery = "available" | "recovering" | "failed";

async function recoverDiscoverySession(
  env: BugsprayBindings,
  control: DiscoveryContainerControl,
  sessionId: string,
  error: unknown
): Promise<DiscoveryRecovery> {
  const detail = error instanceof Error ? error.message : String(error);
  await recordDiscoveryContainerEvent(env, sessionId, "transport_error", { detail });
  let row = await getDiscoverySession(env, sessionId);
  if (row.status !== "running") {
    return ["queued", "starting"].includes(String(row.status)) ? "recovering" : "failed";
  }

  try {
    const health = await discoveryResponse(
      await requestRunningDiscoveryContainer(control, sessionId, "/health")
    ) as { ok?: boolean; ready?: boolean };
    if (health.ok === true && health.ready === true) {
      await touchDiscoverySession(env, row);
      await recordDiscoveryContainerEvent(env, sessionId, "recovery_succeeded", {
        detail: "The container remained healthy after the transport error."
      });
      return "available";
    }
  } catch {
    // Restart below with a fresh internal runner token.
  }

  const token = makeRunnerToken();
  const recoveryMessage = "Discovery browser recovery is queued after its container disconnected.";
  const started = await run(
    env.DB,
    `UPDATE discovery_sessions
     SET status = 'queued', token_hash = ?, token_expires_at = ?, error = ?,
         idle_expires_at = hard_expires_at
     WHERE id = ? AND status = 'running'`,
    [await hashToken(token), runnerTokenExpiration(), recoveryMessage, sessionId]
  );
  if (!Number(started.meta.changes || 0)) {
    row = await getDiscoverySession(env, sessionId);
    return ["queued", "starting"].includes(String(row.status)) ? "recovering" : "failed";
  }

  await recordDiscoveryContainerEvent(env, sessionId, "recovery_started", { detail });
  try {
    await env.REPRO_QUEUE.send(runnerQueueMessage(env, { jobId: sessionId, token }));
    return "recovering";
  } catch (queueError) {
    const queueDetail = queueError instanceof Error ? queueError.message : String(queueError);
    await recordDiscoveryContainerEvent(env, sessionId, "recovery_failed", { detail: queueDetail });
    await finishUnavailableDiscoverySession(
      env,
      sessionId,
      `${detail} Recovery could not be queued: ${queueDetail}`
    );
    return "failed";
  }
}

async function discoverySessionStatus(
  env: BugsprayBindings,
  control: DiscoveryContainerControl,
  sessionId: string
) {
  let row = await getDiscoverySession(env, sessionId);
  if (!asDiscoverySession(row).ready) return asDiscoverySession(row);
  try {
    const health = await discoveryResponse(await requestRunningDiscoveryContainer(control, sessionId, "/health")) as {
      ok?: boolean;
      ready?: boolean;
    };
    if (health.ok === true && health.ready === true) return asDiscoverySession(row);
    if (health.ready === false && health.ok !== false) return asDiscoverySession(row, false);
    throw new Error("Container health check failed.");
  } catch (error) {
    await recoverDiscoverySession(env, control, sessionId, error);
  }
  row = await getDiscoverySession(env, sessionId);
  return asDiscoverySession(row);
}

async function requestDiscoveryContainer(
  env: BugsprayBindings,
  control: DiscoveryContainerControl,
  sessionId: string,
  pathname: string,
  init?: RequestInit
) {
  try {
    return await requestRunningDiscoveryContainer(control, sessionId, pathname, init);
  } catch (error) {
    const recovery = await recoverDiscoverySession(env, control, sessionId, error);
    if (recovery !== "failed") {
      throw new HttpError(
        503,
        recovery === "recovering"
          ? "The discovery browser is recovering after its container disconnected. The previous browser command may have completed, so it was not replayed. Poll get_discovery_session, then inspect browser_snapshot before continuing."
          : "The discovery browser recovered after its container disconnected. The previous browser command may have completed, so it was not replayed. Inspect browser_snapshot before continuing."
      );
    }
    const row = await getDiscoverySession(env, sessionId);
    throw new HttpError(503, String(row.error || "Discovery browser recovery failed."));
  }
}

/**
 * Resolves the application origin a single discovery session may explore instead of the one the
 * auth profile's verify URL implies. Fails closed: a profile with no configured patterns permits
 * no override at all, so no existing profile gains reach it did not already have.
 */
function resolveDiscoveryApplicationOrigin(value: unknown, profile: Record<string, unknown>) {
  const patterns = readPreviewOriginPatterns(profile);
  if (!patterns.length) {
    throw badRequest("This authentication profile does not permit a preview origin override. Configure its preview origins first.");
  }
  if (typeof value !== "string" || !value.trim() || !URL.canParse(value.trim())) {
    throw badRequest("applicationUrl must be an absolute HTTPS URL.");
  }
  const origin = new URL(value.trim()).origin;
  if (!previewOriginAllowed(origin, patterns)) {
    throw badRequest(`applicationUrl origin ${origin} does not match this authentication profile's preview origins.`);
  }
  return origin;
}

/**
 * Rebases the profile's verify path onto the session origin so readiness lands on a known page.
 *
 * The path is assigned to a URL already built from the session origin rather than interpolated
 * into a string and resolved against it. A verify path beginning with `//` -- which any profile
 * whose verify URL contains a doubled slash produces -- is a protocol-relative URL when it is
 * resolved as a string, so `//evil.com/pwn` against the session origin yields `https://evil.com/pwn`
 * and the rebased URL leaves the allowlisted origin entirely. The setter cannot do that: it
 * replaces the path and never re-parses a host.
 */
export function previewVerifyUrl(verifyUrl: string, applicationOrigin: string) {
  const source = new URL(verifyUrl);
  const target = new URL(applicationOrigin);
  target.pathname = source.pathname;
  target.search = source.search;
  return target.href;
}

/** The half of an auth profile that decides where its stored session may be pointed. */
export type ReproAuthProfileOrigin = { verifyUrl: string; previewOriginPatterns: string[] };

/**
 * The preview origin a repro run verifies its session against, or null when the run stays on the
 * origin the profile was captured on.
 *
 * A fix verification -- and every pull request gate replay is one -- runs its script against
 * `verification_target_url`, which for a gate replay is a per-pull-request preview deployment. The
 * verification that precedes it used to stay on the profile's own origin regardless, so the
 * browser proved it held a session for the shared tenant host and then drove the script against a
 * preview host it had never authenticated to. Nothing failed loudly: the script simply never
 * reached its assertion and the run recorded `inconclusive`, which is indistinguishable from a
 * flaky repro and is exactly what fourteen replays on SynclyUS/snc-spa#3137 reported.
 *
 * Rebasing the verification is therefore not cosmetic, and it is the point at which a stored
 * session is deliberately pointed somewhere new. So the target origin is checked the same way
 * `resolveDiscoveryApplicationOrigin` checks a discovery override, against the profile's own
 * `preview_origin_patterns`, and it fails closed: a profile with no configured patterns permits no
 * origin but its own, so no existing profile gains reach it did not already have. A run whose
 * target this profile does not permit throws rather than replaying, which the gate records as a
 * blocked replay carrying this reason -- terminal, never a pass, and never a silent inconclusive.
 */
export function reproPreviewOrigin(profile: ReproAuthProfileOrigin, targetUrl: string | null): string | null {
  if (!targetUrl) return null;
  const targetOrigin = originFromUrl(targetUrl);
  if (!targetOrigin) {
    throw new HttpError(409, "The verification target is not an absolute URL, so it cannot be checked against this authentication profile's preview origins.");
  }
  if (targetOrigin === originFromUrl(profile.verifyUrl)) return null;
  if (!previewOriginAllowed(targetOrigin, profile.previewOriginPatterns)) {
    throw new HttpError(409, profile.previewOriginPatterns.length
      ? `The verification target origin ${targetOrigin} does not match this authentication profile's preview origins, so its session cannot be used against it.`
      : `This authentication profile does not permit a preview origin override, so its session cannot be used against ${targetOrigin}. Configure its preview origins first.`);
  }
  return targetOrigin;
}

/**
 * The URL a repro run's browser proves its session against before the script runs.
 *
 * The profile's verify URL, or the finding's own URL when that is on the same origin -- and then
 * rebased onto the run's target build when there is one, through the same hardened
 * {@link previewVerifyUrl} discovery uses, so a verify path that reads as protocol-relative cannot
 * carry the session off the origin {@link reproPreviewOrigin} just allowed.
 */
export function reproVerifyUrl(
  profile: ReproAuthProfileOrigin,
  findingUrl: string | null,
  targetUrl: string | null
): string {
  const base = findingUrl && originFromUrl(findingUrl) === originFromUrl(profile.verifyUrl)
    ? findingUrl
    : profile.verifyUrl;
  const previewOrigin = reproPreviewOrigin(profile, targetUrl);
  return previewOrigin ? previewVerifyUrl(base, previewOrigin) : base;
}

async function startDiscoverySession(env: BugsprayBindings, raw: Record<string, unknown>) {
  const profileId = typeof raw.profileId === "string" ? raw.profileId.trim() : "";
  if (!profileId) throw badRequest("profileId is required.");
  let sourceRunId: string | null = null;
  if (raw.sourceRunId !== undefined) {
    if (typeof raw.sourceRunId !== "string" || !raw.sourceRunId.trim() || raw.sourceRunId.length > 200) {
      throw badRequest("sourceRunId must be a non-empty string of 200 characters or fewer.");
    }
    sourceRunId = raw.sourceRunId.trim();
  }
  const profile = await first(env.DB, "SELECT * FROM auth_profiles WHERE id = ?", [profileId]);
  if (!profile || (!profile.automatic_reauth_credentials && (profile.status !== "ready" || !profile.storage_state_object_key))) {
    throw badRequest("profileId must reference a ready profile or one with automatic reauthentication configured.");
  }
  if (profile.reauth_blocked_until && String(profile.reauth_blocked_until) > nowIso()) {
    throw new HttpError(429, `Automatic reauthentication is blocked until ${String(profile.reauth_blocked_until)}.`);
  }
  const applicationOrigin = raw.applicationUrl === undefined
    ? new URL(String(profile.verify_url)).origin
    : resolveDiscoveryApplicationOrigin(raw.applicationUrl, profile);
  const id = makeId("discovery");
  const token = makeRunnerToken();
  const tokenHash = await hashToken(token);
  const now = Date.now();
  const createdAt = new Date(now).toISOString();
  const tokenExpiresAt = new Date(now + RUNNER_TOKEN_TTL_MS).toISOString();
  const hardExpiresAt = new Date(now + DISCOVERY_HARD_TTL_MS).toISOString();
  const idleExpiresAt = hardExpiresAt;
  const inserted = await run(
    env.DB,
    `INSERT INTO discovery_sessions
      (id, auth_profile_id, source_run_id, application_origin, status, token_hash, token_expires_at, created_at,
       last_active_at, idle_expires_at, hard_expires_at)
     SELECT ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?
     WHERE (SELECT COUNT(*) FROM discovery_sessions
       WHERE status != 'finished' AND idle_expires_at > ? AND hard_expires_at > ?) < ?`,
    [
      id,
      profileId,
      sourceRunId,
      applicationOrigin,
      tokenHash,
      tokenExpiresAt,
      createdAt,
      createdAt,
      idleExpiresAt,
      hardExpiresAt,
      createdAt,
      createdAt,
      MAX_PENDING_DISCOVERY_SESSIONS
    ]
  );
  if (!Number(inserted.meta.changes || 0)) {
    throw new HttpError(429, `The discovery queue already contains ${MAX_PENDING_DISCOVERY_SESSIONS} sessions. Retry after one finishes.`);
  }
  try {
    await env.REPRO_QUEUE.send(runnerQueueMessage(env, { jobId: id, token }));
  } catch (error) {
    await run(env.DB, "DELETE FROM discovery_sessions WHERE id = ?", [id]);
    throw error;
  }
  return asDiscoverySession((await getDiscoverySession(env, id)));
}

async function readAutomaticReauth(env: BugsprayBindings, profile: Record<string, unknown>) {
  if (!profile.automatic_reauth_credentials ||
    (profile.reauth_blocked_until && String(profile.reauth_blocked_until) > nowIso())) return undefined;
  return {
    ...await decryptJson<{ username: string; password: string }>(
      env.BUGSPRAY_DATA_KEY,
      String(profile.automatic_reauth_credentials)
    ),
    allowedOrigins: parseAutomaticReauthOrigins(parseJson(profile.automatic_reauth_origins, []))
  };
}

async function persistWorkerAuthState(
  env: BugsprayBindings,
  profileId: string,
  state: unknown
) {
  const profile = await first(env.DB, "SELECT * FROM auth_profiles WHERE id = ?", [profileId]);
  if (!profile) throw new HttpError(404, "Authentication profile no longer exists.");
  validateStorageState(state);
  const objectKey = `auth/${profileId}/${crypto.randomUUID()}.json.enc`;
  await env.ARTIFACTS.put(
    objectKey,
    await encryptJson(env.BUGSPRAY_DATA_KEY, state),
    { httpMetadata: { contentType: "application/octet-stream" } }
  );
  const timestamp = nowIso();
  try {
    await run(
      env.DB,
      `UPDATE auth_profiles
       SET status = 'ready', error = NULL, storage_state_object_key = ?, last_validated_at = ?,
           reauth_failure_count = 0, reauth_blocked_until = NULL, updated_at = ?
       WHERE id = ?`,
      [objectKey, timestamp, timestamp, profileId]
    );
  } catch (error) {
    await env.ARTIFACTS.delete(objectKey);
    throw error;
  }
  const previousKey = profile.storage_state_object_key ? String(profile.storage_state_object_key) : null;
  if (previousKey && previousKey !== objectKey) await env.ARTIFACTS.delete(previousKey);
}

const PREVIEW_STATE_HELP = "Discovery state must be a storage state object with cookies and origins arrays.";

/**
 * Whether a stored cookie's scope reaches one host, by RFC 6265 domain-match.
 *
 * The leading-dot host-only distinction is deliberately ignored: a cookie recorded as
 * `syncly-dev.net` is treated as reaching `pr-1234.next.syncly-dev.net` just as `.syncly-dev.net`
 * is, so a writer that omits the dot cannot slip a parent-domain cookie past the filter. A scope
 * that cannot be read at all counts as reaching everything, which drops the cookie.
 */
function cookieReachesHost(domain: unknown, host: string) {
  if (typeof domain !== "string") return true;
  const scope = domain.replace(/^\./, "").trim().toLowerCase();
  if (!scope) return true;
  return host === scope || host.endsWith(`.${scope}`);
}

/**
 * Strip preview-owned state before an exclusive repro updates the shared authentication profile.
 *
 * `syncly-dev.net` is not a public suffix, so unreviewed pull-request code running on a preview
 * host can set `document.cookie = "x=y; Domain=.syncly-dev.net"`. Playwright captures that cookie
 * into the session's storage state; persisting it would put it on the shared profile, from which
 * every later session for that profile replays it against every `*.syncly-dev.net` host including
 * the identity provider. That is cookie-tossing into the IdP, laundered through the shared profile,
 * so filtering only `origins` (localStorage) left the more durable of the two channels wide open.
 *
 * Every cookie the preview host's own browser would receive is therefore dropped, which is exactly
 * the set the preview host could have written: its own host cookies and any parent-domain cookie
 * covering it. Sibling hosts survive -- the identity provider's session cookie in particular, which
 * the preview host cannot set and which the profile needs to keep working, including when
 * automatic reauthentication refreshed it during the session.
 *
 * Fails closed on any shape it cannot filter. Returning such a state unchanged would hand the
 * caller state that looks filtered but never was.
 */
export function withoutPreviewState(state: unknown, verifyOrigin: string, previewOrigin: string) {
  if (!state || typeof state !== "object" || Array.isArray(state)) throw badRequest(PREVIEW_STATE_HELP);
  const record = state as Record<string, unknown>;
  if (!Array.isArray(record.cookies) || !Array.isArray(record.origins)) throw badRequest(PREVIEW_STATE_HELP);
  if (!URL.canParse(previewOrigin) || !new URL(previewOrigin).hostname) {
    throw badRequest("Discovery session preview origin is unusable, so its state cannot be filtered.");
  }
  const previewHost = new URL(previewOrigin).hostname;
  return {
    ...record,
    cookies: record.cookies.filter((entry) =>
      !cookieReachesHost((entry as { domain?: unknown } | null)?.domain, previewHost)),
    origins: record.origins.filter((entry) => typeof (entry as { origin?: unknown } | null)?.origin === "string" &&
      (entry as { origin: string }).origin === verifyOrigin)
  };
}

async function requireActiveDiscoverySession(env: BugsprayBindings, sessionId: string) {
  const row = await getDiscoverySession(env, sessionId);
  const now = nowIso();
  if (row.status !== "running") throw new HttpError(409, `Discovery session is ${String(row.status)}.`);
  if (String(row.idle_expires_at) <= now || String(row.hard_expires_at) <= now) {
    throw new HttpError(410, "Discovery session has expired.");
  }
  return row;
}

async function touchDiscoverySession(env: BugsprayBindings, row: Record<string, unknown>) {
  const now = Date.now();
  const nextIdle = new Date(Math.min(now + DISCOVERY_IDLE_TTL_MS, Date.parse(String(row.hard_expires_at)))).toISOString();
  await run(
    env.DB,
    "UPDATE discovery_sessions SET last_active_at = ?, idle_expires_at = ? WHERE id = ? AND status = 'running'",
    [new Date(now).toISOString(), nextIdle, String(row.id)]
  );
}

async function discoveryResponse(response: Response) {
  const text = await response.text();
  let body: unknown = text;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    // Keep the response text in the error below.
  }
  if (!response.ok) {
    const message = body && typeof body === "object" && !Array.isArray(body) && typeof (body as { error?: unknown }).error === "string"
      ? String((body as { error: string }).error)
      : text || `Discovery browser returned ${response.status}.`;
    throw badRequest(message);
  }
  return body;
}

async function stageDiscoveryUpload(
  env: BugsprayBindings,
  sessionId: string,
  field: "screenshot" | "video",
  response: Response
) {
  if (!response.ok) await discoveryResponse(response);
  const mimeType = response.headers.get("content-type")?.split(";")[0] || "application/octet-stream";
  const extension = field === "screenshot" ? ".png" : ".webm";
  const filename = `${field}-${Date.now()}${extension}`;
  const declaredSize = Number(response.headers.get("content-length") || 0);
  if (declaredSize) validateFile(field, filename, mimeType, declaredSize);
  const bytes = new Uint8Array(await response.arrayBuffer());
  validateFile(field, filename, mimeType, bytes.length);
  const id = makeId("upload");
  const objectKey = `staged/${id}/${filename}`;
  await env.ARTIFACTS.put(objectKey, bytes, { httpMetadata: { contentType: mimeType } });
  try {
    await run(
      env.DB,
      `INSERT INTO staged_uploads
        (id, object_key, upload_id, field, filename, mime_type, size_bytes, status, expires_at, created_at, completed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'completed', ?, ?, ?)`,
      [
        id,
        objectKey,
        `discovery:${sessionId}`,
        field,
        filename,
        mimeType,
        bytes.length,
        new Date(Date.now() + 60 * 60 * 1000).toISOString(),
        nowIso(),
        nowIso()
      ]
    );
  } catch (error) {
    await env.ARTIFACTS.delete(objectKey);
    throw error;
  }
  return {
    uploadId: id,
    filename,
    mimeType,
    sizeBytes: bytes.length,
    ...(field === "screenshot" ? { dataBase64: Buffer.from(bytes).toString("base64") } : {})
  };
}

async function mcpFindingUploads(
  env: BugsprayBindings,
  inlineFiles: unknown,
  uploadIds: unknown,
  uploadedObjectKeys: string[]
) {
  const uploads: StoredUpload[] = [];
  if (Array.isArray(inlineFiles) && inlineFiles.length) {
    uploads.push(...await putInlineUploads(env, inlineFiles, uploadedObjectKeys));
  }
  if (Array.isArray(uploadIds) && uploadIds.length) {
    uploads.push(...await consumeStagedUploadRows(env, uploadIds));
  }
  if (!uploads.length) throw badRequest("A finding requires inlineFiles or uploadIds.");
  validateUploadCounts(uploads);
  return uploads;
}

type WorkerMcpActivityActor = FindingActivityActor & { email?: string };

/** Resolve a coverage read through the profile's existing application/preview permissions. */
async function resolveSurfaceCoverageScope(env: BugsprayBindings,
  input: { profileId: string; applicationUrl?: string }): Promise<SurfaceScope> {
  const profile = await first(env.DB, "SELECT * FROM auth_profiles WHERE id = ?", [input.profileId]);
  if (!profile) throw new HttpError(404, "Authentication profile not found.");
  const ownOrigin = new URL(String(profile.verify_url)).origin;
  if (input.applicationUrl) {
    const requested = new URL(input.applicationUrl);
    if (requested.username || requested.password) throw badRequest("applicationUrl must not contain credentials.");
    if (requested.origin !== ownOrigin) return {
      profileId: input.profileId, applicationOrigin: resolveDiscoveryApplicationOrigin(input.applicationUrl, profile)
    };
  }
  return { profileId: input.profileId, applicationOrigin: ownOrigin };
}

export function createWorkerMcpApiRequest(
  env: BugsprayBindings,
  discoveryControl?: DiscoveryContainerControl,
  actorRole?: TenantRole,
  activityActor: WorkerMcpActivityActor = { type: "service", id: "mcp-agent", name: "MCP agent" }
) {
  validateBindings(env);
  return async (pathname: string, init?: RequestInit): Promise<unknown> => {
    const url = new URL(`/api${pathname.startsWith("/") ? pathname : `/${pathname}`}`, env.QA_SUITE_PUBLIC_URL);
    const method = (init?.method || "GET").toUpperCase();
    if (actorRole && url.pathname !== "/api/mcp-activity" &&
      !tenantRoleAllowsRequest(actorRole, method, url.pathname)) {
      throw new HttpError(403, `The ${actorRole} bugspray role cannot perform ${method} ${url.pathname}.`);
    }

    if (suitePlanRoutePattern.test(url.pathname)) {
      if (method === "POST" && typeof init?.body === "string" && Buffer.byteLength(init.body, "utf8") > SUITE_PLAN_MAX_BYTES) throw new HttpError(413, "Plan submission exceeds 512 KiB.");
      return dispatchSuitePlanRoute(workerSuitePlanRuntime(env), method, url.pathname,
        Object.fromEntries(url.searchParams), method === "POST" ? parseMcpJsonBody(init?.body) : undefined);
    }
    const planningMatch = url.pathname.match(/^\/api\/suite-planning\/([^/]+)$/);
    if (method === "GET" && planningMatch) return workerSuitePlanningCoordinator(env).prepare(
      planningRouteInput(decodeRouteSegment(planningMatch[1]), Object.fromEntries(url.searchParams)));
    if (method === "GET" && url.pathname === "/api/findings/schema") return ingestionGuide();
    if (designRuleRoutePattern.test(url.pathname)) {
      // Hosted MCP reaches design rules in-process; service tokens (no member role) administer like admins.
      const service = createDesignRuleService(createD1CatalogStore(env.DB), {
        principal: `${activityActor.type}:${activityActor.id}`, author: activityActor.name, canWrite: actorRole !== "read_only",
        administer: !actorRole || actorRole === "admin" || actorRole === "owner", baseUrl: env.QA_SUITE_PUBLIC_URL
      }, { environment: () => env.BUGSPRAY_UI_REVIEW_PROJECTS, access: () => workerRuleRepositoryAccess(env) });
      return dispatchDesignRules(service, method, url.pathname, Object.fromEntries(url.searchParams), ["POST", "PATCH", "DELETE"].includes(method) ? parseMcpJsonBody(init?.body) : undefined);
    }
    if (blueprintRoutePattern.test(url.pathname)) {
      // Hosted MCP reaches blueprints in-process, like design rules; checks and selection need no write role.
      const blueprints = createBlueprints(createD1CatalogStore(env.DB), {
        principal: `${activityActor.type}:${activityActor.id}`, author: activityActor.name, canWrite: actorRole !== "read_only", baseUrl: env.QA_SUITE_PUBLIC_URL
      }, hostedBlueprintDependencies(env));
      return dispatchBlueprints(blueprints, method, url.pathname, Object.fromEntries(url.searchParams), ["POST", "PUT", "DELETE"].includes(method) ? parseMcpJsonBody(init?.body) : undefined);
    }
    if (catalogRoutePattern.test(url.pathname)) {
      if (method === "POST" && url.pathname.endsWith("/videos") && typeof init?.body === "string" && Buffer.byteLength(init.body, "utf8") > 40 * 1024 * 1024) throw new HttpError(413, "The video request must be at most 40 MiB.");
      const catalog = createCatalog(createD1CatalogStore(env.DB), {
        videoStorage: r2CatalogVideoStorage(env), downloadKey: env.QA_SUITE_TOKEN,
        principal: `${activityActor.type}:${activityActor.id}`, canWrite: actorRole !== "read_only", baseUrl: env.QA_SUITE_PUBLIC_URL
      });
      return dispatchCatalog(catalog, method, url.pathname, Object.fromEntries(url.searchParams), ["POST", "PATCH", "DELETE"].includes(method) ? parseMcpJsonBody(init?.body) : undefined);
    }
    if (method === "GET" && url.pathname === "/api/settings") {
      // The MCP guide needs only this public policy flag, not integration credentials/settings.
      const policy = await first(env.DB, "SELECT report_missing_features FROM settings WHERE id = 1");
      return { reportMissingFeatures: Boolean(Number(policy?.report_missing_features || 0)) };
    }
    if (method === "GET" && url.pathname === "/api/ingestion-stats") return getWorkerIngestionStats(env);
    if (method === "POST" && url.pathname === "/api/agent-feedback") {
      return submitAgentFeedback(env, parseMcpJsonBody(init?.body));
    }
    if (method === "GET" && url.pathname.startsWith("/api/agent-feedback/")) {
      return getAgentFeedback(env, decodeRouteSegment(url.pathname.slice("/api/agent-feedback/".length)));
    }
    if (method === "POST" && url.pathname === "/api/mcp-activity") {
      return submitMcpActivity(env, parseMcpJsonBody(init?.body));
    }
    if (method === "GET" && url.pathname === "/api/auth-profiles") {
      return {
        authProfiles: (await all(
          env.DB,
          `SELECT auth_profiles.*,
             (SELECT COUNT(*) FROM findings
              WHERE auth_profile_id = auth_profiles.id AND archived_at IS NULL) AS active_finding_count
           FROM auth_profiles
           ORDER BY name COLLATE NOCASE`
        )).map(asAuthProfile)
      };
    }
    if (method === "GET" && url.pathname.startsWith("/api/auth-profiles/")) {
      const profile = await getWorkerAuthProfile(env, decodeRouteSegment(url.pathname.slice("/api/auth-profiles/".length)));
      if (!profile) throw new HttpError(404, "Authentication profile not found.");
      return profile;
    }
    if (url.pathname === "/api/surface-coverage") {
      if (!isSurfaceCoverageEnabled(env)) throw new HttpError(404, "Surface coverage is disabled for this deployment.");
      if (method === "GET") {
        const input = parseSurfaceInput(surfaceReadSchema, { ...Object.fromEntries(url.searchParams),
          ...(url.searchParams.has("limit") ? { limit: Number(url.searchParams.get("limit")) } : {}) });
        return readSurfaceCoverage(env.DB, await resolveSurfaceCoverageScope(env, input), input);
      }
      if (method === "POST") return recordSurfaceCoverage(env.DB, parseMcpJsonBody(init?.body));
      if (method === "DELETE") {
        const input = parseSurfaceInput(surfaceForgetSchema, parseMcpJsonBody(init?.body));
        return forgetSurfaceCoverage(env.DB, await resolveSurfaceCoverageScope(env, input), input.ids);
      }
    }
    if (method === "POST" && url.pathname === "/api/discovery-sessions") {
      if (!discoveryControl) throw new HttpError(501, "Authenticated discovery is unavailable in this deployment.");
      return startDiscoverySession(env, parseMcpJsonBody(init?.body));
    }
    const discoveryMatch = url.pathname.match(/^\/api\/discovery-sessions\/([^/]+)(?:\/(action|screenshot|recording\/start|recording\/stop))?$/);
    if (discoveryMatch) {
      if (!discoveryControl) throw new HttpError(501, "Authenticated discovery is unavailable in this deployment.");
      const sessionId = decodeRouteSegment(discoveryMatch[1]);
      const operation = discoveryMatch[2] || "";
      if (method === "GET" && !operation) return discoverySessionStatus(env, discoveryControl, sessionId);
      if (method === "DELETE" && !operation) {
        const row = await getDiscoverySession(env, sessionId);
        if (row.status !== "finished") {
          const timestamp = nowIso();
          await run(
            env.DB,
            "UPDATE discovery_sessions SET status = 'finished', finished_at = ?, error = NULL WHERE id = ?",
            [timestamp, sessionId]
          );
          try {
            await discoveryControl.stop(sessionId);
          } catch (error) {
            console.error(`Could not stop discovery session ${sessionId}:`, error);
          }
          await wakeWorkerRunners(env);
        }
        await cleanupDiscoveryAuthState(env, sessionId);
        return { stopped: true, sessionId };
      }
      if (method === "POST" && operation) {
        const row = await requireActiveDiscoverySession(env, sessionId);
        let result: unknown;
        if (operation === "action") {
          result = await discoveryResponse(await requestDiscoveryContainer(env, discoveryControl, sessionId, "/action", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(parseMcpJsonBody(init?.body))
          }));
        } else if (operation === "recording/start") {
          result = await discoveryResponse(await requestDiscoveryContainer(
            env,
            discoveryControl,
            sessionId,
            "/recording/start",
            { method: "POST" }
          ));
        } else {
          const endpoint = operation === "screenshot" ? "/screenshot" : "/recording/stop";
          const field = operation === "screenshot" ? "screenshot" : "video";
          result = await stageDiscoveryUpload(
            env,
            sessionId,
            field,
            await requestDiscoveryContainer(env, discoveryControl, sessionId, endpoint, { method: "POST" })
          );
        }
        await touchDiscoverySession(env, row);
        return result;
      }
    }
    if (method === "GET" && url.pathname === "/api/findings") {
      return listWorkerFindings(env, url.searchParams);
    }
    if (method === "GET" && url.pathname.startsWith("/api/findings/")) {
      const view = url.searchParams.get("view");
      if (view !== null && view !== "full" && view !== "status") {
        throw badRequest('view must be "full" or "status".');
      }
      const findingId = decodeRouteSegment(url.pathname.slice("/api/findings/".length));
      const detail = view === "status"
        ? await getWorkerFindingStatus(env, findingId)
        : await getWorkerFindingDetail(env, findingId);
      if (!detail) throw new HttpError(404, "Finding not found.");
      return detail;
    }
    const findingUpdateMatch = url.pathname.match(/^\/api\/findings\/([^/]+)$/);
    if (method === "PATCH" && findingUpdateMatch) {
      const body = parseMcpJsonBody(init?.body);
      const assignmentUpdate = Object.hasOwn(body, "assigneeEmail");
      const severityUpdate = Object.hasOwn(body, "severity");
      const status = assignmentUpdate || severityUpdate ? "" : String(body.status);
      const hasFalsePositiveFeedback = !assignmentUpdate && !severityUpdate &&
        Object.hasOwn(body, "falsePositiveFeedback");
      const falsePositiveFeedback = typeof body.falsePositiveFeedback === "string"
        ? body.falsePositiveFeedback.trim()
        : body.falsePositiveFeedback;
      if (assignmentUpdate) {
        if (Object.keys(body).length !== 1) {
          throw badRequest("MCP agents must update a finding assignment separately from other fields.");
        }
      } else if (severityUpdate) {
        if (Object.keys(body).length !== 1) {
          throw badRequest("MCP agents must update finding severity separately from other fields.");
        }
      } else if (!MCP_SETTABLE_FINDING_STATUSES.some((candidate) => candidate === status) ||
          Object.keys(body).length !== (hasFalsePositiveFeedback ? 2 : 1) ||
          (hasFalsePositiveFeedback && falsePositiveFeedback !== null &&
            (typeof falsePositiveFeedback !== "string" || !falsePositiveFeedback)) ||
          (status === "dismissed" && typeof falsePositiveFeedback !== "string")) {
        throw badRequest("MCP agents may set status to open, in_progress, fixed, duplicate, or dismissed with non-empty falsePositiveFeedback; pass null with a non-dismissed status to withdraw feedback.");
      }
      const findingIdentifier = decodeRouteSegment(findingUpdateMatch[1]);
      let finding = await getWorkerFinding(env, findingIdentifier);
      if (!finding) throw new HttpError(404, "Finding not found.");
      if (assignmentUpdate) {
        return assignWorkerFinding(env, finding, body.assigneeEmail, activityActor);
      }
      if (severityUpdate) {
        const timestamp = nowIso();
        const severity = parseFindingFieldUpdates(body, finding, timestamp).severityUpdate!;
        try {
          await syncWorkerLinearIssuePriority(env, { ...finding, severity });
          await syncWorkerGitHubFindingIssue(env, { ...finding, severity });
          await env.DB.batch([
            findingChangeActivityStatement(env, {
              findingId: finding.id,
              kind: "severity_changed",
              actor: activityActor,
              toValue: severity,
              createdAt: timestamp
            }),
            statement(env.DB, "UPDATE findings SET severity = ?, updated_at = ? WHERE id = ?", [
              severity, timestamp, finding.id
            ])
          ]);
        } catch (error) {
          await reconcileWorkerFindingPriority(env, finding.id);
          throw error;
        }
        await reconcileWorkerFindingPriority(env, finding.id);
        return getWorkerFinding(env, finding.id);
      }
      if (status === "in_progress" && activityActor.type === "user" && activityActor.email) {
        finding = await assignWorkerFinding(env, finding, activityActor.email, activityActor);
      }
      const requestedStatus = status as FindingStatus;
      let statusCompensation: LinearIssueStatusCompensation | undefined;
      const recoverStatus = async (error: unknown) => {
        await Promise.all([
          recoverWorkerLinearIssueChanges(env, finding.id, false, false, true, statusCompensation, error),
          reconcileWorkerGitHubFindingIssue(env, finding.id)
        ]);
      };
      await withWorkerLinearIssueRecovery(async () => {
        statusCompensation = await syncWorkerLinearIssueStatus(env, { ...finding, status: requestedStatus });
        await syncWorkerGitHubFindingIssue(env, { ...finding, status: requestedStatus });
      }, recoverStatus);
      const updates = ["status = ?"];
      const values: SqlValue[] = [status];
      if (typeof falsePositiveFeedback === "string") {
        updates.push("false_positive_feedback = ?", "false_positive_feedback_deleted_at = NULL");
        values.push(falsePositiveFeedback);
      } else if (hasFalsePositiveFeedback) {
        updates.push("false_positive_feedback_deleted_at = ?");
        values.push(nowIso());
      }
      const timestamp = nowIso();
      updates.push("updated_at = ?");
      values.push(timestamp, finding.id);
      const statements: ReturnType<typeof statement>[] = [];
      statements.push(findingChangeActivityStatement(env, {
        findingId: finding.id,
        kind: "status_changed",
        actor: activityActor,
        toValue: requestedStatus,
        createdAt: timestamp,
        expectedStatus: finding.status
      }));
      statements.push(statement(env.DB, `UPDATE findings SET ${updates.join(", ")} WHERE id = ? AND status = ?`, [
        ...values,
        finding.status
      ]));
      const results = await withWorkerLinearIssueRecovery(() => env.DB.batch(statements), recoverStatus);
      const result = results.at(-1)!;
      if (!result.meta.changes) await throwWorkerStatusConflict(env, finding.id, statusCompensation);
      await Promise.all([
        reconcileWorkerLinearIssueStatus(env, finding.id),
        reconcileWorkerGitHubFindingIssue(env, finding.id)
      ]);
      const current = await getWorkerFinding(env, finding.id);
      requireExpectedFindingStatus(current?.status, requestedStatus);
      return current;
    }
    const draftWithdrawalMatch = url.pathname.match(/^\/api\/findings\/([^/]+)\/validation-draft$/);
    if (method === "DELETE" && draftWithdrawalMatch) {
      const findingId = decodeRouteSegment(draftWithdrawalMatch[1]);
      const result = await withdrawWorkerValidationDraft(env, findingId);
      await writeAuditEvent(env, "mcp-agent", "WITHDRAW_VALIDATION_DRAFT", `/api/findings/${result.id}`, 200);
      return result;
    }
    if (method === "POST" && url.pathname === "/api/findings") {
      const body = parseMcpJsonBody(init?.body);
      const artifactCount = (Array.isArray(body.inlineFiles) ? body.inlineFiles.length : 0) +
        (Array.isArray(body.uploadIds) ? body.uploadIds.length : 0);
      return submitFinding(env, body.metadata, artifactCount, {
        loadUploads: (uploadedObjectKeys) =>
          mcpFindingUploads(env, body.inlineFiles, body.uploadIds, uploadedObjectKeys),
        validateAuthSelection: (requiresAuth, authProfileId) =>
          validateWorkerAuthSelection(env, requiresAuth, authProfileId)
      });
    }
    if (method === "POST" && url.pathname === "/api/slack-retests") {
      return workerSlackRetests(env).request(parseMcpJsonBody(init?.body));
    }
    const reproMatch = url.pathname.match(/^\/api\/findings\/([^/]+)\/repro$/);
    if (method === "POST" && reproMatch) {
      return startWorkerFindingRepro(env, decodeRouteSegment(reproMatch[1]));
    }
    const fixVerificationMatch = url.pathname.match(/^\/api\/findings\/([^/]+)\/fix-verifications$/);
    if (method === "POST" && fixVerificationMatch) {
      return startWorkerFixVerification(
        env,
        decodeRouteSegment(fixVerificationMatch[1]),
        parseMcpJsonBody(init?.body)
      );
    }
    const replacementMatch = url.pathname.match(/^\/api\/findings\/([^/]+)\/repro-script$/);
    if (method === "POST" && replacementMatch) {
      const findingId = decodeRouteSegment(replacementMatch[1]);
      const body = parseMcpJsonBody(init?.body);
      const result = await replaceWorkerReproScript(env, findingId, body.reproScript);
      await writeAuditEvent(env, "mcp-agent", "REPLACE_REPRO_SCRIPT", `/api/findings/${result.id}`, 202);
      return result;
    }
    const validationMatch = url.pathname.match(/^\/api\/findings\/([^/]+)\/repro-validation$/);
    if (method === "POST" && validationMatch) {
      const body = parseMcpJsonBody(init?.body);
      return retryWorkerReproValidation(env, decodeRouteSegment(validationMatch[1]), body.reproScript, body.reproSteps);
    }
    throw new HttpError(404, `The hosted MCP API does not support ${method} ${url.pathname}.`);
  };
}

export async function createWorkerArtifactResponse(request: Request, env: BugsprayBindings) {
  try {
    return await handleWorkerArtifactRequest(request, env);
  } catch (error) {
    const status = error instanceof HttpError ? error.status : 500;
    const message = error instanceof Error ? error.message : String(error);
    if (status >= 500) {
      writeStructuredError("http_request_failed", error, {
        requestId: requestIdFromHeader(request.headers.get("x-request-id") || undefined),
        tenantId: env.BUGSPRAY_TENANT_ID,
        method: request.method,
        path: "/api/artifacts/:id",
        status
      });
    }
    return artifactError(status, status >= 500 ? "Bugspray could not load this artifact." : message);
  }
}

async function handleWorkerArtifactRequest(request: Request, env: BugsprayBindings) {
  if (!["GET", "HEAD"].includes(request.method)) {
    return artifactError(405, "Method not allowed.", { Allow: "GET, HEAD" });
  }
  if (!await requestHasReadAccess(
    request,
    env.BUGSPRAY_ADMIN_PASSWORD || "",
    env.QA_SUITE_TOKEN,
    accessVerifier(env),
    (token, method, pathname) => authenticateManagedServiceToken(env, token, method, pathname)
  )) {
    return artifactError(401, "Sign in to bugspray or provide a valid service token.");
  }

  const url = new URL(request.url);
  const artifactId = artifactDownloadTarget(url.pathname)?.artifactId;
  if (!artifactId) return artifactError(400, "The requested ID is invalid.");
  const row = await first(env.DB, "SELECT * FROM artifacts WHERE id = ?", [artifactId]);
  if (!row) return artifactError(404, "Artifact not found.");
  if (!row.object_key) return artifactError(410, "This legacy artifact has not been imported into R2.");

  const size = Number(row.size_bytes);
  const range = parseByteRange(request.headers.get("range") || undefined, size);
  const object = await env.ARTIFACTS.get(String(row.object_key), range ? { range } : undefined);
  if (!object) return artifactError(404, "Artifact object not found.");

  const headers = new Headers({
    "Accept-Ranges": "bytes",
    "Cache-Control": "no-store",
    "Content-Length": String(range ? range.length : object.size),
    "Content-Type": row.mime_type && row.mime_type !== "application/octet-stream"
      ? String(row.mime_type)
      : inferredMimeType(String(row.kind) as ArtifactKind, String(row.filename)) || "application/octet-stream",
    ETag: object.httpEtag
  });
  if (range) headers.set("Content-Range", `bytes ${range.offset}-${range.offset + range.length - 1}/${size}`);
  if (url.searchParams.get("download") === "1") {
    headers.set("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(String(row.filename))}`);
  }
  return new Response(request.method === "HEAD" ? null : object.body, {
    status: range ? 206 : 200,
    headers
  });
}

function artifactError(status: number, message: string, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: { "Cache-Control": "no-store", "Content-Type": "application/json", ...headers }
  });
}

function parseMcpJsonBody(body: BodyInit | null | undefined): Record<string, unknown> {
  if (typeof body !== "string") throw badRequest("The hosted MCP request body must be JSON.");
  try {
    const parsed = JSON.parse(body) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    return parsed as Record<string, unknown>;
  } catch {
    throw badRequest("The hosted MCP request body must be a JSON object.");
  }
}

function decodeRouteSegment(value: string) {
  try {
    const decoded = decodeURIComponent(value);
    if (!decoded || decoded.includes("/")) throw new Error("invalid route segment");
    return decoded;
  } catch {
    throw badRequest("The requested ID is invalid.");
  }
}

type AppDependencies = {
  getFinding: (id: string) => Promise<Finding | null>;
  getAuthProfile: (id: string) => Promise<AuthProfile | null>;
  getSettings: () => Promise<Settings>;
  listArtifacts: (where: string, values?: SqlValue[]) => Promise<Artifact[]>;
  validateAuthSelection: (requiresAuth: boolean, authProfileId: string | null) => Promise<void>;
  stopRunnerJob: (jobId: string) => Promise<void>;
};

function registerApplicationRoutes(
  app: express.Express,
  env: BugsprayBindings,
  upload: multer.Multer,
  dependencies: AppDependencies
) {
  const { getFinding, getAuthProfile, getSettings, listArtifacts, validateAuthSelection } = dependencies;

  app.get("/api/operational-health", asyncRoute(async (_req, res) => {
    const health = await readOperationalHealth(env, { checkArtifacts: true });
    res.status(health.ok ? 200 : 503).json(health);
  }));

  app.get("/api/admin/metrics", asyncRoute(async (_req, res) => {
    res.json(await getWorkerAdminMetrics(env));
  }));

  app.get("/api/members", asyncRoute(async (_req, res) => {
    const members = (await all(env.DB, "SELECT * FROM tenant_memberships ORDER BY email COLLATE NOCASE"))
      .map(asTenantMember);
    res.json({ members });
  }));

  app.get("/api/audit-events", asyncRoute(async (_req, res) => {
    res.json({
      events: await all(env.DB, "SELECT * FROM audit_events ORDER BY created_at DESC LIMIT 200")
    });
  }));

  app.get("/api/service-tokens", asyncRoute(async (_req, res) => {
    const tokens = (await all(env.DB, "SELECT * FROM service_tokens ORDER BY created_at DESC")).map(asServiceToken);
    res.json({ tokens });
  }));

  app.post("/api/service-tokens", asyncRoute(async (req, res) => {
    const name = typeof req.body.name === "string" ? req.body.name.trim() : "";
    if (!name || name.length > 100 || /[\u0000-\u001f\u007f]/.test(name)) {
      throw badRequest("name must contain between 1 and 100 printable characters.");
    }
    if (await first(env.DB, "SELECT 1 AS found FROM service_tokens WHERE name = ? COLLATE NOCASE", [name])) {
      throw new HttpError(409, "A service token with that name already exists.");
    }
    const scopes = requiredServiceTokenScopes(req.body.scopes);
    const createdAt = nowIso();
    const expiresAt = serviceTokenExpiration(req.body.expiresAt);
    const id = makeId("token");
    const plaintext = `bs_${env.BUGSPRAY_TENANT_ID}_${crypto.randomUUID().replaceAll("-", "")}${crypto.randomUUID().replaceAll("-", "")}`;
    await env.DB.batch([
      statement(
        env.DB,
        `INSERT INTO service_tokens
          (id, name, token_hash, scopes, expires_at, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [id, name, await hashToken(plaintext), JSON.stringify(scopes), expiresAt, responseActor(res), createdAt]
      ),
      auditStatement(env, responseActor(res), "CREATE_SERVICE_TOKEN", `/api/service-tokens/${id}`, 201)
    ]);
    const token = asServiceToken((await first(env.DB, "SELECT * FROM service_tokens WHERE id = ?", [id]))!);
    res.status(201).json({ token, plaintext });
  }));

  app.delete("/api/service-tokens/:id", asyncRoute(async (req, res) => {
    const id = routeParam(req.params.id);
    const existing = await first(env.DB, "SELECT * FROM service_tokens WHERE id = ?", [id]);
    if (!existing) throw new HttpError(404, "Service token not found.");
    await env.DB.batch([
      statement(env.DB, "UPDATE service_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?", [nowIso(), id]),
      auditStatement(env, responseActor(res), "REVOKE_SERVICE_TOKEN", `/api/service-tokens/${id}`, 200)
    ]);
    res.json(asServiceToken((await first(env.DB, "SELECT * FROM service_tokens WHERE id = ?", [id]))!));
  }));

  app.post("/api/members", asyncRoute(async (req, res) => {
    const email = requiredEmail(req.body.email);
    const role = requiredProductManagedTenantRole(req.body.role);
    if (await first(env.DB, "SELECT 1 AS found FROM tenant_memberships WHERE email = ? COLLATE NOCASE", [email])) {
      throw new HttpError(409, "That email is already a tenant member.");
    }
    const timestamp = nowIso();
    await env.DB.batch([
      statement(
        env.DB,
        "INSERT INTO tenant_memberships (email, role, created_at, updated_at) VALUES (?, ?, ?, ?)",
        [email, role, timestamp, timestamp]
      ),
      auditStatement(env, responseActor(res), "CREATE_MEMBER", `/api/members/${email}`, 201)
    ]);
    res.status(201).json(asTenantMember((await first(env.DB, "SELECT * FROM tenant_memberships WHERE email = ?", [email]))!));
  }));

  app.put("/api/members/:email/github", asyncRoute(async (req, res) => {
    // Require an interactive owner even if the request came through a service adapter.
    const identity = res.locals.bugsprayIdentity as AccessIdentity | undefined;
    if (!identity || (identity.role !== "owner" && !(identity.id === "password-admin" && !identity.email))) {
      throw new HttpError(403, "Only a workspace owner can link GitHub accounts.");
    }
    const email = requiredEmail(routeParam(req.params.email));
    const githubUserId = req.body?.githubUserId;
    if (githubUserId !== null && (!Number.isSafeInteger(githubUserId) || githubUserId < 1)) {
      throw badRequest("githubUserId must be a positive GitHub account ID, or null to unlink.");
    }
    if (!await first(env.DB, "SELECT 1 FROM tenant_memberships WHERE email = ?", [email])) {
      throw new HttpError(404, "Tenant member not found.");
    }
    const workspace = env.BUGSPRAY_TENANT_ID;
    if (githubUserId && await first(env.DB,
      "SELECT 1 FROM preflight_members WHERE workspace_id = ? AND github_user_id = ? AND email <> ?",
      [workspace, githubUserId, email])) throw new HttpError(409, "That GitHub account is already linked.");
    await env.DB.batch([
      githubUserId === null
        ? statement(env.DB, "DELETE FROM preflight_members WHERE workspace_id = ? AND email = ?", [workspace, email])
        : statement(env.DB, `INSERT INTO preflight_members (workspace_id, email, github_user_id) VALUES (?, ?, ?)
            ON CONFLICT(workspace_id, email) DO UPDATE SET github_user_id = excluded.github_user_id`, [workspace, email, githubUserId]),
      auditStatement(env, responseActor(res), githubUserId === null ? "UNLINK_GITHUB_MEMBER" : "LINK_GITHUB_MEMBER",
        `/api/members/${email}/github`, 200)
    ]);
    res.json({ email, githubUserId });
  }));

  app.patch("/api/members/:email", asyncRoute(async (req, res) => {
    const email = requiredEmail(routeParam(req.params.email));
    const role = requiredProductManagedTenantRole(req.body.role);
    await requireProductManagedMember(env, email);
    await env.DB.batch([
      statement(env.DB, "UPDATE tenant_memberships SET role = ?, updated_at = ? WHERE email = ? COLLATE NOCASE", [
        role,
        nowIso(),
        email
      ]),
      auditStatement(env, responseActor(res), "UPDATE_MEMBER", `/api/members/${email}`, 200)
    ]);
    res.json(asTenantMember((await first(env.DB, "SELECT * FROM tenant_memberships WHERE email = ?", [email]))!));
  }));

  app.delete("/api/members/:email", asyncRoute(async (req, res) => {
    const email = requiredEmail(routeParam(req.params.email));
    await requireProductManagedMember(env, email);
    const revokedAt = nowIso();
    await env.DB.batch([
      statement(env.DB, "DELETE FROM tenant_memberships WHERE email = ? COLLATE NOCASE", [email]),
      statement(
        env.DB,
        "UPDATE mcp_oauth_access_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE actor_email = ? COLLATE NOCASE",
        [revokedAt, email]
      ),
      statement(env.DB, "DELETE FROM mcp_oauth_refresh_tokens WHERE actor_email = ? COLLATE NOCASE", [email]),
      statement(env.DB, "DELETE FROM mcp_oauth_authorization_codes WHERE actor_email = ? COLLATE NOCASE", [email]),
      statement(env.DB, "DELETE FROM mcp_oauth_authorization_requests WHERE actor_email = ? COLLATE NOCASE", [email]),
      auditStatement(env, responseActor(res), "DELETE_MEMBER", `/api/members/${email}`, 200)
    ]);
    res.json({ deleted: true });
  }));

  app.get("/api/auth-profiles", asyncRoute(async (_req, res) => {
    const profiles = (await all(
      env.DB,
      `SELECT auth_profiles.*,
         (SELECT COUNT(*) FROM findings
          WHERE auth_profile_id = auth_profiles.id AND archived_at IS NULL) AS active_finding_count
       FROM auth_profiles
       ORDER BY name COLLATE NOCASE`
    )).map(asAuthProfile);
    res.json({ authProfiles: profiles });
  }));

  app.get("/api/auth-profiles/:id", asyncRoute(async (req, res) => {
    const profile = await getAuthProfile(routeParam(req.params.id));
    if (!profile) return res.status(404).json({ error: "Authentication profile not found." });
    res.json(profile);
  }));

  app.post("/api/auth-profiles", asyncRoute(async (req, res) => {
    if (typeof req.body.name !== "string" || !req.body.name.trim()) throw badRequest("name is required.");
    const name = req.body.name.trim();
    if (name.length > 80) throw badRequest("name must be 80 characters or fewer.");
    if (/[\u0000-\u001f\u007f]/.test(name)) throw badRequest("name must not contain control characters.");
    if (await first(env.DB, "SELECT 1 AS found FROM auth_profiles WHERE name = ? COLLATE NOCASE", [name])) {
      throw new HttpError(409, "An authentication profile with that name already exists.");
    }
    const id = makeId("auth");
    const timestamp = nowIso();
    await run(
      env.DB,
      `INSERT INTO auth_profiles
        (id, name, login_url, verify_url, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'not_authenticated', ?, ?)`,
      [
        id,
        name,
        requiredHttpUrl(req.body.loginUrl, "loginUrl"),
        requiredHttpUrl(req.body.verifyUrl, "verifyUrl"),
        timestamp,
        timestamp
      ]
    );
    await writeAuditEvent(env, responseActor(res), "CREATE_AUTH_PROFILE", `/api/auth-profiles/${id}`, 201);
    res.status(201).json(await getAuthProfile(id));
  }));

  app.put("/api/auth-profiles/:id/preview-origins", asyncRoute(async (req, res) => {
    const profileId = routeParam(req.params.id);
    if (!await first(env.DB, "SELECT 1 AS found FROM auth_profiles WHERE id = ?", [profileId])) {
      return res.status(404).json({ error: "Authentication profile not found." });
    }
    const patterns = parsePreviewOriginPatterns(req.body?.previewOriginPatterns);
    await env.DB.batch([
      statement(
        env.DB,
        "UPDATE auth_profiles SET preview_origin_patterns = ?, updated_at = ? WHERE id = ?",
        [JSON.stringify(patterns), nowIso(), profileId]
      ),
      auditStatement(
        env,
        responseActor(res),
        "CONFIGURE_PREVIEW_ORIGINS",
        `/api/auth-profiles/${profileId}`,
        200
      )
    ]);
    res.json(await getAuthProfile(profileId));
  }));

  app.put("/api/auth-profiles/:id/automatic-reauth", asyncRoute(async (req, res) => {
    const profileId = routeParam(req.params.id);
    if (!await first(env.DB, "SELECT 1 AS found FROM auth_profiles WHERE id = ?", [profileId])) {
      return res.status(404).json({ error: "Authentication profile not found." });
    }
    const credentials = parseAutomaticReauthCredentials(req.body);
    const allowedOrigins = parseAutomaticReauthOrigins(req.body.allowedOrigins);
    await env.DB.batch([
      statement(
        env.DB,
        `UPDATE auth_profiles
         SET automatic_reauth_credentials = ?, automatic_reauth_origins = ?,
             reauth_failure_count = 0, reauth_blocked_until = NULL, error = NULL, updated_at = ?
         WHERE id = ?`,
        [
          await encryptJson(env.BUGSPRAY_DATA_KEY, credentials),
          JSON.stringify(allowedOrigins),
          nowIso(),
          profileId
        ]
      ),
      auditStatement(
        env,
        responseActor(res),
        "CONFIGURE_AUTOMATIC_REAUTH",
        `/api/auth-profiles/${profileId}`,
        200
      )
    ]);
    res.json(await getAuthProfile(profileId));
  }));

  app.delete("/api/auth-profiles/:id/automatic-reauth", asyncRoute(async (req, res) => {
    const profileId = routeParam(req.params.id);
    if (!await first(env.DB, "SELECT 1 AS found FROM auth_profiles WHERE id = ?", [profileId])) {
      return res.status(404).json({ error: "Authentication profile not found." });
    }
    await env.DB.batch([
      statement(
        env.DB,
        `UPDATE auth_profiles
         SET automatic_reauth_credentials = NULL, automatic_reauth_origins = '[]',
             reauth_failure_count = 0, reauth_blocked_until = NULL, updated_at = ?
         WHERE id = ?`,
        [nowIso(), profileId]
      ),
      auditStatement(
        env,
        responseActor(res),
        "DISABLE_AUTOMATIC_REAUTH",
        `/api/auth-profiles/${profileId}`,
        200
      )
    ]);
    res.json(await getAuthProfile(profileId));
  }));

  app.delete("/api/auth-profiles/:id", asyncRoute(async (req, res) => {
    const profileId = routeParam(req.params.id);
    const profileRow = await first(env.DB, "SELECT * FROM auth_profiles WHERE id = ?", [profileId]);
    if (!profileRow) return res.status(404).json({ error: "Authentication profile not found." });
    const references = await first<{ count: number }>(
      env.DB,
      "SELECT COUNT(*) AS count FROM findings WHERE auth_profile_id = ? AND archived_at IS NULL",
      [profileId]
    );
    const activeFindingCount = Number(references?.count || 0);
    let replacementProfileId: string | null = null;
    if (req.body?.replacementProfileId !== undefined) {
      if (typeof req.body.replacementProfileId !== "string" || !req.body.replacementProfileId.trim()) {
        throw badRequest("replacementProfileId must be a non-empty string.");
      }
      replacementProfileId = req.body.replacementProfileId.trim();
    }
    if (activeFindingCount > 0) {
      if (!replacementProfileId) {
        throw new HttpError(
          409,
          `Select a replacement profile for the ${activeFindingCount} active finding${activeFindingCount === 1 ? "" : "s"} using this profile.`
        );
      }
      if (replacementProfileId === profileId) {
        throw badRequest("replacementProfileId must identify a different authentication profile.");
      }
      if (!await getAuthProfile(replacementProfileId)) {
        throw badRequest("replacementProfileId does not identify a configured authentication profile.");
      }
    }
    await env.DB.batch([
      ...(replacementProfileId ? [statement(
        env.DB,
        "UPDATE findings SET auth_profile_id = ?, updated_at = ? WHERE auth_profile_id = ? AND archived_at IS NULL",
        [replacementProfileId, nowIso(), profileId]
      )] : []),
      statement(
        env.DB,
        "UPDATE findings SET auth_profile_id = NULL, updated_at = ? WHERE auth_profile_id = ? AND archived_at IS NOT NULL",
        [nowIso(), profileId]
      ),
      statement(env.DB, "DELETE FROM auth_profiles WHERE id = ?", [profileId])
    ]);
    if (profileRow.storage_state_object_key) await env.ARTIFACTS.delete(String(profileRow.storage_state_object_key));
    await writeAuditEvent(env, responseActor(res), "DELETE_AUTH_PROFILE", `/api/auth-profiles/${profileId}`, 200);
    res.json({ deleted: true, reassignedFindingCount: activeFindingCount });
  }));

  app.post("/api/auth-profiles/:id/authenticate", (_req, res) => {
    res.status(409).json({
      error: "This deployment cannot open a local browser. Authenticate through the bugspray MCP server."
    });
  });

  app.put("/api/auth-profiles/:id/storage-state", asyncRoute(async (req, res) => {
    const profile = await getAuthProfile(routeParam(req.params.id));
    if (!profile) return res.status(404).json({ error: "Authentication profile not found." });
    validateStorageState(req.body);
    const job = await createRunnerJob(env, { kind: "validate_auth", authProfileId: profile.id });
    await env.ARTIFACTS.put(
      `auth-pending/${job.jobId}.json.enc`,
      await encryptJson(env.BUGSPRAY_DATA_KEY, req.body),
      { httpMetadata: { contentType: "application/octet-stream" } }
    );
    await run(
      env.DB,
      "UPDATE auth_profiles SET status = 'authenticating', error = NULL, updated_at = ? WHERE id = ?",
      [nowIso(), profile.id]
    );
    await env.REPRO_QUEUE.send(runnerQueueMessage(env, job));
    await writeAuditEvent(env, responseActor(res), "UPLOAD_AUTH_STATE", `/api/auth-profiles/${profile.id}`, 202);
    res.status(202).json(await getAuthProfile(profile.id));
  }));

  app.post("/api/auth-profiles/:id/validate", asyncRoute(async (req, res) => {
    const profileId = routeParam(req.params.id);
    const row = await first(env.DB, "SELECT * FROM auth_profiles WHERE id = ?", [profileId]);
    if (!row) return res.status(404).json({ error: "Authentication profile not found." });
    if (!row.storage_state_object_key) throw new HttpError(409, "Authenticate this profile before validating it.");
    const job = await createRunnerJob(env, { kind: "validate_auth", authProfileId: profileId });
    await run(
      env.DB,
      "UPDATE auth_profiles SET status = 'authenticating', error = NULL, updated_at = ? WHERE id = ?",
      [nowIso(), profileId]
    );
    await env.REPRO_QUEUE.send(runnerQueueMessage(env, job));
    await writeAuditEvent(env, responseActor(res), "VALIDATE_AUTH_PROFILE", `/api/auth-profiles/${profileId}`, 202);
    res.status(202).json(await getAuthProfile(profileId));
  }));

  async function githubReconnectBroker(res: express.Response) {
    if (!canManageSuiteDiscovery(res.locals) || res.locals.bugsprayServiceToken)
      throw new HttpError(403, "A workspace administrator must reconnect GitHub.");
    const broker = await readIntegrationBrokerConfig(env);
    if (!broker) throw new HttpError(409, "GitHub reconnection requires the integration broker.");
    return broker;
  }

  app.get("/api/integrations/github/installations", asyncRoute(async (_req, res) => {
    const broker = await githubReconnectBroker(res);
    res.setHeader("Cache-Control", "no-store");
    res.json(await brokerRequest(broker, "/internal/github/installations", env.BUGSPRAY_TENANT_ID, {}));
  }));

  app.post("/api/integrations/github/reconnect", asyncRoute(async (req, res) => {
    const broker = await githubReconnectBroker(res);
    const { id, account } = req.body ?? {};
    if (!Number.isSafeInteger(id) || id < 1 || typeof account !== "string" || !account || account.length > 100)
      throw badRequest("Choose a GitHub installation.");
    const verified = await brokerRequest<{ id: number; account: string }>(broker, "/internal/github/reconnect",
      env.BUGSPRAY_TENANT_ID, { installationId: id, account }, { preserveSafeClientErrors: true });
    if (verified.id !== id || verified.account !== account) throw new HttpError(409, "Refresh the GitHub installation list.");
    // Never replace another admin's connection or let an outstanding installer callback overwrite this choice.
    const updated = await run(env.DB, `UPDATE settings SET github_installation_id = ?, github_account = ?,
      github_repository_id = NULL, github_repository = '', auto_create_github_issues = 0,
      github_setup_state_hash = NULL, github_setup_state_expires_at = NULL
      WHERE id = 1 AND github_installation_id IS NULL`, [id, verified.account]);
    if (!updated.meta.changes) throw new HttpError(409, "GitHub is already connected. Reload Settings.");
    await writeAuditEventBestEffort(env, responseActor(res), "RECONNECT_GITHUB", String(id), 200);
    res.set("Cache-Control", "no-store").json(await getSettings());
  }));

  app.get("/api/integrations/github/install", asyncRoute(async (_req, res) => {
    const broker = await readIntegrationBrokerConfig(env);
    const config = githubAppConfig(env);
    if (!broker && !config) throw new HttpError(409, "Configure the Bugspray integration broker or GitHub App first.");
    const state = `${crypto.randomUUID()}${crypto.randomUUID()}`.replaceAll("-", "");
    await run(
      env.DB,
      "UPDATE settings SET github_setup_state_hash = ?, github_setup_state_expires_at = ? WHERE id = 1",
      [await hashGitHubState(state), Date.now() + GITHUB_SETUP_STATE_TTL_MS]
    );
    await writeAuditEvent(env, responseActor(res), "START_GITHUB_CONNECT", "/api/integrations/github", 302);
    if (broker) {
      const result = await brokerRequest<{ url: string }>(broker, "/internal/github/authorize", env.BUGSPRAY_TENANT_ID, {
        actor: responseActor(res),
        state
      });
      return res.redirect(302, result.url);
    }
    res.redirect(302, githubInstallationUrl(config!, state));
  }));

  app.get("/api/integrations/github/repositories", asyncRoute(async (_req, res) => {
    const broker = await readIntegrationBrokerConfig(env);
    const config = githubAppConfig(env);
    const settings = await first(env.DB, "SELECT github_installation_id FROM settings WHERE id = 1");
    const installationId = Number(settings?.github_installation_id);
    if ((!config && !broker) || !Number.isSafeInteger(installationId) || installationId < 1) {
      throw new HttpError(409, "Connect the Bugspray GitHub App first.");
    }
    if (broker) {
      return res.json(await brokerRequest<{ repositories: GitHubRepository[] }>(
        broker,
        "/internal/github/repositories",
        env.BUGSPRAY_TENANT_ID,
        { installationId }
      ));
    }
    res.json({ repositories: await listGitHubRepositories(config!, installationId) });
  }));

  app.delete("/api/integrations/github", asyncRoute(async (_req, res) => {
    await run(
      env.DB,
      `UPDATE settings
       SET github_installation_id = NULL, github_account = '', github_repository_id = NULL,
           github_repository = '', auto_create_github_issues = 0,
           github_setup_state_hash = NULL, github_setup_state_expires_at = NULL
       WHERE id = 1`
    );
    await writeAuditEvent(env, responseActor(res), "DISCONNECT_GITHUB", "/api/integrations/github", 200);
    res.json(await getSettings());
  }));

  app.get("/api/integrations/slack/install", asyncRoute(async (_req, res) => {
    const broker = await readIntegrationBrokerConfig(env);
    const config = slackConfig(env);
    if (!broker && !config) throw new HttpError(409, "Configure the Bugspray integration broker or Slack app first.");
    const state = `${crypto.randomUUID()}${crypto.randomUUID()}`.replaceAll("-", "");
    await run(
      env.DB,
      "UPDATE settings SET slack_setup_state_hash = ?, slack_setup_state_expires_at = ? WHERE id = 1",
      [await hashToken(state), Date.now() + SLACK_SETUP_STATE_TTL_MS]
    );
    await writeAuditEvent(env, responseActor(res), "START_SLACK_CONNECT", "/api/integrations/slack", 302);
    if (broker) {
      const result = await brokerRequest<{ url: string }>(broker, "/internal/slack/authorize", env.BUGSPRAY_TENANT_ID, {
        actor: responseActor(res),
        state,
        mentions: Boolean(env.BUGSPRAY_SLACK_AGENT_EVENTS_URL?.trim())
      });
      return res.redirect(302, result.url);
    }
    res.redirect(302, slackAuthorizationUrl(
      config!,
      `${env.QA_SUITE_PUBLIC_URL}/api/integrations/slack/callback`,
      state,
      Boolean(env.BUGSPRAY_SLACK_AGENT_EVENTS_URL?.trim())
    ));
  }));

  app.get("/api/integrations/slack/channels", asyncRoute(async (_req, res) => {
    const settings = await first(env.DB, "SELECT slack_access_token FROM settings WHERE id = 1");
    const encryptedToken = String(settings?.slack_access_token || "");
    if (!encryptedToken) throw new HttpError(409, "Connect Slack first.");
    const accessToken = await decryptJson<string>(env.BUGSPRAY_DATA_KEY, encryptedToken);
    res.json({ channels: await listSlackChannels(slackApiUrl(env), accessToken) });
  }));

  app.delete("/api/integrations/slack", asyncRoute(async (_req, res) => {
    await run(
      env.DB,
      `UPDATE settings
       SET slack_access_token = NULL, slack_team_id = '', slack_team_name = '',
           slack_channel_id = NULL, slack_channel_name = '',
           slack_setup_state_hash = NULL, slack_setup_state_expires_at = NULL
       WHERE id = 1`
    );
    await writeAuditEvent(env, responseActor(res), "DISCONNECT_SLACK", "/api/integrations/slack", 200);
    res.json(await getSettings());
  }));

  app.get("/api/integrations/linear/install", asyncRoute(async (_req, res) => {
    const broker = await readIntegrationBrokerConfig(env);
    const config = linearConfig(env);
    if (!broker && !config) throw new HttpError(409, "Configure the Bugspray integration broker or Linear OAuth app first.");
    const state = `${crypto.randomUUID()}${crypto.randomUUID()}`.replaceAll("-", "");
    await run(
      env.DB,
      "UPDATE settings SET linear_setup_state_hash = ?, linear_setup_state_expires_at = ? WHERE id = 1",
      [await hashToken(state), Date.now() + LINEAR_SETUP_STATE_TTL_MS]
    );
    await writeAuditEvent(env, responseActor(res), "START_LINEAR_CONNECT", "/api/integrations/linear", 302);
    if (broker) {
      const result = await brokerRequest<{ url: string }>(broker, "/internal/linear/authorize", env.BUGSPRAY_TENANT_ID, {
        actor: responseActor(res),
        state
      });
      return res.redirect(302, result.url);
    }
    res.redirect(302, linearAuthorizationUrl(
      config!,
      `${env.QA_SUITE_PUBLIC_URL}/api/integrations/linear/callback`,
      state
    ));
  }));

  app.get("/api/integrations/linear/teams", asyncRoute(async (_req, res) => {
    res.json({ teams: await listLinearTeams(linearApiUrl(env), `Bearer ${await linearAccessToken(env)}`) });
  }));

  app.delete("/api/integrations/linear", asyncRoute(async (_req, res) => {
    const row = await first(env.DB, "SELECT linear_oauth_tokens, linear_workspace_id FROM settings WHERE id = 1");
    const encryptedTokens = String(row?.linear_oauth_tokens || "");
    const workspaceId = String(row?.linear_workspace_id || "");
    if (encryptedTokens) {
      const tokens = await decryptJson<LinearOAuthTokens>(env.BUGSPRAY_DATA_KEY, encryptedTokens);
      const broker = await readIntegrationBrokerConfig(env);
      if (broker) {
        await brokerRequest(broker, "/internal/linear/revoke", env.BUGSPRAY_TENANT_ID, {
          accessToken: tokens.accessToken,
          refreshToken: tokens.refreshToken,
          workspaceId
        });
      } else {
        const config = linearConfig(env);
        if (!config) throw new HttpError(409, "Restore the Linear OAuth deployment secrets before disconnecting.");
        await revokeLinearTokens(config, tokens);
      }
    }
    await run(
      env.DB,
      `UPDATE settings
       SET linear_oauth_tokens = NULL, linear_workspace_id = '', linear_workspace_name = '', linear_app_user_id = '',
           linear_team_id = '', linear_team_name = '', auto_create_linear_issues = 0,
           linear_setup_state_hash = NULL, linear_setup_state_expires_at = NULL
       WHERE id = 1`
    );
    await writeAuditEvent(env, responseActor(res), "DISCONNECT_LINEAR", "/api/integrations/linear", 200);
    res.json(await getSettings());
  }));

  app.get("/api/settings", asyncRoute(async (_req, res) => res.json(await getSettings())));

  app.patch("/api/settings", asyncRoute(async (req, res) => {
    const current = await getSettings();
    const broker = await readIntegrationBrokerConfig(env);
    const { appBaseUrl, timeout, automatic } = workerSettings.resolveSettingsBasics(
      req.body,
      current,
      MAX_REPRO_TIMEOUT_SECONDS
    );
    const prPreviewUrlTemplate = workerSettings.prPreviewUrlTemplateSetting(
      req.body.prPreviewUrlTemplate,
      current.prPreviewUrlTemplate
    );
    const selected = await workerSettings.resolveIntegrationSelections(req.body, current, {
      linearTeams: async () => listLinearTeams(linearApiUrl(env), `Bearer ${await linearAccessToken(env)}`),
      githubRepositories: async () => {
        const installation = await first(env.DB, "SELECT github_installation_id FROM settings WHERE id = 1");
        const installationId = Number(installation?.github_installation_id);
        const config = githubAppConfig(env);
        if ((!config && !broker) || !Number.isSafeInteger(installationId) || installationId < 1) return [];
        return broker
          ? (await brokerRequest<{ repositories: GitHubRepository[] }>(
              broker,
              "/internal/github/repositories",
              env.BUGSPRAY_TENANT_ID,
              { installationId }
            )).repositories
          : await listGitHubRepositories(config!, installationId);
      },
      slackChannels: async () => {
        const settings = await first(env.DB, "SELECT slack_access_token FROM settings WHERE id = 1");
        const accessToken = await decryptJson<string>(
          env.BUGSPRAY_DATA_KEY,
          String(settings?.slack_access_token || "")
        );
        return listSlackChannels(slackApiUrl(env), accessToken);
      }
    });
    workerSettings.validateAutomaticSettings(current, automatic, selected);
    await run(
      env.DB,
      workerSettings.SETTINGS_UPDATE_SQL,
      workerSettings.settingsDatabaseValues({
        appBaseUrl,
        automatic,
        prPreviewUrlTemplate,
        ...selected,
        timeout
      })
    );
    await writeAuditEvent(env, responseActor(res), "UPDATE_SETTINGS", "/api/settings", 200);
    res.json(await getSettings());
  }));

  app.get("/api/ingestion-stats", asyncRoute(async (_req, res) => res.json(await getWorkerIngestionStats(env))));

  app.get("/api/mcp-activity", asyncRoute(async (_req, res) => {
    if (!isMcpActivityDeployment(env.QA_SUITE_PUBLIC_URL)) {
      throw new HttpError(404, "API route not found.");
    }
    const activity = (await all(
      env.DB,
      `SELECT mcp_activity.*, findings.public_number AS finding_public_number
       FROM mcp_activity
       LEFT JOIN findings ON findings.id = mcp_activity.finding_id
       ORDER BY mcp_activity.created_at DESC
       LIMIT ?`,
      [MCP_ACTIVITY_RECENT_LIMIT]
    ))
      .map(asMcpActivity);
    res.json({ activity });
  }));

  app.post("/api/agent-feedback", asyncRoute(async (req, res) => {
    res.status(201).json(await submitAgentFeedback(env, req.body));
  }));

  app.get("/api/agent-feedback", asyncRoute(async (_req, res) => {
    res.json({
      feedback: (await all(
        env.DB,
        "SELECT * FROM agent_feedback ORDER BY CASE status WHEN 'open' THEN 0 ELSE 1 END, created_at DESC LIMIT ?",
        [AGENT_FEEDBACK_RECENT_LIMIT]
      )).map(asAgentFeedback)
    });
  }));

  app.get("/api/agent-feedback/:id", asyncRoute(async (req, res) => {
    res.json(await getAgentFeedback(env, routeParam(req.params.id)));
  }));

  app.patch("/api/agent-feedback/:id", asyncRoute(async (req, res) => {
    const update = parseAgentFeedbackUpdate(req.body);
    const id = routeParam(req.params.id);
    const result = await run(
      env.DB,
      "UPDATE agent_feedback SET status = ?, resolution = ?, pull_request_url = ?, updated_at = ? WHERE id = ?",
      [update.status, update.resolution || null, update.pullRequestUrl || null, nowIso(), id]
    );
    if (!Number(result.meta.changes || 0)) throw new HttpError(404, "Agent feedback not found.");
    res.json(await getAgentFeedback(env, id));
  }));

  app.get("/api/findings/schema", (_req, res) => res.json(ingestionGuide()));

  registerStagedUploadRoutes(app, env);

  app.post(
    "/api/findings",
    upload.fields([
      { name: "video", maxCount: 1 },
      { name: "trace", maxCount: 1 },
      { name: "screenshot", maxCount: 20 },
      { name: "consoleLog", maxCount: 1 },
      { name: "networkLog", maxCount: 1 },
      { name: "reproScript", maxCount: 1 }
    ]),
    asyncRoute(async (req, res) => {
      const files = req.files as Record<string, Express.Multer.File[]> | undefined;
      const isJson = req.is("application/json");
      const inlineFiles = req.body?.inlineFiles;
      const artifactCount = files
        ? Object.values(files).flat().length
        : Array.isArray(inlineFiles) ? inlineFiles.length : 0;
      const created = await submitFinding(env, req.body.metadata, artifactCount, {
        loadUploads: (uploadedObjectKeys) => isJson
          ? Array.isArray(inlineFiles)
            ? putInlineUploads(env, inlineFiles, uploadedObjectKeys)
            : consumeStagedUploadRows(env, req.body?.uploadIds)
          : putDirectUploads(env, files, uploadedObjectKeys),
        validateAuthSelection
      });
      res.status(201).json(created);
    })
  );

  registerFindingRoutes(app, env, dependencies);
  registerPrGateRoutes(app, env);
}

/**
 * The gate's own routes. Impact analysis needs a checkout of the analyzed repository, which a
 * Worker cannot hold, so it is computed in a container and reported through the internal runner
 * callback. This endpoint stays for a caller that would rather supply its own analysis, or its
 * own preview URL, than take the one the gate derives; nothing in the gate depends on it.
 */
function registerPrGateRoutes(app: express.Express, env: BugsprayBindings) {
  app.post("/api/preflight/re-enable", asyncRoute(async (req, res) => {
    const identity = res.locals.bugsprayIdentity as AccessIdentity | undefined;
    if (!identity || !(identity.role === "owner" || (identity.id === "password-admin" && !identity.email))) {
      throw new HttpError(403, "Only a workspace owner can re-enable receipts.");
    }
    const input = resumeSchema.safeParse(req.body);
    if (!input.success) throw badRequest("Expected a repository and check name.");
    const { repository, check } = input.data;
    await env.DB.batch([
      resumeStatement(env, identity.id, input.data),
      auditStatement(env, responseActor(res), "REENABLE_PREFLIGHT", "/api/preflight/re-enable", 200)
    ]);
    res.json({ repository, check, enabled: true });
  }));
  registerInventoryReadRoute(app, workerCandidateInventoryImports(env));
  const suitePlanRuntime = workerSuitePlanRuntime(env);
  registerPrSuiteReportRoute(app, { store: createD1SuiteRegistryStore(env.DB), imports: workerCandidateInventoryImports(env), source: suitePlanReportSource(suitePlanRuntime) });
  registerSuitePlanningRoute(app, workerSuitePlanningCoordinator(env));
  app.get("/api/automatic-checks/:pr/:candidate", asyncRoute(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const pr = Number(routeParam(req.params.pr)), candidate = routeParam(req.params.candidate);
    if (!Number.isSafeInteger(pr) || pr < 1 || !/^[a-f0-9]{40}$/.test(candidate)) return res.status(400).json({ error: "Expected a PR number and full commit SHA." });
    const { readAutomaticPrCheck } = await import("./automatic-pr-runtime.js");
    const check = await readAutomaticPrCheck(env, pr, candidate);
    if (!check) return res.status(404).json({ error: "Bugspray has no automatic check for this PR commit." });
    res.json(check);
  }));
  registerSuitePlanRoutes(app, suitePlanRuntime);
  registerSuiteDiscoveryRoutes(app, workerSuiteDiscovery(env), res => writeAuditEvent(env, responseActor(res), "UPDATE_SUITE_DISCOVERY", "/api/suite-discovery", 200));
  registerMergeRiskSettingsRoutes(app, createMergeRiskSettings({ store: createD1SuiteRegistryStore(env.DB),
    gatedRepositories: async () => {
      const { suiteRepositories } = await import("./automatic-pr-runtime.js");
      const row = await first(env.DB, "SELECT github_repository FROM settings WHERE id = 1");
      return [...(row?.github_repository ? [String(row.github_repository)] : []),
        ...suiteRepositories(env).map(repository => repository.automaticPrPolicy.scope.repository)];
    }
  }));
  app.get("/api/pr-runs/:id", asyncRoute(async (req, res) => {
    const detail = await getPrRunDetail(env, routeParam(req.params.id));
    if (!detail) return res.status(404).json({ error: "PR gate run not found." });
    res.json(detail);
  }));

  app.post("/api/pr-runs/:id/replays", asyncRoute(async (req, res) => {
    const connection = await readPrGateConnection(env);
    if (!connection) throw new HttpError(409, "No GitHub repository is connected to bugspray.");
    const prRun = await getPrRun(env, routeParam(req.params.id));
    if (!prRun) return res.status(404).json({ error: "PR gate run not found." });
    const body = (req.body || {}) as Record<string, unknown>;
    const previewUrl = body.previewUrl === undefined || body.previewUrl === null || body.previewUrl === ""
      ? null
      : parsePrGatePreviewUrl(body.previewUrl);
    // The caller supplies the preview it deployed, so its replays start without waiting for it.
    const settled = await startWorkerPrGateReplaysNow(env, connection, prRun, {
      previewUrl,
      impact: parsePrGateImpact(body.impact)
    });
    res.status(202).json(await getPrRunDetail(env, settled.id));
  }));
}

/**
 * Records an impact analysis on a run and takes it as far as it can go.
 *
 * Shared by the two ways an analysis arrives: the gate's own container, and a caller that
 * supplies one. Both have to behave identically from here, because a customer who supplies
 * their own impact is entitled to the same conclusion rules as one who does not.
 */
async function advanceWorkerPrGateRun(
  env: BugsprayBindings,
  connection: NonNullable<Awaited<ReturnType<typeof readPrGateConnection>>>,
  prRun: PrRun,
  input: { previewUrl: string | null; impact: ReturnType<typeof parsePrGateImpact> }
) {
  return await holdWorkerPrGateRunForPreview(env, connection, prRun, input) ??
    startWorkerPrGateReplaysNow(env, connection, prRun, input);
}

/** Starts a run's replays without waiting for the preview: its caller vouches for the preview. */
async function startWorkerPrGateReplaysNow(env: BugsprayBindings, connection: PrGateConnectionValue, prRun: PrRun, input: PrGateAdvanceInput) {
  const started = await startPrGateReplays(
    env,
    prRun,
    input,
    (findingId, replayInput) => startWorkerFixVerification(env, findingId, replayInput, { hypothetical: true })
  );
  // Nothing selected, or nothing startable, settles the check here rather than leaving it
  // in progress until a replay that will never run reports back.
  const settled = await settlePrGateRun(env, connection, started);
  // The comment is written once the selection is known, so a reviewer sees the impacted routes
  // and what is being replayed while it runs, then rewritten in place when the gate concludes.
  await publishWorkerPrGateComment(env, connection, settled);
  return settled;
}

type PrGateConnectionValue = NonNullable<Awaited<ReturnType<typeof readPrGateConnection>>>;
type PrGateAdvanceInput = { previewUrl: string | null; impact: ReturnType<typeof parsePrGateImpact> };

/**
 * Holds a run's replays until the head commit's preview is live, returning the held run, or null
 * when they should start now.
 *
 * Held only when a replay would actually run against the preview; a selection with nothing to
 * replay settles now. A held run records its impact and preview, marks when it began waiting, and
 * checks again every `PR_GATE_PREVIEW_POLL_SECONDS` through the queue, besides being woken by any
 * finished workflow and by the cron sweep.
 */
async function holdWorkerPrGateRunForPreview(env: BugsprayBindings, connection: PrGateConnectionValue, prRun: PrRun, input: PrGateAdvanceInput) {
  if (!input.previewUrl || !await prGateSelectionNeedsPreview(env, input.impact) ||
    await workerPrGatePreviewIsLive(connection, prRun, input.previewUrl)) return null;
  const timestamp = nowIso();
  await run(
    env.DB,
    `UPDATE pr_runs SET preview_url = ?, impacted_routes = ?, updated_at = ?,
       preview_wait_started_at = COALESCE(preview_wait_started_at, ?)
     WHERE id = ? AND status = 'running'`,
    [input.previewUrl, JSON.stringify(input.impact), timestamp, timestamp, prRun.id]
  );
  await schedulePrGatePreviewCheck(env, prRun.id, { poll: true });
  const held = await getPrRun(env, prRun.id);
  return held ?? prRun;
}

/** Queues a held run's next preview check: its own poll a minute out, or a wake right away. */
function schedulePrGatePreviewCheck(env: BugsprayBindings, prRunId: string, options: { poll: boolean }) {
  return env.REPRO_QUEUE.send(
    { kind: "pr-gate-preview", tenantId: env.BUGSPRAY_TENANT_ID, prRunId, poll: options.poll },
    options.poll ? { delaySeconds: PR_GATE_PREVIEW_POLL_SECONDS } : undefined
  );
}

/** The runs holding their replays for a preview, oldest first. */
async function heldPrGateRunIds(env: BugsprayBindings) {
  const rows = await all<{ id: string }>(
    env.DB,
    "SELECT id FROM pr_runs WHERE status = 'running' AND preview_wait_started_at IS NOT NULL ORDER BY created_at LIMIT 20"
  );
  return rows.map((row) => row.id);
}

/** A readiness check that cannot read GitHub reports not ready; the wait has its own deadline. */
async function workerPrGatePreviewIsLive(connection: PrGateConnectionValue, prRun: PrRun, previewUrl: string) {
  try {
    return await prGatePreviewIsLive(connection, prRun, previewUrl);
  } catch (error) {
    console.warn(`Could not check the preview for ${prRun.id}`, error);
    return false;
  }
}

/**
 * Starts a held run's replays once its preview is live or its wait has run out.
 *
 * `poll` is set on the run's own delayed check, which schedules the next one while it keeps
 * waiting; wakes and the sweep never do, so there is one poll chain per run. Clearing the wait
 * marker is the claim, so concurrent wakes cannot start the replays twice, and it is put back if
 * starting them fails so the next check tries again.
 */
export async function resumeWorkerPrGatePreviewWait(
  env: BugsprayBindings,
  prRunId: string,
  options: { poll: boolean; now?: number }
): Promise<"advanced" | "waiting" | "gone"> {
  const row = await first<{ preview_wait_started_at: string | null }>(
    env.DB,
    "SELECT preview_wait_started_at FROM pr_runs WHERE id = ? AND status = 'running'",
    [prRunId]
  );
  const waitingSince = row?.preview_wait_started_at ? String(row.preview_wait_started_at) : null;
  if (!waitingSince) return "gone";
  const [prRun, connection] = await Promise.all([getPrRun(env, prRunId), readPrGateConnection(env)]);
  if (!prRun?.impact || !prRun.previewUrl || !connection) return "gone";
  const expired = (options.now ?? Date.now()) - Date.parse(waitingSince) >= PR_GATE_PREVIEW_WAIT_MS;
  if (!expired && !await workerPrGatePreviewIsLive(connection, prRun, prRun.previewUrl)) {
    if (options.poll) await schedulePrGatePreviewCheck(env, prRunId, { poll: true });
    return "waiting";
  }
  const claimed = await run(
    env.DB,
    "UPDATE pr_runs SET preview_wait_started_at = NULL WHERE id = ? AND preview_wait_started_at = ? AND status = 'running'",
    [prRunId, waitingSince]
  );
  if (!Number(claimed.meta.changes || 0)) return "gone";
  try {
    await startWorkerPrGateReplaysNow(env, connection, prRun, { previewUrl: prRun.previewUrl, impact: prRun.impact });
  } catch (error) {
    await run(
      env.DB,
      "UPDATE pr_runs SET preview_wait_started_at = ? WHERE id = ? AND preview_wait_started_at IS NULL AND status = 'running'",
      [waitingSince, prRunId]
    );
    throw error;
  }
  return "advanced";
}

/** Asks every held run to check its preview now. Called when a workflow finishes. */
async function wakeWorkerPrGatePreviewWaits(env: BugsprayBindings) {
  for (const id of await heldPrGateRunIds(env)) await schedulePrGatePreviewCheck(env, id, { poll: false });
}

/**
 * The preview deployment for a run, derived from the tenant's template.
 *
 * Null when no template is configured, which the conclusion matrix turns into neutral. A
 * template that is configured but cannot render is not the same thing and is not treated as
 * one: it is reported so the operator learns their template is wrong, rather than seeing the
 * message that tells them to go and set the template they already set.
 */
async function workerPrGatePreviewUrl(env: BugsprayBindings, prRun: PrRun) {
  const template = await prGatePreviewUrlTemplate(env);
  if (!template) return { previewUrl: null, error: null };
  try {
    return { previewUrl: renderPrGatePreviewUrl(template, prRun.pullRequestNumber), error: null };
  } catch (error) {
    return { previewUrl: null, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Queues the route impact analysis for a freshly opened gate run.
 *
 * Never throws. A gate that cannot start its analysis has to say so on the pull request; letting
 * this reject would fail the webhook instead, leaving the check in progress with nothing on its
 * way to conclude it.
 */
async function startWorkerPrGateAnalysis(
  env: BugsprayBindings,
  connection: NonNullable<Awaited<ReturnType<typeof readPrGateConnection>>>,
  prRun: PrRun
) {
  try {
    // The analysis reads a Vue router manifest. A repository without one (an API, a Python service)
    // has no routes to impact, so say that now instead of queueing a container to discover it.
    const manifest = await connection.github.fileStatus(
      { id: prRun.repositoryId, fullName: prRun.repository }, prRun.headSha, PR_GATE_ROUTES_FILE
    );
    if (manifest === "missing") {
      const detail = `No Vue router manifest (\`${PR_GATE_ROUTES_FILE}\`) at this commit, so route impact analysis does not apply to this repository.`;
      return await failWorkerPrGateAnalysis(env, connection, prRun, detail, { title: "Route analysis not applicable",
        summary: `${detail} Nothing was replayed. Registered suites, when configured, report separately as Bugspray / registered suites.` });
    }
    const job = await createRunnerJob(env, { kind: "analyze_routes", prRunId: prRun.id });
    await env.REPRO_QUEUE.send(runnerQueueMessage(env, job));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.error(`Could not start route impact analysis for ${prRun.id}:`, detail);
    await failWorkerPrGateAnalysis(env, connection, prRun, detail);
  }
}

/** The routes file the analysis container reads by default (the runner's `routesFile`). */
export const PR_GATE_ROUTES_FILE = "src/router/routes.ts";

/**
 * Concludes a run whose analysis could not be produced.
 *
 * Neutral, never failure and never success: the diff was not analysed, so nothing is known about
 * it in either direction. The reason is carried into the summary because "the gate did not run"
 * and "the gate found nothing" look identical on a pull request otherwise. A repository the
 * analysis does not apply to (no router manifest) passes its own `notApplicable` output: also
 * neutral, but not recorded as an analysis error.
 */
async function failWorkerPrGateAnalysis(
  env: BugsprayBindings,
  connection: NonNullable<Awaited<ReturnType<typeof readPrGateConnection>>>,
  prRun: PrRun,
  detail: string,
  notApplicable?: { title: string; summary: string }
) {
  try {
    const completed = await completePrGateRun(env, connection, prRun, {
      conclusion: "neutral",
      output: notApplicable ?? {
        title: "Analysis failed",
        summary:
          "Bugspray could not analyse this pull request, so no route impact was established and " +
          `nothing was replayed. ${detail}`
      },
      error: notApplicable ? null : detail
    });
    await publishWorkerPrGateComment(env, connection, completed);
  } catch (error) {
    console.error(`Could not conclude failed analysis for ${prRun.id}:`, error);
  }
}

/** How many analysis containers one gate run may start before it concludes without one. */
const PR_GATE_ANALYSIS_ATTEMPTS = 2;

/**
 * Takes a gate run onward when its analysis container died or expired without reporting.
 *
 * Without this the run waited for the six-hour sweep, because nothing else concludes a run whose
 * impact was never recorded. A container that vanished is usually the platform rather than the
 * repository, so the analysis is tried once more; a second silent death concludes the run neutral
 * with the reason. A run that has moved on (recorded an impact, concluded, superseded) is left
 * alone. Never throws: it runs inside the queue consumer and the scheduled cleanup.
 */
export async function recoverWorkerPrGateAnalysis(env: BugsprayBindings, prRunId: string, error: string) {
  try {
    const prRun = await getPrRun(env, prRunId);
    if (!prRun || prRun.impact || (prRun.status !== "queued" && prRun.status !== "running")) return;
    const attempts = await first<{ count: number }>(
      env.DB,
      "SELECT COUNT(*) AS count FROM runner_jobs WHERE kind = 'analyze_routes' AND pr_run_id = ?",
      [prRunId]
    );
    if (Number(attempts?.count || 0) < PR_GATE_ANALYSIS_ATTEMPTS) {
      const job = await createRunnerJob(env, { kind: "analyze_routes", prRunId });
      await env.REPRO_QUEUE.send(runnerQueueMessage(env, job));
      return;
    }
    const connection = await readPrGateConnection(env);
    if (!connection) return;
    await failWorkerPrGateAnalysis(env, connection, prRun,
      `The analysis container stopped without reporting, twice. ${error}`);
  } catch (recoveryError) {
    console.error(`Could not recover the route impact analysis for ${prRunId}:`, recoveryError);
  }
}

/**
 * Updates the pull request comment. Best effort: the gate's verdict already reached GitHub as a
 * check run, and a comment that could not be written must not undo it.
 */
async function publishWorkerPrGateComment(
  env: BugsprayBindings,
  connection: Awaited<ReturnType<typeof readPrGateConnection>>,
  prRun: PrRun
) {
  if (!connection) return;
  try {
    await publishPrGateComment(env, connection, prRun);
  } catch (error) {
    console.warn("Could not update the pull request gate comment", error);
  }
}

/**
 * Drops the replays a concluded gate run had not started yet.
 *
 * A superseded run kept its queued repro jobs, so re-labelling a pull request added a run's worth
 * of work rather than replacing it. Three label cycles left 42 jobs queued, all of them competing
 * for the same pool as the one run anybody was reading.
 *
 * Jobs still `queued` or `starting` are cancelled. Including `starting` closes the claim race: a
 * consumer may take a queued job while this cleanup is selecting it but before it has started a
 * container. A replay already `running` is left to finish because it is seconds from reporting,
 * its result is recorded against a run that simply will not publish it, and stopping it mid-flight
 * would throw away the work already spent and the artifacts half-written.
 *
 * `cancelWorkerRepro` does the work, so a gate replay is cancelled through the same path a person
 * clicking Stop uses. It marks the repro run cancelled and the runner job finished, which is what
 * the queue consumer reads when the message is finally delivered -- the job is no longer waiting,
 * so admission drops it instead of starting a container.
 *
 * Best effort throughout. The run is already terminal by the time this is called, and a replay
 * that finished in the meantime raises rather than cancelling, which is the correct outcome and
 * not a failure worth failing a webhook over.
 */
async function cancelWorkerPrGateReplays(
  env: BugsprayBindings,
  prRun: PrRun,
  stopRunnerJob: (jobId: string) => Promise<void>
) {
  try {
    const queuedReplays = await all<{ repro_run_id: string }>(
      env.DB,
      `SELECT replays.repro_run_id
         FROM pr_run_replays AS replays
         JOIN repro_runs ON repro_runs.id = replays.repro_run_id
         JOIN runner_jobs ON runner_jobs.repro_run_id = repro_runs.id
        WHERE replays.pr_run_id = ?
          AND replays.repro_run_id IS NOT NULL
          AND repro_runs.finished_at IS NULL
          AND runner_jobs.status IN ('queued', 'starting')`,
      [prRun.id]
    );
    for (const row of queuedReplays) {
      try {
        await cancelWorkerRepro(env, String(row.repro_run_id), stopRunnerJob);
      } catch (error) {
        // A replay that finished between the query and here. Nothing to do: its result lands on a
        // run that has already concluded and will never publish it.
        console.warn(`Could not cancel queued gate replay ${String(row.repro_run_id)}`, error);
      }
    }
  } catch (error) {
    console.warn(`Could not cancel queued replays for gate run ${prRun.id}`, error);
  }
}

/**
 * Concludes every gate run that stopped moving. Called from the scheduled cleanup, because a
 * required check nothing will ever conclude blocks its pull request until somebody notices.
 */
export async function sweepWorkerPrGateRuns(env: BugsprayBindings, options: { now?: Date } = {}) {
  try {
    const connection = await readPrGateConnection(env);
    if (!connection) return;
    // The safety net for a held run whose own poll chain was lost.
    for (const id of await heldPrGateRunIds(env)) {
      try {
        await resumeWorkerPrGatePreviewWait(env, id, { poll: false, now: options.now?.getTime() });
      } catch (error) {
        console.warn(`Could not resume the gate run ${id} waiting for its preview`, error);
      }
    }
    await sweepPrGateRuns(env, connection, {
      now: options.now,
      onSettled: (settled) => publishWorkerPrGateComment(env, connection, settled)
    });
  } catch (error) {
    console.warn("Could not sweep stalled pull request gate runs", error);
  }
}

/**
 * Concludes the gate run a finished replay belongs to. Best effort: the runner has already
 * recorded its result, and a GitHub outage must not turn that into a failed callback.
 *
 * A run left open by this callback gets a settle check through the queue a little later. Replays
 * run side by side now, so the last ones report within moments of each other, and the settle that
 * should conclude the run can fail on a transient GitHub or broker error; that used to leave the
 * check in progress until the five-minute cron (snc-spa#3836: 3m28 after the last replay). The
 * queued check costs one evaluation when the run has moved on, and its failures are retried.
 */
async function settleWorkerPrGateRun(env: BugsprayBindings, reproRunId: string) {
  let prRunId: string | null = null;
  try {
    const prRun = await prGateRunForReproRun(env, reproRunId);
    if (!prRun) return;
    prRunId = prRun.id;
    const connection = await readPrGateConnection(env);
    if (!connection) return;
    const settled = await settlePrGateRun(env, connection, prRun, (run) => publishWorkerPrGateComment(env, connection, run));
    if (settled.status !== "running") return;
  } catch (error) {
    console.warn("Could not conclude the pull request gate run", error);
  }
  if (!prRunId) return;
  try {
    await env.REPRO_QUEUE.send(
      { kind: "pr-gate-settle", tenantId: env.BUGSPRAY_TENANT_ID, prRunId },
      { delaySeconds: PR_GATE_SETTLE_RECHECK_SECONDS }
    );
  } catch (error) {
    console.warn("Could not queue a settle check for the pull request gate run", error);
  }
}

/** How long after a replay reports its gate run is checked again, if that report left it open. */
const PR_GATE_SETTLE_RECHECK_SECONDS = 15;

/**
 * The queued settle check. Unlike the callback's attempt it throws, so the queue retries a
 * transient failure instead of leaving the run for the cron.
 */
export async function settleWorkerPrGateRunById(env: BugsprayBindings, prRunId: string) {
  const prRun = await getPrRun(env, prRunId);
  if (!prRun || prRun.status !== "running") return;
  const connection = await readPrGateConnection(env);
  if (!connection) return;
  await settlePrGateRun(env, connection, prRun, (run) => publishWorkerPrGateComment(env, connection, run));
}

function invalidString(field: string): never {
  throw badRequest(`${field} must be a string.`);
}

function requiredEmail(value: unknown) {
  const email = normalizeEmail(value);
  if (!email) throw badRequest("email must be a valid email address.");
  return email;
}

function requiredTenantRole(value: unknown): TenantRole {
  if (!isTenantRole(value)) throw badRequest("role must be owner, admin, reviewer, or read_only.");
  return value;
}

function requiredProductManagedTenantRole(value: unknown): "reviewer" | "read_only" {
  const role = requiredTenantRole(value);
  if (role === "owner" || role === "admin") {
    throw new HttpError(403, "Owner and admin roles can only be managed by Bugspray developers through the tenant backend.");
  }
  return role;
}

async function requireProductManagedMember(env: BugsprayBindings, email: string) {
  const member = await first(env.DB, "SELECT * FROM tenant_memberships WHERE email = ? COLLATE NOCASE", [email]);
  if (!member) throw new HttpError(404, "Tenant member not found.");
  if (member.role === "owner" || member.role === "admin") {
    throw new HttpError(403, "Owner and admin roles can only be managed by Bugspray developers through the tenant backend.");
  }
}

function requiredServiceTokenScopes(value: unknown): ServiceTokenScope[] {
  if (!Array.isArray(value) || !value.length) throw badRequest("scopes must contain at least one service-token scope.");
  const scopes = [...new Set(value)];
  if (scopes.some((scope) => typeof scope !== "string" || !serviceTokenScopes.has(scope as ServiceTokenScope))) {
    throw badRequest("scopes may contain read, submit, auth_state, and mcp.");
  }
  return scopes as ServiceTokenScope[];
}

function serviceTokenExpiration(value: unknown) {
  const now = Date.now();
  if (value === undefined || value === null || value === "") return new Date(now + 90 * 24 * 60 * 60 * 1000).toISOString();
  if (typeof value !== "string") throw badRequest("expiresAt must be an ISO timestamp.");
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp) || timestamp <= now || timestamp > now + 365 * 24 * 60 * 60 * 1000) {
    throw badRequest("expiresAt must be in the future and no more than 365 days away.");
  }
  return new Date(timestamp).toISOString();
}

function responseActor(res: express.Response) {
  const actor = res.locals.bugsprayActor;
  return typeof actor === "string" && actor ? actor : "unknown";
}

function responseFindingActivityActor(res: express.Response) {
  return findingActivityActor(res.locals);
}

function findingActivityStatement(
  env: BugsprayBindings,
  input: FindingActivityInput,
  id?: string
) {
  return statement(env.DB, `INSERT INTO finding_activity
    (id, finding_id, kind, actor_type, actor_id, actor_name, from_value, to_value, body, dedupe_key, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, findingActivityValues(input, id));
}

function findingChangeActivityStatement(
  env: BugsprayBindings,
  input: Omit<FindingActivityInput, "body" | "fromValue" | "kind" | "toValue"> & {
    expectedAssigneeEmail?: string | null;
    expectedStatus?: FindingStatus;
  } & (
    | { kind: "severity_changed"; toValue: number }
    | { kind: "status_changed" | "assignee_changed"; toValue: string | null }
  )
) {
  const isSeverityChange = input.kind === "severity_changed";
  const column = isSeverityChange
    ? "severity"
    : input.kind === "status_changed" ? "status" : "assignee_email";
  const toValue = isSeverityChange ? findingSeverityScoreLabel(input.toValue) : input.toValue;
  const fromValue = isSeverityChange
    ? `CASE WHEN findings.severity = CAST(findings.severity AS INTEGER)
        THEN printf('%.1f', findings.severity) ELSE printf('%.17g', findings.severity) END`
    : `findings.${column}`;
  const assignmentGuard = Object.hasOwn(input, "expectedAssigneeEmail")
    ? " AND findings.assignee_email IS ?"
    : "";
  const statusGuard = Object.hasOwn(input, "expectedStatus")
    ? " AND findings.status = ?"
    : "";
  return statement(env.DB, `INSERT INTO finding_activity
    (id, finding_id, kind, actor_type, actor_id, actor_name, from_value, to_value, dedupe_key, created_at)
    SELECT ?, findings.id, ?, ?, ?, ?, ${fromValue}, ?, ?, ?
    FROM findings
    WHERE findings.id = ? AND findings.${column} IS NOT ?${assignmentGuard}${statusGuard}
    ON CONFLICT(dedupe_key) DO NOTHING`, [
    makeId("activity"),
    input.kind,
    ...findingActivityActorValues(input.actor),
    toValue,
    input.dedupeKey ?? null,
    input.createdAt || nowIso(),
    input.findingId,
    input.toValue,
    ...(assignmentGuard ? [input.expectedAssigneeEmail ?? null] : []),
    ...(statusGuard ? [input.expectedStatus!] : [])
  ]);
}

async function workerAssigneeEmail(env: BugsprayBindings, value: unknown) {
  const email = parseFindingAssigneeEmail(value);
  if (!email) return null;
  const member = await first(env.DB,
    "SELECT role FROM tenant_memberships WHERE email = ? COLLATE NOCASE",
    [email]
  );
  return requireAssignableMember(email, member?.role);
}

async function assignWorkerFinding(
  env: BugsprayBindings,
  finding: Finding,
  value: unknown,
  actor: FindingActivityActor
) {
  const assigneeEmail = await workerAssigneeEmail(env, value);
  if (assigneeEmail === finding.assigneeEmail) {
    await reconcileWorkerLinearIssueAssignee(env, finding.id);
    const current = await getWorkerFinding(env, finding.id);
    if (!current) throw new HttpError(404, "Finding not found.");
    requireExpectedFindingAssignee(current.assigneeEmail, assigneeEmail);
    return current;
  }
  await syncWorkerLinearIssueAssignee(env, { ...finding, assigneeEmail });
  const timestamp = nowIso();
  let results;
  try {
    results = await env.DB.batch([
      findingChangeActivityStatement(env, {
        findingId: finding.id, kind: "assignee_changed", actor, toValue: assigneeEmail, createdAt: timestamp,
        expectedAssigneeEmail: finding.assigneeEmail
      }),
      statement(env.DB, "UPDATE findings SET assignee_email = ?, updated_at = ? WHERE id = ? AND assignee_email IS ?", [
        assigneeEmail,
        timestamp,
        finding.id,
        finding.assigneeEmail
      ])
    ]);
  } catch (error) {
    await reconcileWorkerLinearIssueAssignee(env, finding.id);
    throw error;
  }
  if (!results.at(-1)?.meta.changes) await throwWorkerAssignmentConflict(env, finding.id);
  await reconcileWorkerLinearIssueAssignee(env, finding.id);
  const current = await getWorkerFinding(env, finding.id);
  if (!current) throw new HttpError(404, "Finding not found.");
  return current;
}

function responseAttribution(res: express.Response) {
  const identity = res.locals.bugsprayIdentity as AccessIdentity | undefined;
  const value = identityDisplayName(identity, responseActor(res)) || "unknown";
  return ["password-admin", "unknown"].includes(value) || value.startsWith("service-token:") ? undefined : value.slice(0, 320);
}

async function writeAuditEvent(
  env: BugsprayBindings,
  actor: string,
  action: string,
  target: string,
  status: number
) {
  await auditStatement(env, actor, action, target, status).run();
}

async function writeAuditEventBestEffort(
  env: BugsprayBindings,
  actor: string,
  action: string,
  target: string,
  status: number
) {
  try {
    await writeAuditEvent(env, actor, action, target, status);
  } catch (error) {
    console.error(`Could not record ${action} audit event:`, error);
  }
}

function validateStorageState(value: unknown): asserts value is { cookies: unknown[]; origins: unknown[] } {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw badRequest("storageState must be a Playwright storage state object.");
  }
  const state = value as Record<string, unknown>;
  if (!Array.isArray(state.cookies) || !Array.isArray(state.origins)) {
    throw badRequest("storageState must include cookies and origins arrays.");
  }
  if (Buffer.byteLength(JSON.stringify(value)) > 5 * 1024 * 1024) {
    throw new HttpError(413, "storageState exceeds the 5 MB limit.");
  }
}

function registerStagedUploadRoutes(app: express.Express, env: BugsprayBindings) {
  app.post("/api/uploads", asyncRoute(async (req, res) => {
    const field = typeof req.body.field === "string" ? req.body.field : "";
    const filename = typeof req.body.filename === "string" ? sanitizeFilename(req.body.filename) : "";
    const mimeType = typeof req.body.mimeType === "string" && req.body.mimeType ? req.body.mimeType : null;
    const sizeBytes = Number(req.body.sizeBytes);
    validateFile(field, filename, mimeType, sizeBytes);
    const id = makeId("upload");
    const objectKey = `staged/${id}/${filename}`;
    const multipart = await env.ARTIFACTS.createMultipartUpload(objectKey, {
      httpMetadata: { contentType: mimeType || "application/octet-stream" }
    });
    try {
      await run(
        env.DB,
        `INSERT INTO staged_uploads
          (id, object_key, upload_id, field, filename, mime_type, size_bytes, status, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
        [
          id,
          objectKey,
          multipart.uploadId,
          field,
          filename,
          mimeType,
          sizeBytes,
          new Date(Date.now() + 60 * 60 * 1000).toISOString(),
          nowIso()
        ]
      );
    } catch (error) {
      await multipart.abort().catch((abortError) => console.error(`Could not abort untracked upload ${id}:`, abortError));
      throw error;
    }
    res.status(201).json({ id, partSize: UPLOAD_PART_BYTES, sizeBytes });
  }));

  app.post("/api/uploads/:id/complete", asyncRoute(async (req, res) => {
    const uploadId = routeParam(req.params.id);
    const staged = await first(env.DB, "SELECT * FROM staged_uploads WHERE id = ?", [uploadId]);
    if (!staged || staged.status !== "pending" || String(staged.expires_at) <= nowIso()) {
      throw new HttpError(404, "Staged upload not found or expired.");
    }
    const parts = await all(env.DB, "SELECT part_number, etag FROM staged_upload_parts WHERE upload_id = ? ORDER BY part_number", [uploadId]);
    if (!parts.length) throw badRequest("Upload has no parts.");
    const multipart = env.ARTIFACTS.resumeMultipartUpload(String(staged.object_key), String(staged.upload_id));
    const completed = await multipart.complete(parts.map((part) => ({
      partNumber: Number(part.part_number),
      etag: String(part.etag)
    })));
    if (completed.size !== Number(staged.size_bytes)) {
      await env.ARTIFACTS.delete(String(staged.object_key));
      await run(env.DB, "UPDATE staged_uploads SET status = 'aborted' WHERE id = ?", [uploadId]);
      throw badRequest(`Completed upload size ${completed.size} did not match declared size ${staged.size_bytes}.`);
    }
    await run(
      env.DB,
      "UPDATE staged_uploads SET status = 'completed', completed_at = ? WHERE id = ?",
      [nowIso(), uploadId]
    );
    res.json({ id: uploadId, sizeBytes: completed.size });
  }));
}

async function consumeStagedUploadRows(env: BugsprayBindings, value: unknown): Promise<StoredUpload[]> {
  if (!Array.isArray(value) || !value.length || value.some((id) => typeof id !== "string" || !id)) {
    throw badRequest("uploadIds must be a non-empty array of staged upload IDs.");
  }
  if (new Set(value).size !== value.length) throw badRequest("uploadIds must be unique.");
  const placeholders = value.map(() => "?").join(", ");
  const rows = await all(
    env.DB,
    `SELECT * FROM staged_uploads WHERE id IN (${placeholders}) AND status = 'completed' AND expires_at > ?`,
    [...value, nowIso()]
  );
  if (rows.length !== value.length) throw badRequest("One or more staged uploads are missing, expired, or already consumed.");
  const uploads = rows.map((row) => ({
    field: String(row.field),
    filename: String(row.filename),
    mimeType: row.mime_type ? String(row.mime_type) : null,
    sizeBytes: Number(row.size_bytes),
    objectKey: String(row.object_key),
    stagedId: String(row.id)
  }));
  for (const upload of uploads) validateFile(upload.field, upload.filename, upload.mimeType, upload.sizeBytes);
  validateUploadCounts(uploads);
  return uploads;
}

async function putDirectUploads(
  env: BugsprayBindings,
  files: Record<string, Express.Multer.File[]> | undefined,
  uploadedObjectKeys: string[]
): Promise<StoredUpload[]> {
  const uploads: StoredUpload[] = [];
  for (const [field, fieldFiles] of Object.entries(files || {})) {
    for (const file of fieldFiles) {
      const filename = sanitizeFilename(file.originalname);
      const rule = validateFile(field, filename, file.mimetype || null, file.size);
      const id = makeId("object");
      const objectKey = `findings/pending/${id}/${filename}`;
      const mimeType = file.mimetype && file.mimetype !== "application/octet-stream"
        ? file.mimetype
        : inferredMimeType(rule.kind, filename);
      await env.ARTIFACTS.put(objectKey, file.buffer, {
        httpMetadata: { contentType: mimeType || "application/octet-stream" }
      });
      uploadedObjectKeys.push(objectKey);
      uploads.push({ field, filename, mimeType, sizeBytes: file.size, objectKey });
    }
  }
  validateUploadCounts(uploads);
  return uploads;
}

async function putInlineUploads(
  env: BugsprayBindings,
  value: unknown,
  uploadedObjectKeys: string[]
): Promise<StoredUpload[]> {
  if (!Array.isArray(value) || !value.length || value.length > 30) {
    throw badRequest("inlineFiles must contain between 1 and 30 files.");
  }
  const uploads: StoredUpload[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw badRequest("Each inline file must be an object.");
    const input = item as Record<string, unknown>;
    const field = typeof input.field === "string" ? input.field : "";
    const filename = typeof input.filename === "string" ? input.filename : "";
    if (!filename || /[\\/\u0000-\u001f\u007f]/.test(filename)) {
      throw badRequest(`${field || "inline file"} filename must not contain a path or control characters.`);
    }
    if (typeof input.dataBase64 !== "string" || input.dataBase64.length % 4 !== 0 ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(input.dataBase64)) {
      throw badRequest(`${field || "inline file"} dataBase64 must be valid padded base64.`);
    }
    const bytes = Buffer.from(input.dataBase64, "base64");
    const mimeType = inferredMimeType(uploadRules[field]?.kind, filename);
    validateFile(field, filename, mimeType, bytes.length);
    const objectKey = `findings/pending/${makeId("object")}/${filename}`;
    await env.ARTIFACTS.put(objectKey, bytes, {
      httpMetadata: { contentType: mimeType || "application/octet-stream" }
    });
    uploadedObjectKeys.push(objectKey);
    uploads.push({ field, filename, mimeType, sizeBytes: bytes.length, objectKey });
  }
  validateUploadCounts(uploads);
  return uploads;
}

function inferredMimeType(kind: ArtifactKind | undefined, filename: string) {
  const extension = path.extname(filename).toLowerCase();
  if (kind === "video" && extension === ".webm") return "video/webm";
  if (kind === "video" && extension === ".mp4") return "video/mp4";
  if (kind === "repro_script") return "text/plain";
  if (kind === "screenshot" && extension === ".png") return "image/png";
  if (kind === "screenshot" && extension === ".webp") return "image/webp";
  if (kind === "screenshot" && [".jpg", ".jpeg"].includes(extension)) return "image/jpeg";
  if ((kind === "console_log" || kind === "network_log") && extension === ".json") return "application/json";
  if (kind === "trace" && extension === ".zip") return "application/zip";
  return null;
}

async function submitFinding(
  env: BugsprayBindings,
  rawMetadata: unknown,
  artifactCount: number,
  dependencies: {
    loadUploads: (uploadedObjectKeys: string[]) => Promise<StoredUpload[]>;
    validateAuthSelection: AppDependencies["validateAuthSelection"];
    prepareAuthState?: (metadata: ReturnType<typeof parseFindingMetadata>) => Promise<void>;
  }
) {
  const hint = metadataHint(rawMetadata);
  const uploadedObjectKeys: string[] = [];
  try {
    const uploads = await dependencies.loadUploads(uploadedObjectKeys);
    return await createFinding(env, rawMetadata, uploads, dependencies);
  } catch (error) {
    if (uploadedObjectKeys.length) {
      await env.ARTIFACTS.delete(uploadedObjectKeys)
        .catch((cleanupError) => console.error("Could not clean rejected finding uploads", cleanupError));
    }
    await logIngestionEvent(env, {
      outcome: classifyIngestionError(error),
      agentName: hint.agentName,
      sourceRunId: hint.sourceRunId,
      error: error instanceof Error ? error.message : String(error),
      details: (error as { details?: string[] }).details || [],
      metadataTitle: hint.title,
      metadataFields: hint.fields,
      artifactCount
    }).catch((logError) => console.error("Failed to log ingestion error", logError));
    throw error;
  }
}

async function createFinding(
  env: BugsprayBindings,
  rawMetadata: unknown,
  uploads: StoredUpload[],
  dependencies: {
    validateAuthSelection: AppDependencies["validateAuthSelection"];
    prepareAuthState?: (metadata: ReturnType<typeof parseFindingMetadata>) => Promise<void>;
  }
) {
  const metadataText = typeof rawMetadata === "string" ? rawMetadata : JSON.stringify(rawMetadata);
  const metadata = parseFindingMetadata(metadataText);
  await dependencies.prepareAuthState?.(metadata);
  await dependencies.validateAuthSelection(metadata.requiresAuth, metadata.authProfileId);
  const hasVisualUpload = uploads.some((upload) => upload.field === "video" || upload.field === "screenshot");
  if (metadata.reproValidationRequired && hasVisualUpload) {
    throw badRequest(
      "Validated repro submissions cannot include video or screenshot uploads; Bugspray records the validation run."
    );
  }
  if (!metadata.reproValidationRequired && !hasVisualUpload) {
    throw badRequest("At least one video or screenshot is required.");
  }
  const scriptUpload = uploads.find((upload) => upload.field === "reproScript");
  if (metadata.reproValidationRequired && !scriptUpload) {
    throw badRequest("reproValidationRequired requires one reproScript upload.");
  }
  if (metadata.reproValidationRequired && scriptUpload) {
    await enforceStoredReproScriptPreflight(env, scriptUpload, metadata.reproSteps.length);
  }
  const findingId = makeId("finding");
  const timestamp = nowIso();
  const reproRunId = metadata.reproValidationRequired ? makeId("repro") : null;
  const runnerJob = reproRunId ? await createRunnerJob(env, { kind: "repro", reproRunId }, false) : null;
  let scriptArtifactId: string | null = null;
  const statements = [
    statement(
      env.DB,
      `INSERT INTO findings
        (id, title, description, analysis, analysis_confidence, url, severity, status, repro_steps, tags, agent_name, source_run_id,
         app_base_url, requires_auth, auth_profile_id, notify_slack, repro_validation_status, created_at, updated_at,
         last_repro_run_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'needs_review', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        findingId,
        metadata.title,
        metadata.description,
        metadata.analysis,
        metadata.analysisConfidence,
        metadata.url,
        metadata.severity,
        JSON.stringify(metadata.reproSteps),
        JSON.stringify(metadata.tags),
        metadata.agentName,
        metadata.sourceRunId,
        metadata.appBaseUrl,
        metadata.requiresAuth ? 1 : 0,
        metadata.authProfileId,
        metadata.notifySlack === null ? null : metadata.notifySlack ? 1 : 0,
        metadata.reproValidationRequired ? "pending" : "not_required",
        timestamp,
        timestamp,
        reproRunId
      ]
    )
  ];
  for (const upload of uploads) {
    const rule = uploadRules[upload.field];
    const artifactId = makeId("artifact");
    if (upload.field === "reproScript") scriptArtifactId = artifactId;
    statements.push(statement(
      env.DB,
      `INSERT INTO artifacts
        (id, finding_id, repro_run_id, kind, filename, mime_type, size_bytes, object_key, created_at)
       VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?)`,
      [
        artifactId,
        findingId,
        rule.kind,
        upload.filename,
        upload.mimeType,
        upload.sizeBytes,
        upload.objectKey,
        timestamp
      ]
    ));
    if (upload.stagedId) {
      statements.push(statement(
        env.DB,
        "UPDATE staged_uploads SET status = 'consumed' WHERE id = ? AND status = 'completed'",
        [upload.stagedId]
      ));
    }
  }
  if (scriptArtifactId && !metadata.reproValidationRequired) {
    statements.push(statement(
      env.DB,
      "UPDATE findings SET active_repro_script_artifact_id = ? WHERE id = ?",
      [scriptArtifactId, findingId]
    ));
  }
  if (reproRunId && runnerJob && scriptArtifactId) {
    statements.push(
      statement(
        env.DB,
        `INSERT INTO repro_runs
          (id, finding_id, started_at, created_artifacts, runner_status, repro_script_artifact_id,
           validation_attempt, platform_retry, validation_purpose, validation_expected_outcome)
         VALUES (?, ?, ?, '[]', 'queued', ?, 1, 0, 'submission', 'reproduced')`,
        [reproRunId, findingId, timestamp, scriptArtifactId]
      ),
      statement(
        env.DB,
        `INSERT INTO runner_jobs
          (id, kind, repro_run_id, auth_profile_id, status, token_hash, token_expires_at, created_at)
         VALUES (?, 'repro', ?, NULL, 'queued', ?, ?, ?)`,
        [runnerJob.jobId, reproRunId, runnerJob.tokenHash, runnerJob.expiresAt, timestamp]
      )
    );
  }
  const hint = metadataHint(rawMetadata);
  statements.push(statement(
    env.DB,
    `INSERT INTO ingestion_events
      (id, created_at, outcome, agent_name, source_run_id, finding_id, error, details,
       metadata_title, metadata_fields, artifact_count)
     VALUES (?, ?, 'success', ?, ?, ?, NULL, '[]', ?, ?, ?)`,
    [
      makeId("ingest"),
      timestamp,
      metadata.agentName,
      metadata.sourceRunId,
      findingId,
      metadata.title,
      JSON.stringify(hint.fields),
      uploads.length
    ]
  ));
  await env.DB.batch(statements);
  let publicNumber: number;
  let finding: Finding | null = null;
  if (runnerJob) {
    const row = await first<{ public_number: number }>(
      env.DB,
      "SELECT public_number FROM findings WHERE id = ?",
      [findingId]
    );
    if (!row) throw new Error("The created finding could not be loaded.");
    publicNumber = Number(row.public_number);
  } else {
    finding = await getWorkerFinding(env, findingId);
    if (!finding) throw new Error("The created finding could not be loaded.");
    publicNumber = finding.publicNumber;
  }
  let validationStatus = runnerJob ? "pending" : "not_required";
  if (runnerJob && reproRunId) {
    try {
      await env.REPRO_QUEUE.send(runnerQueueMessage(env, runnerJob));
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      await env.DB.batch([
        statement(env.DB, "UPDATE findings SET repro_validation_status = 'platform_error', updated_at = ? WHERE id = ?", [nowIso(), findingId]),
        statement(env.DB, `UPDATE repro_runs
          SET runner_status = 'finished', finished_at = ?, outcome = 'failed_to_run', summary = ?, error = ?
          WHERE id = ?`, [nowIso(), "The validation job could not be queued.", detail, reproRunId]),
        statement(env.DB, "UPDATE runner_jobs SET status = 'finished', finished_at = ?, error = ? WHERE id = ?", [nowIso(), detail, runnerJob.jobId])
      ]);
      validationStatus = "platform_error";
    }
  } else {
    if (!finding) throw new Error("The created finding could not be loaded.");
    await tryCreateWorkerAutomaticIssues(env, finding);
    await tryNotifyWorkerSlackFinding(env, findingId, finding);
  }
  return {
    id: findingId,
    publicNumber,
    status: "needs_review",
    reproValidationStatus: validationStatus,
    reproRunId,
    artifactCount: uploads.length
  };
}

async function tryNotifyWorkerSlackFinding(
  env: BugsprayBindings,
  findingId: string,
  finding: Pick<Finding, "publicNumber" | "title" | "severity" | "agentName" | "url" | "notifySlack">,
  notificationKind: WorkerSlackFindingNotificationKind = "new"
) {
  if (finding.notifySlack === false) return;
  try {
    await notifyWorkerSlackFinding(env, findingId, finding, notificationKind);
  } catch (error) {
    console.error(`Could not notify Slack for finding ${findingId}:`, error instanceof Error ? error.message : error);
  }
}

/** Reposts an existing finding on request; an explicit send overrides the agent's notifySlack opt-out. */
async function sendWorkerFindingToSlack(env: BugsprayBindings, id: string) {
  const finding = await getWorkerFinding(env, id);
  if (!finding || finding.archivedAt) throw new HttpError(404, "Finding not found.");
  await notifyWorkerSlackFinding(env, finding.id, finding);
  return finding.id;
}

/** Posts the finding card to the configured channel and throws when Slack is unavailable or rejects it. */
async function notifyWorkerSlackFinding(
  env: BugsprayBindings,
  findingId: string,
  finding: Pick<Finding, "publicNumber" | "title" | "severity" | "agentName" | "url">,
  notificationKind: WorkerSlackFindingNotificationKind = "new"
) {
  const settings = await first(
    env.DB,
    "SELECT slack_access_token, slack_channel_id FROM settings WHERE id = 1"
  );
  const encryptedToken = String(settings?.slack_access_token || "");
  const channelId = String(settings?.slack_channel_id || "");
  if (!encryptedToken || !channelId) throw new HttpError(409, "Connect Slack and choose a channel in Settings first.");
  const accessToken = await decryptJson<string>(env.BUGSPRAY_DATA_KEY, encryptedToken);
  const videoRow = await first(
    env.DB,
    `SELECT a.*, r.summary AS repro_summary FROM artifacts a
     LEFT JOIN repro_runs r ON r.id = a.repro_run_id
     WHERE a.kind = 'video' AND a.size_bytes > 0 AND (a.finding_id = ? OR r.finding_id = ?)
     ORDER BY a.created_at DESC LIMIT 1`,
    [findingId, findingId]
  );
  const video = videoRow?.object_key
    ? {
        filename: String(videoRow.filename),
        sizeBytes: Number(videoRow.size_bytes),
        mimeType: videoRow.mime_type ? String(videoRow.mime_type) : null,
        reproSummary: String(videoRow.repro_summary || ""),
        body: async () => {
          const videoObject = await env.ARTIFACTS.get(String(videoRow.object_key));
          if (!videoObject) throw new Error("The finding video is missing from artifact storage.");
          return videoObject.body as unknown as BodyInit;
        }
      }
    : undefined;
  const current = await getWorkerFinding(env, findingId);
  const actions = workerSlackFindingActions(env);
  await postFindingToSlack(
    slackApiUrl(env),
    accessToken,
    channelId,
    current || finding,
    `${env.QA_SUITE_PUBLIC_URL}${findingPath(finding.publicNumber)}`,
    video,
    notificationKind,
    current && (env.BUGSPRAY_SLACK_SIGNING_SECRET || env.INTEGRATION_BROKER) ? {
      blocks: await actions.blocks(current), remember: ts => actions.remember(current, channelId, ts)
    } : undefined
  );
}

async function logIngestionEvent(
  env: BugsprayBindings,
  input: {
    outcome: IngestionOutcome;
    agentName?: string | null;
    sourceRunId?: string | null;
    findingId?: string | null;
    error?: string | null;
    details?: string[];
    metadataTitle?: string | null;
    metadataFields?: string[];
    artifactCount?: number;
  }
) {
  await run(
    env.DB,
    `INSERT INTO ingestion_events
      (id, created_at, outcome, agent_name, source_run_id, finding_id, error, details,
       metadata_title, metadata_fields, artifact_count)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      makeId("ingest"),
      nowIso(),
      input.outcome,
      input.agentName || null,
      input.sourceRunId || null,
      input.findingId || null,
      input.error || null,
      JSON.stringify(input.details || []),
      input.metadataTitle || null,
      JSON.stringify(input.metadataFields || []),
      input.artifactCount || 0
    ]
  );
}

async function listWorkerFindings(env: BugsprayBindings, searchParams: URLSearchParams) {
  const sortMap = {
    createdAt: "f.created_at",
    updatedAt: "f.updated_at",
    severity: "f.severity",
    status: "f.status",
    title: "f.title COLLATE NOCASE",
    url: "f.url COLLATE NOCASE",
    agent: "f.agent_name COLLATE NOCASE",
    lastResult: "latest.outcome",
    lastRepro: "latest.started_at"
  } as const;
  const requestedSort = searchParams.get("sort") || "createdAt";
  const sort = requestedSort in sortMap ? requestedSort as keyof typeof sortMap : "createdAt";
  const direction = searchParams.get("direction") === "asc" ? "ASC" : "DESC";
  const nullsLast = sort === "url" || sort === "agent" || sort === "lastResult" || sort === "lastRepro";
  const where = ["f.archived_at IS NULL"];
  if (searchParams.get("includeValidationDrafts") !== "true") {
    where.push("f.repro_validation_status IN ('not_required', 'passed')");
  }
  const tagWhere = [...where];
  const values: SqlValue[] = [];
  let exactSearchPattern: string | null = null;
  const status = searchParams.get("status");
  if (status) {
    if (!statuses.has(status as FindingStatus)) throw badRequest("Unsupported status.");
    where.push("f.status = ?");
    values.push(status);
  }
  const minSeverity = searchParams.get("minSeverity");
  if (minSeverity !== null) {
    const severity = Number(minSeverity);
    if (!Number.isFinite(severity)) throw badRequest("minSeverity must be a number.");
    where.push("f.severity >= ?");
    values.push(severity);
  }
  const maxSeverity = searchParams.get("maxSeverity");
  if (maxSeverity !== null) {
    const severity = Number(maxSeverity);
    if (!Number.isFinite(severity)) throw badRequest("maxSeverity must be a number.");
    where.push("f.severity <= ?");
    values.push(severity);
  }
  const severityLevel = searchParams.get("severityLevel");
  if (severityLevel !== null) {
    const filter = findingSeveritySqlFilter(severityLevel);
    if (!filter) throw badRequest("Unsupported severity level.");
    where.push(...filter.clauses);
    values.push(...filter.parameters);
  }
  const tagFilterDetails: string[] = [];
  const includedTags = validateTags(searchParams.getAll("includeTag"), tagFilterDetails, "includeTag", 50);
  const excludedTags = validateTags(searchParams.getAll("excludeTag"), tagFilterDetails, "excludeTag", 50);
  if (tagFilterDetails.length) throw badRequest("Invalid tag filter.", tagFilterDetails);
  if (includedTags.length) {
    where.push("EXISTS (SELECT 1 FROM json_each(f.tags) AS tag WHERE tag.value IN (SELECT value FROM json_each(?)))");
    values.push(JSON.stringify(includedTags));
  }
  if (excludedTags.length) {
    where.push("NOT EXISTS (SELECT 1 FROM json_each(f.tags) AS tag WHERE tag.value IN (SELECT value FROM json_each(?)))");
    values.push(JSON.stringify(excludedTags));
  }
  const lastRepro = searchParams.get("lastRepro");
  if (lastRepro !== null) {
    if (["reproduced", "not_reproduced", "inconclusive", "failed_to_run", "cancelled"].includes(lastRepro)) {
      where.push("latest.outcome = ?");
      values.push(lastRepro);
    } else if (lastRepro === "queued") {
      where.push("latest.runner_status IN ('queued', 'starting')");
    } else if (lastRepro === "running") {
      where.push("latest.runner_status = 'running'");
    } else if (lastRepro === "not_run") {
      where.push("latest.id IS NULL AND f.active_repro_script_artifact_id IS NOT NULL");
    } else if (lastRepro === "no_test") {
      where.push("latest.id IS NULL AND f.active_repro_script_artifact_id IS NULL");
    } else {
      throw badRequest("Unsupported last repro result.");
    }
  }
  const search = searchParams.get("q")?.trim().replace(/^#/, "");
  if (search) {
    const patterns = findingSearchPatterns(search);
    if (!patterns) throw badRequest("Search query is too long.", ["Use fewer words or fewer wildcard characters."]);
    where.push(FINDING_SEARCH_MATCH_SQL);
    values.push(JSON.stringify(patterns.tokens.length ? patterns.tokens : [patterns.exact]));
    exactSearchPattern = patterns.exact;
  }
  const pageParam = searchParams.get("page");
  const paginated = pageParam !== null;
  const requestedPage = Number(pageParam);
  if (paginated && (!Number.isSafeInteger(requestedPage) || requestedPage < 1)) {
    throw badRequest("page must be a positive integer.");
  }
  const from = `FROM findings f
    LEFT JOIN repro_runs latest ON latest.id = f.last_repro_run_id
    WHERE ${where.join(" AND ")}`;
  const total = paginated
    ? Number((await first(env.DB, `SELECT COUNT(*) AS total ${from}`, values))?.total || 0)
    : 0;
  const totalPages = Math.max(1, Math.ceil(total / FINDINGS_PAGE_SIZE));
  const page = paginated ? Math.min(requestedPage, totalPages) : 1;
  const rowValues = [...values];
  if (exactSearchPattern) rowValues.push(exactSearchPattern, exactSearchPattern, exactSearchPattern, exactSearchPattern);
  if (paginated) rowValues.push(FINDINGS_PAGE_SIZE, (page - 1) * FINDINGS_PAGE_SIZE);
  const rows = await all(
    env.DB,
    `SELECT ${FINDING_LIST_COLUMNS},
      latest.outcome AS latest_outcome,
      latest.runner_status AS latest_runner_status,
      latest.started_at AS latest_repro_at,
      (SELECT COUNT(*) FROM artifacts a WHERE a.finding_id = f.id) AS artifact_count,
      (f.active_repro_script_artifact_id IS NOT NULL) AS has_repro_script
     ${from}
     ORDER BY ${exactSearchPattern ? `CASE WHEN ${FINDING_SEARCH_EXACT_MATCH_SQL} THEN 1 ELSE 0 END DESC, ` : ""}${nullsLast ? `${sortMap[sort]} IS NULL, ` : ""}${sortMap[sort]} ${direction}, f.created_at DESC
     ${paginated ? "LIMIT ? OFFSET ?" : "LIMIT 500"}`,
    rowValues
  );
  if (!paginated) return { findings: rows.map(asFinding) };
  const tagRows = await all(
    env.DB,
    `SELECT DISTINCT tag.value
     FROM findings f, json_each(f.tags) AS tag
     WHERE ${tagWhere.join(" AND ")}
     ORDER BY tag.value COLLATE NOCASE`
  );
  return {
    findings: rows.map(asFinding),
    tags: tagRows.map((row) => String(row.value)),
    pagination: { page, pageSize: FINDINGS_PAGE_SIZE, total, totalPages }
  };
}

async function getWorkerFindingDetail(env: BugsprayBindings, id: string): Promise<FindingDetail | null> {
  const finding = await getWorkerFinding(env, id);
  if (!finding) return null;
  const artifacts = await listWorkerArtifacts(env, "finding_id = ?", [finding.id]);
  const runRows = await all(env.DB, "SELECT * FROM repro_runs WHERE finding_id = ? ORDER BY queued_at DESC, rowid DESC", [finding.id]);
  const reproRuns = await Promise.all(runRows.map(async (row) => {
    const reproRun = asReproRun(row);
    reproRun.artifacts = await listWorkerArtifacts(env, "repro_run_id = ?", [reproRun.id]);
    const timingArtifact = reproRun.artifacts.find((artifact) => artifact.kind === "repro_step_timing");
    if (timingArtifact) {
      reproRun.reproStepTimings = parseReproStepTimingArtifact(
        (await readJsonArtifact<unknown>(env, timingArtifact))[0]
      );
    }
    return reproRun;
  }));
  await enrichQueuedRuns(env, reproRuns);
  const consoleEntries = (await Promise.all(artifacts
    .filter((artifact) => artifact.kind === "console_log")
    .map((artifact) => readJsonArtifact<ConsoleLogEntry>(env, artifact)))).flat();
  const networkEntries = (await Promise.all(artifacts
    .filter((artifact) => artifact.kind === "network_log")
    .map((artifact) => readJsonArtifact<NetworkLogEntry>(env, artifact)))).flat();
  const latestReproReplacementRun = reproRuns.find((run) => run.validationPurpose === "replacement") || null;
  const activity = (await all(
    env.DB,
    "SELECT * FROM finding_activity WHERE finding_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 200",
    [finding.id]
  )).map(asFindingActivity);
  return {
    ...finding,
    nextOpenFinding: asNextOpenFinding(await first(env.DB, NEXT_OPEN_FINDING_SQL, [finding.createdAt])),
    activity,
    artifacts,
    reproRuns,
    latestReproRun: reproRuns.find((run) => run.id === finding.lastReproRunId) || null,
    reproReplacementStatus: workerReplacementStatus(finding, latestReproReplacementRun),
    latestReproReplacementRun,
    consoleEntries,
    networkEntries
  };
}

async function getWorkerFindingStatus(env: BugsprayBindings, id: string): Promise<FindingStatusDetail | null> {
  const finding = await getWorkerFinding(env, id);
  if (!finding) return null;
  const [latestRow, replacementRow] = await Promise.all([
    finding.lastReproRunId
      ? first(env.DB, "SELECT * FROM repro_runs WHERE id = ?", [finding.lastReproRunId])
      : null,
    first(
      env.DB,
      `SELECT * FROM repro_runs
       WHERE finding_id = ? AND validation_purpose = 'replacement'
       ORDER BY queued_at DESC, rowid DESC
       LIMIT 1`,
      [finding.id]
    )
  ]);
  const latestReproRun = latestRow ? asReproRun(latestRow) : null;
  const latestReproReplacementRun = replacementRow ? asReproRun(replacementRow) : null;
  await enrichQueuedRuns(env, [latestReproRun, latestReproReplacementRun]);
  return findingStatusDetail(
    finding,
    latestReproRun,
    workerReplacementStatus(finding, latestReproReplacementRun),
    latestReproReplacementRun
  );
}

async function enrichQueuedRuns(env: BugsprayBindings, runs: Array<ReproRun | null>) {
  const queued = runs.filter(
    (run, index): run is ReproRun =>
      Boolean(run && (run.runnerStatus === "queued" || run.runnerStatus === "starting")) &&
      runs.findIndex((candidate) => candidate?.id === run?.id) === index
  );
  await Promise.all(queued.map(async (run) => Object.assign(run, await runnerQueueState(env.DB, run.id))));
}

function workerReplacementStatus(
  finding: Finding,
  run: ReproRun | null
): FindingDetail["reproReplacementStatus"] {
  if (!run) return "not_requested";
  if (!run.finishedAt) return "pending";
  if (run.outcome === "failed_to_run") return "platform_error";
  if ((run.outcome === "reproduced" || run.outcome === "not_reproduced") &&
      run.reproScriptArtifactId === finding.activeReproScriptArtifactId) return "passed";
  return "rejected";
}

export async function cancelWorkerRepro(
  env: BugsprayBindings,
  reproRunId: string,
  stopRunnerJob: (jobId: string) => Promise<void>
) {
  const runRow = await first(env.DB, "SELECT * FROM repro_runs WHERE id = ?", [reproRunId]);
  if (!runRow) throw new HttpError(404, "Repro run not found.");
  const reproRun = asReproRun(runRow);
  if (reproRun.finishedAt) {
    if (reproRun.outcome === "cancelled") return { cancelled: true };
    throw new HttpError(409, "The repro run has already finished.");
  }
  const job = await first<RunnerJobRow>(env.DB, "SELECT * FROM runner_jobs WHERE repro_run_id = ? ORDER BY created_at DESC LIMIT 1", [reproRunId]);
  const artifacts = await all(env.DB, "SELECT id FROM artifacts WHERE repro_run_id = ? ORDER BY created_at", [reproRunId]);
  const timestamp = nowIso();
  const updates = [statement(
    env.DB,
    `UPDATE repro_runs
     SET runner_status = 'finished', finished_at = ?, outcome = 'cancelled', summary = ?, exit_code = NULL, error = NULL, created_artifacts = ?
     WHERE id = ? AND finished_at IS NULL`,
    [timestamp, "Stopped by user.", JSON.stringify(artifacts.map((artifact) => String(artifact.id))), reproRunId]
  )];
  if (job) {
    updates.push(statement(
      env.DB,
      "UPDATE runner_jobs SET status = 'finished', finished_at = ?, error = ? WHERE id = ? AND status != 'finished'",
      [timestamp, "Stopped by user.", job.id]
    ));
  }
  const [cancelled] = await env.DB.batch(updates);
  if (!Number(cancelled.meta.changes || 0)) {
    const latest = await first(env.DB, "SELECT outcome FROM repro_runs WHERE id = ?", [reproRunId]);
    if (latest?.outcome === "cancelled") return { cancelled: true };
    throw new HttpError(409, "The repro run has already finished.");
  }
  if (job && ["starting", "running"].includes(String(job.status))) {
    try {
      await stopRunnerJob(String(job.id));
    } catch (error) {
      console.error(`Could not stop runner job ${String(job.id)}:`, error);
    }
  }
  if (reproRun.validationPurpose) {
    await completeWorkerReproValidation(env, runRow, "cancelled");
  }
  return { cancelled: true };
}


function workerSlackToken(env: BugsprayBindings) {
  return async () => {
    const settings = await first(env.DB, "SELECT slack_access_token FROM settings WHERE id=1");
    return settings?.slack_access_token ? decryptJson<string>(env.BUGSPRAY_DATA_KEY, String(settings.slack_access_token)) : "";
  };
}

export function workerSlackAgentRelay(env: BugsprayBindings) {
  return createSlackAgentRelay({ store: createD1CatalogStore(env.DB), apiUrl: slackApiUrl(env),
    eventsUrl: env.BUGSPRAY_SLACK_AGENT_EVENTS_URL, token: workerSlackToken(env) });
}

export function workerSlackFindingActions(env: BugsprayBindings) {
  return createSlackFindingActions({
    store: createD1CatalogStore(env.DB), apiUrl: slackApiUrl(env), publicUrl: env.QA_SUITE_PUBLIC_URL,
    fixAgent: readFixAgentConfig(env), getFinding: id => getWorkerFinding(env, id),
    updateFinding: (id, body, actor, expectedStatus) => updateWorkerFinding(env, id, body, actor, expectedStatus),
    token: workerSlackToken(env),
    enqueue: async id => { await env.SLACK_ACTION_QUEUE.send({ kind: "slack-action", tenantId: env.BUGSPRAY_TENANT_ID, actionId: id }); }
  });
}

/** Uses the tenant's existing durable queue; the model does not own completion polling. */
export function workerSlackRetests(env: BugsprayBindings) {
  return createSlackRetests({ store: createD1CatalogStore(env.DB), apiUrl: slackApiUrl(env), publicUrl: env.QA_SUITE_PUBLIC_URL,
    token: workerSlackToken(env), getFinding: id => getWorkerFinding(env, id),
    startRepro: (id, runId) => startWorkerFindingRepro(env, id, runId),
    getRun: async id => { const row = await first(env.DB, "SELECT * FROM repro_runs WHERE id=?", [id]); return row ? asReproRun(row) : null; },
    enqueue: async id => { await env.SLACK_ACTION_QUEUE.send({ kind: "slack-retest", tenantId: env.BUGSPRAY_TENANT_ID, actionId: id }); }
  });
}

function registerFindingRoutes(app: express.Express, env: BugsprayBindings, dependencies: AppDependencies) {
  const { getFinding, listArtifacts, validateAuthSelection, stopRunnerJob } = dependencies;

  app.get("/api/findings", asyncRoute(async (req, res) => {
    res.json(await listWorkerFindings(env, new URL(req.originalUrl, "https://bugspray.invalid").searchParams));
  }));

  app.get("/api/findings/:id", asyncRoute(async (req, res) => {
    const view = req.query.view;
    if (view !== undefined && view !== "full" && view !== "status") {
      throw badRequest('view must be "full" or "status".');
    }
    const detail = view === "status"
      ? await getWorkerFindingStatus(env, routeParam(req.params.id))
      : await getWorkerFindingDetail(env, routeParam(req.params.id));
    if (!detail) return res.status(404).json({ error: "Finding not found." });
    res.json(detail);
  }));

  app.patch("/api/findings/:id", asyncRoute(async (req, res) => {
    res.json(await updateWorkerFinding(env, routeParam(req.params.id), req.body, responseFindingActivityActor(res)));
  }));

  app.post("/api/findings/:id/comments", asyncRoute(async (req, res) => {
    const finding = await getFinding(routeParam(req.params.id));
    if (!finding) return res.status(404).json({ error: "Finding not found." });
    const body = parseFindingComment(req.body?.body);
    const timestamp = nowIso();
    const activityId = makeId("activity");
    const actor = responseFindingActivityActor(res);
    await env.DB.batch([
      findingActivityStatement(env, {
        findingId: finding.id,
        kind: "comment",
        actor,
        body,
        createdAt: timestamp
      }, activityId),
      statement(env.DB, "UPDATE findings SET updated_at = ? WHERE id = ?", [timestamp, finding.id])
    ]);
    res.status(201).json(asFindingActivity((await first(
      env.DB,
      "SELECT * FROM finding_activity WHERE id = ?",
      [activityId]
    ))!));
  }));

  app.delete("/api/findings/:id", asyncRoute(async (req, res) => {
    const finding = await getFinding(routeParam(req.params.id));
    if (!finding) return res.status(404).json({ error: "Finding not found." });
    const result = await archiveWorkerFinding(env, finding.id);
    if (!result.meta.changes) return res.status(404).json({ error: "Finding not found." });
    res.json({ archived: true });
  }));

  app.delete("/api/findings/:id/validation-draft", asyncRoute(async (req, res) => {
    res.json(await withdrawWorkerValidationDraft(env, routeParam(req.params.id)));
  }));

  app.post("/api/findings/:id/linear", asyncRoute(async (req, res) => {
    const finding = await getFinding(routeParam(req.params.id));
    if (!finding) return res.status(404).json({ error: "Finding not found." });
    if (finding.linearIssueUrl) {
      await reconcileWorkerLinearIssueAssignee(env, finding.id);
      await reconcileWorkerLinearIssuePriority(env, finding.id);
      await reconcileWorkerLinearIssueStatus(env, finding.id);
      return res.json({ created: false, issue: linkedLinearIssue(finding) });
    }
    const actor = responseActor(res);
    const created = await createAndLinkWorkerLinearIssue(
      env,
      finding,
      `${env.QA_SUITE_PUBLIC_URL}${findingPath(finding.publicNumber)}`,
      responseAttribution(res)
    );
    await writeAuditEvent(env, actor, "CREATE_LINEAR_ISSUE", `${finding.id}:${created.identifier}`, 201);
    res.status(201).json({ created: true, issue: created });
  }));

  app.post("/api/findings/:id/github", asyncRoute(async (req, res) => {
    const finding = await getFinding(routeParam(req.params.id));
    if (!finding) return res.status(404).json({ error: "Finding not found." });
    if (finding.githubIssueUrl) {
      await reconcileWorkerGitHubFindingIssue(env, finding.id);
      return res.json({ created: false, issue: linkedGitHubIssue(finding) });
    }
    const created = await createAndLinkWorkerGitHubIssue(
      env,
      finding,
      `${env.QA_SUITE_PUBLIC_URL}${findingPath(finding.publicNumber)}`
    );
    res.status(201).json({ created: true, issue: created });
  }));

  app.post("/api/findings/:id/repro", asyncRoute(async (req, res) => {
    res.status(202).json(await startWorkerFindingRepro(env, routeParam(req.params.id)));
  }));

  app.post("/api/slack-retests", asyncRoute(async (req, res) => {
    res.status(202).json(await workerSlackRetests(env).request(req.body));
  }));

  app.post("/api/findings/:id/slack", asyncRoute(async (req, res) => {
    const findingId = await sendWorkerFindingToSlack(env, routeParam(req.params.id));
    await writeAuditEvent(env, responseActor(res), "SEND_SLACK_FINDING", findingId, 201);
    res.status(201).json({ sent: true });
  }));

  app.post("/api/findings/:id/fix-verifications", asyncRoute(async (req, res) => {
    res.status(202).json(await startWorkerFixVerification(env, routeParam(req.params.id), req.body));
  }));

  app.post("/api/findings/:id/repro-script", asyncRoute(async (req, res) => {
    const findingId = routeParam(req.params.id);
    const result = await replaceWorkerReproScript(env, findingId, req.body.reproScript);
    await writeAuditEvent(env, responseActor(res), "REPLACE_REPRO_SCRIPT", `/api/findings/${result.id}`, 202);
    res.status(202).json(result);
  }));

  app.post("/api/findings/:id/repro-validation", asyncRoute(async (req, res) => {
    res.status(202).json(await retryWorkerReproValidation(env, routeParam(req.params.id), req.body.reproScript, req.body.reproSteps));
  }));

  app.delete("/api/repro-runs/:id", asyncRoute(async (req, res) => {
    res.json(await cancelWorkerRepro(env, routeParam(req.params.id), stopRunnerJob));
  }));

  app.get("/api/repro-runs/:id", asyncRoute(async (req, res) => {
    const row = await first(env.DB, "SELECT * FROM repro_runs WHERE id = ?", [routeParam(req.params.id)]);
    if (!row) return res.status(404).json({ error: "Repro run not found." });
    const reproRun = asReproRun(row);
    reproRun.artifacts = await listArtifacts("repro_run_id = ?", [reproRun.id]);
    const timingArtifact = reproRun.artifacts.find((artifact) => artifact.kind === "repro_step_timing");
    if (timingArtifact) {
      reproRun.reproStepTimings = parseReproStepTimingArtifact(
        (await readJsonArtifact<unknown>(env, timingArtifact))[0]
      );
    }
    res.json(reproRun);
  }));

  registerFindingPrReviewRoutes(app, {
    store: createD1SuiteRegistryStore(env.DB), origin: env.QA_SUITE_PUBLIC_URL, key: env.BUGSPRAY_DATA_KEY,
    perform: async operation => {
      const broker = await readIntegrationBrokerConfig(env);
      if (broker) return brokerRequest(broker, "/internal/github/user-review", env.BUGSPRAY_TENANT_ID, { operation }, { preserveSafeClientErrors: true });
      return githubUserReview({ clientId: env.BUGSPRAY_GITHUB_USER_CLIENT_ID || "", clientSecret: env.BUGSPRAY_GITHUB_USER_CLIENT_SECRET || "", apiUrl: githubAppConfig(env)?.apiUrl || "https://api.github.com", app: githubAppConfig(env) }, operation);
    }
  });
  registerFindingPrMergeRoute(app, {
    store: createD1SuiteRegistryStore(env.DB),
    readiness: async (installationId, pullRequestUrl, expectedHeadSha) => {
      const broker = await readIntegrationBrokerConfig(env);
      if (broker) return brokerRequest(broker, "/internal/github/pull-request/readiness", env.BUGSPRAY_TENANT_ID,
        { installationId, pullRequestUrl, expectedHeadSha });
      const config = githubAppConfig(env);
      if (!config) throw new HttpError(409, "The GitHub App is not configured for this deployment.");
      return linkedPullRequestReadiness(config, installationId, pullRequestUrl, expectedHeadSha);
    }
  });

  app.get("/api/repro-runs/:id/pull-request-status", asyncRoute(async (req, res) => {
    const row = await first(env.DB, "SELECT verification_pull_request_url FROM repro_runs WHERE id = ?", [routeParam(req.params.id)]);
    if (!row) return res.status(404).json({ error: "Repro run not found." });
    res.json({ status: await workerGitHubPullRequestStatus(env, String(row.verification_pull_request_url || "")) });
  }));
}

async function archiveWorkerFinding(env: BugsprayBindings, findingId: string) {
  const timestamp = nowIso();
  return run(
    env.DB,
    "UPDATE findings SET archived_at = ?, updated_at = ? WHERE id = ? AND archived_at IS NULL",
    [timestamp, timestamp, findingId]
  );
}

async function workerGitHubPullRequestStatus(env: BugsprayBindings, pullRequestUrl: string) {
  if (!pullRequestUrl) return null;
  try {
    const settings = await first(env.DB, "SELECT github_installation_id FROM settings WHERE id = 1");
    const installationId = Number(settings?.github_installation_id);
    const broker = await readIntegrationBrokerConfig(env);
    const config = githubAppConfig(env);
    if ((!broker && !config) || !Number.isSafeInteger(installationId) || installationId < 1) return null;
    if (broker) {
      const result = await brokerRequest<{ status: GitHubPullRequestStatus | null }>(
        broker,
        "/internal/github/pull-request",
        env.BUGSPRAY_TENANT_ID,
        { installationId, pullRequestUrl }
      );
      return result.status;
    }
    return await getGitHubPullRequestStatus(config!, installationId, pullRequestUrl);
  } catch (error) {
    console.warn("Could not read GitHub pull request status", error);
    return null;
  }
}

async function startWorkerFindingRepro(env: BugsprayBindings, findingId: string, reservedRunId?: string) {
  const finding = await getWorkerFinding(env, findingId);
  if (!finding) throw new HttpError(404, "Finding not found.");
  if (reservedRunId) {
    const existing = await first(env.DB, "SELECT id, finding_id, runner_status FROM repro_runs WHERE id=?", [reservedRunId]);
    if (existing) {
      if (existing.finding_id !== finding.id) throw new HttpError(409, "The reserved repro belongs to another finding.");
      if (existing.runner_status === "queued") await wakeQueuedRunnerJobs(env);
      return { reproRunId: reservedRunId, status: "queued" };
    }
  }
  const script = finding.activeReproScriptArtifactId && await first(
    env.DB,
    "SELECT id FROM artifacts WHERE id = ? AND finding_id = ? AND kind = 'repro_script'",
    [finding.activeReproScriptArtifactId, finding.id]
  );
  if (!script) throw new HttpError(409, "No repro script is attached to this finding.");
  const recentRuns = await all(env.DB, `SELECT * FROM repro_runs
    WHERE finding_id = ? AND repro_script_artifact_id = ?
      AND validation_purpose IS NULL AND verification_pull_request_url IS NULL
      AND finished_at IS NOT NULL
    ORDER BY finished_at DESC, started_at DESC
    LIMIT 2`, [finding.id, String(script.id)]);
  enforceCanonicalReproPause(recentRuns.map(asReproRun));
  await validateWorkerAuthSelection(env, finding.requiresAuth, finding.authProfileId);
  const { reproRunId, timestamp, job } = await prepareQueuedReproJob(env, reservedRunId);
  await env.DB.batch([
    statement(env.DB, `INSERT INTO repro_runs
      (id, finding_id, started_at, created_artifacts, runner_status, repro_script_artifact_id)
      VALUES (?, ?, ?, '[]', 'queued', ?)`, [reproRunId, finding.id, timestamp, String(script.id)]),
    queuedReproJobStatement(env, { job, reproRunId, timestamp }),
    statement(env.DB, "UPDATE findings SET last_repro_run_id = ?, updated_at = ? WHERE id = ?", [
      reproRunId,
      timestamp,
      finding.id
    ])
  ]);
  await env.REPRO_QUEUE.send(runnerQueueMessage(env, job));
  return { reproRunId, status: "queued" };
}

function parseWorkerFixVerificationInput(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw badRequest("Fix verification input must be an object.");
  }
  const input = value as Record<string, unknown>;
  const commitSha = typeof input.commitSha === "string" ? input.commitSha.trim().toLowerCase() : "";
  if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(commitSha)) {
    throw badRequest("commitSha must be a full 40- or 64-character hexadecimal commit SHA.");
  }
  const targetUrl = input.targetUrl === undefined || input.targetUrl === null || input.targetUrl === ""
    ? null
    : requiredHttpUrl(input.targetUrl, "targetUrl");
  if (input.reproScript !== undefined && input.reproScript !== null &&
      (typeof input.reproScript !== "object" || Array.isArray(input.reproScript))) {
    throw badRequest("reproScript must be an object.");
  }
  if (input.reproScript !== undefined && input.reproScript !== null && !targetUrl) {
    throw badRequest("targetUrl is required when reproScript is provided.");
  }
  return {
    pullRequestUrl: requiredHttpUrl(input.pullRequestUrl, "pullRequestUrl"),
    commitSha,
    targetUrl,
    reproScript: input.reproScript === undefined || input.reproScript === null
      ? null
      : input.reproScript as Record<string, unknown>
  };
}

/**
 * Runs one finding's canonical repro script against a candidate build. Exported because the PR
 * gate's blocking tier replays findings through exactly this path rather than a parallel one.
 *
 * A `hypothetical` run answers "would this diff bring the bug back" about one candidate build.
 * It is not an observation about the product, so it never becomes the finding's latest repro run
 * and never rewrites its status; `findings.last_repro_run_id` is what the completion callback
 * matches on before it writes a status, so leaving it alone is what keeps the two apart.
 */
export async function startWorkerFixVerification(
  env: BugsprayBindings,
  findingId: string,
  value: unknown,
  options: { hypothetical?: boolean } = {}
) {
  const finding = await getWorkerFinding(env, findingId);
  if (!finding) throw new HttpError(404, "Finding not found.");
  const canonical = !options.hypothetical;
  const input = parseWorkerFixVerificationInput(value);
  const reproRunId = makeId("repro");
  const timestamp = nowIso();
  if (!input.targetUrl) {
    await env.DB.batch([
      statement(env.DB, `INSERT INTO repro_runs
        (id, finding_id, started_at, finished_at, outcome, summary, created_artifacts, runner_status,
         verification_pull_request_url, verification_commit_sha)
        VALUES (?, ?, ?, ?, 'not_run', ?, '[]', 'finished', ?, ?)`, [
        reproRunId,
        finding.id,
        timestamp,
        timestamp,
        "PR submitted without verification.",
        input.pullRequestUrl,
        input.commitSha
      ]),
      ...(canonical
        ? [statement(env.DB, "UPDATE findings SET updated_at = ? WHERE id = ?", [timestamp, finding.id])]
        : [])
    ]);
    return {
      reproRunId,
      status: "not_run",
      pullRequestUrl: input.pullRequestUrl,
      commitSha: input.commitSha,
      targetUrl: null
    };
  }
  await validateWorkerAuthSelection(env, finding.requiresAuth, finding.authProfileId, input.targetUrl);
  const uploadedObjectKeys: string[] = [];
  let persisted = false;
  try {
    let scriptArtifactId: string;
    let uploadedScriptStatement: ReturnType<typeof statement> | undefined;
    if (input.reproScript) {
      const [upload] = await putInlineUploads(
        env,
        [{ field: "reproScript", ...input.reproScript }],
        uploadedObjectKeys
      );
      await enforceStoredReproScriptPreflight(env, upload, finding.reproSteps.length);
      scriptArtifactId = makeId("artifact");
      uploadedScriptStatement = statement(env.DB, `INSERT INTO artifacts
        (id, finding_id, repro_run_id, kind, filename, mime_type, size_bytes, object_key, created_at)
        VALUES (?, NULL, ?, 'repro_script', ?, ?, ?, ?, ?)`, [
        scriptArtifactId,
        reproRunId,
        upload.filename,
        upload.mimeType,
        upload.sizeBytes,
        upload.objectKey,
        timestamp
      ]);
    } else {
      const canonicalScript = finding.activeReproScriptArtifactId && await first(
        env.DB,
        "SELECT id FROM artifacts WHERE id = ? AND finding_id = ? AND kind = 'repro_script'",
        [finding.activeReproScriptArtifactId, finding.id]
      );
      if (!canonicalScript) throw new HttpError(409, "No canonical repro script is attached to this finding.");
      scriptArtifactId = String(canonicalScript.id);
    }
    const job = await createRunnerJob(env, { kind: "repro", reproRunId }, false);
    const statements = [
      statement(env.DB, `INSERT INTO repro_runs
        (id, finding_id, started_at, created_artifacts, runner_status, repro_script_artifact_id,
         verification_pull_request_url, verification_commit_sha, verification_target_url)
        VALUES (?, ?, ?, '[]', 'queued', ?, ?, ?, ?)`, [
        reproRunId,
        finding.id,
        timestamp,
        scriptArtifactId,
        input.pullRequestUrl,
        input.commitSha,
        input.targetUrl
      ]),
      statement(env.DB, `INSERT INTO runner_jobs
        (id, kind, repro_run_id, auth_profile_id, status, token_hash, token_expires_at, created_at)
        VALUES (?, 'repro', ?, NULL, 'queued', ?, ?, ?)`, [
        job.jobId,
        reproRunId,
        job.tokenHash,
        job.expiresAt,
        timestamp
      ]),
      ...(canonical
        ? [statement(env.DB, "UPDATE findings SET last_repro_run_id = ?, updated_at = ? WHERE id = ?", [
          reproRunId,
          timestamp,
          finding.id
        ])]
        : [])
    ];
    if (uploadedScriptStatement) statements.splice(1, 0, uploadedScriptStatement);
    await env.DB.batch(statements);
    persisted = true;
    try {
      await env.REPRO_QUEUE.send(runnerQueueMessage(env, job));
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      await env.DB.batch([
        statement(env.DB, `UPDATE repro_runs SET runner_status = 'finished', finished_at = ?,
          outcome = 'failed_to_run', summary = ?, error = ? WHERE id = ?`, [
          nowIso(),
          "The fix verification job could not be queued.",
          detail,
          reproRunId
        ]),
        statement(env.DB, "UPDATE runner_jobs SET status = 'finished', finished_at = ?, error = ? WHERE id = ?", [
          nowIso(),
          detail,
          job.jobId
        ])
      ]);
      return {
        reproRunId,
        status: "failed_to_run",
        pullRequestUrl: input.pullRequestUrl,
        commitSha: input.commitSha,
        targetUrl: input.targetUrl
      };
    }
    return {
      reproRunId,
      status: "queued",
      pullRequestUrl: input.pullRequestUrl,
      commitSha: input.commitSha,
      targetUrl: input.targetUrl
    };
  } catch (error) {
    if (!persisted && uploadedObjectKeys.length) await env.ARTIFACTS.delete(uploadedObjectKeys).catch(() => {});
    throw error;
  }
}

async function replaceWorkerReproScript(env: BugsprayBindings, findingId: string, reproScript: unknown) {
  const finding = await getWorkerFinding(env, findingId);
  if (!finding || finding.archivedAt) throw new HttpError(404, "Finding not found.");
  if (!finding.activeReproScriptArtifactId || !["not_required", "passed"].includes(finding.reproValidationStatus)) {
    throw new HttpError(409, "Only a published finding with an active repro script can replace that script.");
  }
  if (["dismissed", "duplicate"].includes(finding.status)) {
    throw new HttpError(409, "Dismissed and duplicate findings cannot replace their repro scripts.");
  }
  if (await first(env.DB, `SELECT id FROM repro_runs
    WHERE finding_id = ? AND validation_purpose = 'replacement' AND finished_at IS NULL LIMIT 1`, [finding.id])) {
    throw new HttpError(409, "Another repro script replacement is already pending.");
  }
  await validateWorkerAuthSelection(env, finding.requiresAuth, finding.authProfileId);
  if (!reproScript || typeof reproScript !== "object" || Array.isArray(reproScript)) {
    throw badRequest("reproScript must be an object.");
  }

  const uploadedObjectKeys: string[] = [];
  let persisted = false;
  try {
    const [upload] = await putInlineUploads(
      env,
      [{ field: "reproScript", ...(reproScript as Record<string, unknown>) }],
      uploadedObjectKeys
    );
    await enforceStoredReproScriptPreflight(env, upload, finding.reproSteps.length);
    const artifactId = makeId("artifact");
    const reproRunId = makeId("repro");
    const timestamp = nowIso();
    const expectedOutcome = finding.status === "fixed" ? "not_reproduced" : "reproduced";
    const attemptRow = await first<{ attempt: number }>(
      env.DB,
      `SELECT COALESCE(MAX(validation_attempt), 0) + 1 AS attempt FROM repro_runs
       WHERE finding_id = ? AND validation_purpose = 'replacement'`,
      [finding.id]
    );
    const attempt = Number(attemptRow?.attempt || 1);
    const job = await createRunnerJob(env, { kind: "repro", reproRunId }, false);
    await env.DB.batch([
      statement(env.DB, `INSERT INTO artifacts
        (id, finding_id, repro_run_id, kind, filename, mime_type, size_bytes, object_key, created_at)
        VALUES (?, ?, NULL, 'repro_script', ?, ?, ?, ?, ?)`, [
        artifactId, finding.id, upload.filename, upload.mimeType, upload.sizeBytes, upload.objectKey, timestamp
      ]),
      statement(env.DB, `INSERT INTO repro_runs
        (id, finding_id, started_at, created_artifacts, runner_status, repro_script_artifact_id,
         validation_attempt, validation_purpose, validation_expected_outcome, platform_retry)
        VALUES (?, ?, ?, '[]', 'queued', ?, ?, 'replacement', ?, 0)`, [
        reproRunId, finding.id, timestamp, artifactId, attempt, expectedOutcome
      ]),
      queuedReproJobStatement(env, { job, reproRunId, timestamp }),
      statement(env.DB, "UPDATE findings SET updated_at = ? WHERE id = ?", [timestamp, finding.id])
    ]);
    persisted = true;
    if (!await queueStoredValidationJob(env, { job, reproRunId, findingId: finding.id, purpose: "replacement" })) {
      return {
        id: finding.id,
        reproRunId,
        candidateReproScriptArtifactId: artifactId,
        activeReproScriptArtifactId: finding.activeReproScriptArtifactId,
        expectedOutcome,
        validationAttempt: attempt,
        reproReplacementStatus: "platform_error"
      };
    }
    return {
      id: finding.id,
      reproRunId,
      candidateReproScriptArtifactId: artifactId,
      activeReproScriptArtifactId: finding.activeReproScriptArtifactId,
      expectedOutcome,
      validationAttempt: attempt,
      reproReplacementStatus: "pending"
    };
  } catch (error) {
    if (!persisted && uploadedObjectKeys.length) await env.ARTIFACTS.delete(uploadedObjectKeys).catch(() => {});
    if (!persisted && await first(env.DB, `SELECT id FROM repro_runs
      WHERE finding_id = ? AND validation_purpose = 'replacement' AND finished_at IS NULL LIMIT 1`, [finding.id])) {
      throw new HttpError(409, "Another repro script replacement is already pending.");
    }
    throw error;
  }
}

async function withdrawWorkerValidationDraft(env: BugsprayBindings, findingId: string) {
  const finding = await getWorkerFinding(env, findingId);
  if (!finding || finding.archivedAt) throw new HttpError(404, "Finding not found.");
  if (!["action_required", "platform_error"].includes(finding.reproValidationStatus)) {
    throw new HttpError(409, "Only an action_required or platform_error validation draft can be withdrawn.");
  }
  await archiveWorkerFinding(env, finding.id);
  return { id: finding.id, withdrawn: true };
}

async function retryWorkerReproValidation(env: BugsprayBindings, findingId: string, reproScript: unknown, reproSteps: unknown) {
  const finding = await getWorkerFinding(env, findingId);
  if (!finding) throw new HttpError(404, "Finding not found.");
  if (!["action_required", "platform_error"].includes(finding.reproValidationStatus)) {
    throw new HttpError(409, "Only an action_required or platform_error validation draft can be retried.");
  }
  await validateWorkerAuthSelection(env, finding.requiresAuth, finding.authProfileId);
  const revisedSteps = parseReproValidationSteps(reproSteps, reproScript !== undefined);
  if (finding.reproValidationStatus === "platform_error" && reproScript === undefined) {
    const previousRun = await first(env.DB, `SELECT * FROM repro_runs
      WHERE finding_id = ? AND validation_purpose = 'submission' AND repro_script_artifact_id IS NOT NULL
      ORDER BY started_at DESC LIMIT 1`, [finding.id]);
    if (!previousRun) throw new HttpError(409, "No submitted repro script is available to retry.");
    const claimed = await run(
      env.DB,
      "UPDATE findings SET repro_validation_status = 'pending', updated_at = ? WHERE id = ? AND repro_validation_status = 'platform_error'",
      [nowIso(), finding.id]
    );
    if (!Number(claimed.meta.changes || 0)) {
      throw new HttpError(409, "Another validation attempt has already been queued.");
    }
    try {
      const reproRunId = await queueWorkerValidationRun(env, previousRun, { platformRetry: true });
      const status = await first<{ repro_validation_status: string }>(
        env.DB,
        "SELECT repro_validation_status FROM findings WHERE id = ?",
        [finding.id]
      );
      return {
        id: finding.id,
        reproValidationStatus: status?.repro_validation_status || "platform_error",
        reproRunId,
        validationAttempt: Number(previousRun.validation_attempt || 1)
      };
    } catch (error) {
      await run(
        env.DB,
        "UPDATE findings SET repro_validation_status = 'platform_error', updated_at = ? WHERE id = ? AND repro_validation_status = 'pending'",
        [nowIso(), finding.id]
      ).catch(() => {});
      throw error;
    }
  }
  if (reproScript === undefined) throw badRequest("A revised repro script is required after action_required validation.");
  const claimed = await run(
    env.DB,
    "UPDATE findings SET repro_validation_status = 'pending', updated_at = ? WHERE id = ? AND repro_validation_status = ?",
    [nowIso(), finding.id, finding.reproValidationStatus]
  );
  if (!Number(claimed.meta.changes || 0)) {
    throw new HttpError(409, "Another revised validation attempt has already been queued.");
  }
  const uploadedObjectKeys: string[] = [];
  let persisted = false;
  try {
    const [upload] = await putInlineUploads(env, [{ field: "reproScript", ...(reproScript as object) }], uploadedObjectKeys);
    await enforceStoredReproScriptPreflight(env, upload, (revisedSteps ?? finding.reproSteps).length);
    const attemptRow = await first<{ attempt: number }>(
      env.DB,
      `SELECT COALESCE(MAX(validation_attempt), 0) + 1 AS attempt FROM repro_runs
       WHERE finding_id = ? AND validation_purpose = 'submission'`,
      [finding.id]
    );
    const attempt = Number(attemptRow?.attempt || 1);
    const artifactId = makeId("artifact");
    const reproRunId = makeId("repro");
    const timestamp = nowIso();
    const job = await createRunnerJob(env, { kind: "repro", reproRunId }, false);
    await env.DB.batch([
      statement(env.DB, `INSERT INTO artifacts
        (id, finding_id, repro_run_id, kind, filename, mime_type, size_bytes, object_key, created_at)
        VALUES (?, ?, NULL, 'repro_script', ?, ?, ?, ?, ?)`, [
        artifactId, finding.id, upload.filename, upload.mimeType, upload.sizeBytes, upload.objectKey, timestamp
      ]),
      statement(env.DB, `INSERT INTO repro_runs
        (id, finding_id, started_at, created_artifacts, runner_status, repro_script_artifact_id,
         validation_attempt, platform_retry, validation_purpose, validation_expected_outcome)
        VALUES (?, ?, ?, '[]', 'queued', ?, ?, 0, 'submission', 'reproduced')`, [
        reproRunId, finding.id, timestamp, artifactId, attempt
      ]),
      queuedReproJobStatement(env, { job, reproRunId, timestamp }),
      statement(env.DB, `UPDATE findings
        SET last_repro_run_id = ?, updated_at = ?, repro_steps = ? WHERE id = ?`, [
        reproRunId, timestamp, JSON.stringify(revisedSteps ?? finding.reproSteps), finding.id
      ])
    ]);
    persisted = true;
    if (!await queueStoredValidationJob(env, { job, reproRunId, findingId: finding.id, purpose: "submission" })) {
      return { id: finding.id, reproValidationStatus: "platform_error", reproRunId, validationAttempt: attempt };
    }
    return { id: finding.id, reproValidationStatus: "pending", reproRunId, validationAttempt: attempt };
  } catch (error) {
    if (!persisted) {
      if (uploadedObjectKeys.length) await env.ARTIFACTS.delete(uploadedObjectKeys).catch(() => {});
      await run(
        env.DB,
        "UPDATE findings SET repro_validation_status = ?, updated_at = ? WHERE id = ? AND repro_validation_status = 'pending'",
        [finding.reproValidationStatus, nowIso(), finding.id]
      ).catch(() => {});
    }
    throw error;
  }
}

async function enforceStoredReproScriptPreflight(
  env: BugsprayBindings,
  upload: StoredUpload,
  expectedReproStepCount: number
) {
  const object = await env.ARTIFACTS.get(upload.objectKey);
  if (!object) throw badRequest("reproScript upload is missing from artifact storage.");
  return enforceReproScriptPreflight(await object.text(), expectedReproStepCount);
}

async function readJsonArtifact<T>(env: BugsprayBindings, artifact: Artifact): Promise<T[]> {
  if (!artifact.storagePath) return [];
  const object = await env.ARTIFACTS.get(artifact.storagePath);
  if (!object) return [];
  try {
    const parsed = JSON.parse(await object.text()) as unknown;
    if (Array.isArray(parsed)) return parsed as T[];
    if (parsed && typeof parsed === "object" && Array.isArray((parsed as { entries?: unknown }).entries)) {
      return (parsed as { entries: T[] }).entries;
    }
    return [parsed as T];
  } catch {
    return [];
  }
}

function parseByteRange(value: string | undefined, size: number) {
  if (!value) return null;
  const match = /^bytes=(\d+)-(\d*)$/.exec(value);
  if (!match) throw new HttpError(416, "Unsupported Range header.");
  const offset = Number(match[1]);
  const end = match[2] ? Number(match[2]) : size - 1;
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(end) || offset < 0 || end < offset || end >= size) {
    throw new HttpError(416, "Requested range is outside the artifact.");
  }
  return { offset, length: end - offset + 1 };
}

async function createLinearIssue(
  env: BugsprayBindings,
  finding: Finding,
  bugsprayUrl: string,
  createdBy?: string
): Promise<LinearIssueLink> {
  const settings = await first(env.DB, "SELECT linear_oauth_tokens, linear_team_id FROM settings WHERE id = 1");
  const teamId = configuredLinearTeamId(settings?.linear_oauth_tokens, settings?.linear_team_id);
  if (!teamId) throw badRequest("Linear is not configured. Connect Linear and select a team in Settings.");
  const description = issueDescription(finding, bugsprayUrl, createdBy);
  const authorization = `Bearer ${await linearAccessToken(env)}`;
  return createLinearFindingIssue(linearApiUrl(env), authorization, { teamId, finding, description, createdBy });
}

async function syncWorkerLinearIssueAssignee(
  env: BugsprayBindings,
  finding: Finding
) {
  await updateLinearFindingAssignee(linearApiUrl(env), workerLinearAuthorization(env), finding);
}

async function requireWorkerFinding(env: BugsprayBindings, findingId: string) {
  const finding = await getWorkerFinding(env, findingId);
  if (!finding) throw new HttpError(404, "Finding not found.");
  return finding;
}

async function reconcileWorkerLinearIssueAssignee(env: BugsprayBindings, findingId: string) {
  await requireStableWorkerLinearIssue(
    convergeLinearIssueAssignee(() => requireWorkerFinding(env, findingId),
      (finding) => syncWorkerLinearIssueAssignee(env, finding)),
    "Finding assignment kept changing. Retry the assignment."
  );
}

async function syncWorkerLinearIssuePriority(env: BugsprayBindings, finding: Finding) {
  await updateLinearFindingPriority(linearApiUrl(env), workerLinearAuthorization(env), finding);
}

async function reconcileWorkerLinearIssuePriority(env: BugsprayBindings, findingId: string) {
  await requireStableWorkerLinearIssue(
    convergeLinearIssuePriority(() => requireWorkerFinding(env, findingId),
      (finding) => syncWorkerLinearIssuePriority(env, finding)),
    "Finding severity kept changing. Retry the severity update."
  );
}

async function syncWorkerLinearIssueStatus(env: BugsprayBindings, finding: Finding) {
  return updateLinearFindingStatus(linearApiUrl(env), workerLinearAuthorization(env), finding);
}

async function reconcileWorkerLinearIssueStatus(env: BugsprayBindings, findingId: string) {
  await requireStableWorkerLinearIssue(
    convergeLinearIssueStatus(() => requireWorkerFinding(env, findingId),
      (finding) => syncWorkerLinearIssueStatus(env, finding)),
    "Finding status kept changing. Retry the status update."
  );
}

async function requireStableWorkerLinearIssue(stable: Promise<boolean>, message: string) {
  if (!await stable) throw new HttpError(409, message);
}

async function recoverWorkerLinearIssueStatus(
  env: BugsprayBindings,
  findingId: string,
  compensation?: LinearIssueStatusCompensation
) {
  if (compensation) {
    await restoreLinearIssueStatus(
      linearApiUrl(env),
      `Bearer ${await linearAccessToken(env)}`,
      compensation
    );
  }
  await reconcileWorkerLinearIssueStatus(env, findingId);
}

async function recoverWorkerFindingIssueStatus(
  env: BugsprayBindings,
  findingId: string,
  compensation?: LinearIssueStatusCompensation
) {
  await Promise.all([
    recoverWorkerLinearIssueStatus(env, findingId, compensation),
    reconcileWorkerGitHubFindingIssue(env, findingId)
  ]);
}

async function recoverWorkerLinearIssueChanges(
  env: BugsprayBindings,
  findingId: string,
  ...changes: [boolean, boolean, boolean, LinearIssueStatusCompensation?, unknown?]
) {
  const [assignment, priority, status, statusCompensation, error] = changes;
  await recoverLinearIssueChanges({
    assignment,
    priority,
    status,
    statusCompensation,
    error,
    recoverStatus: (compensation) => recoverWorkerLinearIssueStatus(env, findingId, compensation),
    reconcilePriority: () => reconcileWorkerLinearIssuePriority(env, findingId),
    reconcileAssignee: () => reconcileWorkerLinearIssueAssignee(env, findingId)
  });
}

async function withWorkerLinearIssueRecovery<T>(
  operation: () => Promise<T>,
  recover: (error: unknown) => Promise<void>
) {
  try {
    return await operation();
  } catch (error) {
    await recover(error);
    throw error;
  }
}

async function throwWorkerAssignmentConflict(env: BugsprayBindings, findingId: string): Promise<never> {
  if (!await getWorkerFinding(env, findingId)) throw new HttpError(404, "Finding not found.");
  await reconcileWorkerLinearIssueAssignee(env, findingId);
  throw new HttpError(409, "Finding assignment changed concurrently. Retry the assignment.");
}

async function throwWorkerStatusConflict(
  env: BugsprayBindings,
  findingId: string,
  compensation?: LinearIssueStatusCompensation
): Promise<never> {
  await recoverWorkerFindingIssueStatus(env, findingId, compensation);
  throw new HttpError(409, "Finding status changed concurrently. Retry the status update.");
}

async function refreshWorkerFindingAfterLinkChange(
  env: BugsprayBindings,
  previous: Finding,
  current: Finding | null
) {
  if (current && linearIssueReference(current) !== linearIssueReference(previous)) {
    await Promise.all([
      reconcileWorkerLinearIssueAssignee(env, previous.id),
      reconcileWorkerLinearIssuePriority(env, previous.id),
      reconcileWorkerLinearIssueStatus(env, previous.id)
    ]);
    return getWorkerFinding(env, previous.id);
  }
  return current;
}

async function workerGitHubIssueTarget(env: BugsprayBindings, required = true) {
  const settings = await first(
    env.DB,
    "SELECT github_installation_id, github_repository_id, github_repository FROM settings WHERE id = 1"
  );
  const target = githubRepositoryTarget(settings || {});
  const broker = await readIntegrationBrokerConfig(env);
  const config = githubAppConfig(env);
  if ((config || broker) && target) return { broker, config, ...target };
  if (!required) return null;
  throw badRequest("GitHub is not configured. Connect the GitHub App and select a repository in Settings.");
}

function workerGitHubBrokerTarget(target: { installationId: number; repository: GitHubRepositoryRef }) {
  return {
    installationId: target.installationId,
    repositoryId: target.repository.id,
    repository: target.repository.fullName
  };
}

async function syncWorkerGitHubFindingIssue(env: BugsprayBindings, finding: Finding) {
  if (!finding.githubIssueNumber) return;
  const target = await workerGitHubIssueTarget(env, false);
  if (!target) return;
  if (target.broker) {
    await brokerRequest(target.broker, "/internal/github/issues/update", env.BUGSPRAY_TENANT_ID, {
      ...workerGitHubBrokerTarget(target),
      issueNumber: finding.githubIssueNumber,
      severity: finding.severity,
      status: finding.status
    });
    return;
  }
  await updateGitHubIssueFromFinding(target.config!, target.installationId, target.repository, finding);
}

async function reconcileWorkerGitHubFindingIssue(env: BugsprayBindings, findingId: string) {
  await requireStableWorkerLinearIssue(convergeGitHubFindingIssue(
    () => requireWorkerFinding(env, findingId),
    (finding) => syncWorkerGitHubFindingIssue(env, finding)
  ), "Finding kept changing. Retry the GitHub issue update.");
}

async function reconcileWorkerFindingPriority(env: BugsprayBindings, findingId: string) {
  await Promise.all([
    reconcileWorkerLinearIssuePriority(env, findingId),
    reconcileWorkerGitHubFindingIssue(env, findingId)
  ]);
}

async function createGitHubIssue(env: BugsprayBindings, finding: Finding, bugsprayUrl: string): Promise<GitHubIssueLink> {
  const target = (await workerGitHubIssueTarget(env))!;
  if (target.broker) {
    return brokerRequest<GitHubIssueLink>(target.broker, "/internal/github/issues", env.BUGSPRAY_TENANT_ID, {
      ...workerGitHubBrokerTarget(target),
      title: finding.title,
      body: issueDescription(finding, bugsprayUrl)
    }, { preserveSafeClientErrors: true });
  }
  return createGitHubAppIssue(
    target.config!,
    target.installationId,
    { ...target.repository, private: false },
    finding.title,
    issueDescription(finding, bugsprayUrl)
  );
}

async function createAndLinkWorkerLinearIssue(
  env: BugsprayBindings,
  finding: Finding,
  bugsprayUrl: string,
  createdBy?: string
) {
  const issue = await createLinearIssue(env, finding, bugsprayUrl, createdBy);
  await run(
    env.DB,
    `UPDATE findings SET linear_issue_id = ?, linear_issue_identifier = ?, linear_issue_url = ?, updated_at = ? WHERE id = ?`,
    [issue.id, issue.identifier, issue.url, nowIso(), finding.id]
  );
  const linkedFinding = await getWorkerFinding(env, finding.id);
  if (linkedFinding && linkedFinding.assigneeEmail !== finding.assigneeEmail) {
    await reconcileWorkerLinearIssueAssignee(env, finding.id);
  }
  if (linkedFinding?.severity !== finding.severity) {
    await reconcileWorkerLinearIssuePriority(env, finding.id);
  }
  if (linkedFinding) await reconcileWorkerLinearIssueStatus(env, finding.id);
  return issue;
}

async function createAndLinkWorkerGitHubIssue(env: BugsprayBindings, finding: Finding, bugsprayUrl: string) {
  const issue = await createGitHubIssue(env, finding, bugsprayUrl);
  await run(
    env.DB,
    "UPDATE findings SET github_issue_number = ?, github_issue_url = ?, updated_at = ? WHERE id = ?",
    [issue.number, issue.url, nowIso(), finding.id]
  );
  await reconcileWorkerGitHubFindingIssue(env, finding.id);
  return issue;
}

async function tryCreateWorkerAutomaticIssues(env: BugsprayBindings, finding: Finding) {
  const bugsprayUrl = `${env.QA_SUITE_PUBLIC_URL}${findingPath(finding.publicNumber)}`;
  await runAutomaticIssueWorkflow({
    findingId: finding.id,
    loadSettings: () => getWorkerSettings(env),
    createLinearIssue: () => createAndLinkWorkerLinearIssue(env, finding, bugsprayUrl),
    createGitHubIssue: () => createAndLinkWorkerGitHubIssue(env, finding, bugsprayUrl)
  });
}

async function createRunnerJob(
  env: BugsprayBindings,
  input:
    | { kind: "repro"; reproRunId: string }
    | { kind: "validate_auth"; authProfileId: string }
    | { kind: "analyze_routes"; prRunId: string },
  persist = true
) {
  const jobId = makeId("runner");
  const token = makeRunnerToken();
  const tokenHash = await hashToken(token);
  const expiresAt = runnerTokenExpiration(Date.now(), input.kind);
  if (persist) {
    await run(
      env.DB,
      `INSERT INTO runner_jobs
        (id, kind, repro_run_id, auth_profile_id, pr_run_id, status, token_hash, token_expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, 'queued', ?, ?, ?)`,
      [
        jobId,
        input.kind,
        input.kind === "repro" ? input.reproRunId : null,
        input.kind === "validate_auth" ? input.authProfileId : null,
        input.kind === "analyze_routes" ? input.prRunId : null,
        tokenHash,
        expiresAt,
        nowIso()
      ]
    );
  }
  return { jobId, token, tokenHash, expiresAt };
}

/** Prepares a run identity and credentials without writing outside its caller's atomic batch. */
async function prepareQueuedReproJob(env: BugsprayBindings, reproRunId = makeId("repro")) {
  const timestamp = nowIso();
  const job = await createRunnerJob(env, { kind: "repro", reproRunId }, false);
  return { reproRunId, timestamp, job };
}

/** Keep repro job creation in the same atomic batch as its run and script artifact. */
function queuedReproJobStatement(env: BugsprayBindings, input: {
  job: Awaited<ReturnType<typeof createRunnerJob>>;
  reproRunId: string;
  timestamp: string;
}) {
  const { job, reproRunId, timestamp } = input;
  return statement(env.DB, `INSERT INTO runner_jobs
    (id, kind, repro_run_id, auth_profile_id, status, token_hash, token_expires_at, created_at)
    VALUES (?, 'repro', ?, NULL, 'queued', ?, ?, ?)`,
  [job.jobId, reproRunId, job.tokenHash, job.expiresAt, timestamp]);
}

/** Queue a persisted validation, recording queue failures without publishing or replacing its script. */
async function queueStoredValidationJob(env: BugsprayBindings, input: {
  job: Awaited<ReturnType<typeof createRunnerJob>>;
  reproRunId: string;
  findingId: string;
  purpose: "submission" | "replacement";
}): Promise<boolean> {
  const { job, reproRunId, findingId, purpose } = input;
  try {
    await env.REPRO_QUEUE.send(runnerQueueMessage(env, job));
    return true;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    const timestamp = nowIso();
    const updates = [
      statement(env.DB, `UPDATE repro_runs SET runner_status = 'finished', finished_at = ?,
        outcome = 'failed_to_run', summary = ?, error = ? WHERE id = ?`, [
        timestamp, purpose === "submission" ? "The validation job could not be queued." : "The repro script replacement could not be queued.", detail, reproRunId
      ]),
      statement(env.DB, "UPDATE runner_jobs SET status = 'finished', finished_at = ?, error = ? WHERE id = ?", [timestamp, detail, job.jobId])
    ];
    if (purpose === "submission") {
      updates.push(statement(env.DB, "UPDATE findings SET repro_validation_status = 'platform_error', updated_at = ? WHERE id = ?", [timestamp, findingId]));
    }
    await env.DB.batch(updates);
    return false;
  }
}

function runnerQueueMessage(
  env: BugsprayBindings,
  job: Pick<RunnerQueueMessage, "jobId" | "token">
): RunnerQueueMessage {
  return { jobId: job.jobId, tenantId: env.BUGSPRAY_TENANT_ID, token: job.token };
}

type RunnerJobRow = Record<string, unknown> & {
  id: string;
  kind: "repro" | "validate_auth" | "discovery" | "analyze_routes";
  status: "queued" | "starting" | "running" | "finished";
};

function registerInternalRunnerRoutes(
  app: express.Express,
  env: BugsprayBindings,
  upload: multer.Multer,
  getFinding: AppDependencies["getFinding"],
  getAuthProfile: AppDependencies["getAuthProfile"],
  getSettings: AppDependencies["getSettings"]
) {
  const runnerAuth: express.RequestHandler = (req, _res, next) => {
    void verifyRunnerRequest(env, req).then((job) => {
      (req as express.Request & { runnerJob: RunnerJobRow }).runnerJob = job;
      next();
    }, next);
  };

  /**
   * The gate run an analysis job belongs to, together with the way to reach GitHub for it.
   * Both are required: a job whose run or connection has gone is a job with nothing to report
   * to, and continuing would analyse a repository on behalf of a run that no longer exists.
   */
  const analysisJobContext = async (job: RunnerJobRow) => {
    const prRun = await getPrRun(env, String(job.pr_run_id));
    if (!prRun) throw new HttpError(404, "The pull request gate run no longer exists.");
    const connection = await readPrGateConnection(env);
    if (!connection) throw new HttpError(409, "No GitHub repository is connected to bugspray.");
    return { prRun, connection };
  };

  /**
   * Streams the repository tarball to the analysis container.
   *
   * The bytes travel GitHub -> broker -> here -> container, and are never buffered at any hop.
   * The container is given a path to ask for rather than a GitHub credential, so the App's
   * installation token stays on the side of the broker that owns it.
   */
  app.get("/api/internal/repro-runs/:id/tarball", runnerAuth, asyncRoute(async (req, res) => {
    const job = (req as express.Request & { runnerJob: RunnerJobRow }).runnerJob;
    if (job.kind !== "analyze_routes") throw new HttpError(409, "This runner job does not analyse a repository.");
    const { prRun, connection } = await analysisJobContext(job);
    const upstream = await connection.github.fetchTarball(
      { id: prRun.repositoryId, fullName: prRun.repository },
      prRun.headSha
    );
    if (!upstream.body) throw new HttpError(502, "GitHub returned no repository archive.");
    res.status(200);
    res.setHeader("Content-Type", "application/gzip");
    res.setHeader("Cache-Control", "no-store");
    for await (const chunk of upstream.body as unknown as AsyncIterable<Uint8Array>) {
      if (!res.write(chunk)) await new Promise((resolve) => res.once("drain", resolve));
    }
    res.end();
  }));

  /**
   * Receives the container's verdict and takes the run to a conclusion.
   *
   * A failure reported here is a failure of the gate, not of the pull request, so it concludes
   * neutral. Success is never reachable from this endpoint on its own: it hands the analysis to
   * the same conclusion matrix the supplied-impact path uses.
   */
  app.post(
    "/api/internal/repro-runs/:id/analysis",
    runnerAuth,
    // Larger than the repro completion's 64kb: an impact analysis carries a reason chain for
    // every impacted route. Still bounded, because the body arrives over the network.
    express.json({ limit: "8mb" }),
    asyncRoute(async (req, res) => {
    const job = (req as express.Request & { runnerJob: RunnerJobRow }).runnerJob;
    if (job.kind !== "analyze_routes") throw new HttpError(409, "This runner job does not analyse a repository.");
    const { prRun, connection } = await analysisJobContext(job);
    const body = (req.body || {}) as Record<string, unknown>;
    const finishJob = async () => {
      await run(
        env.DB,
        "UPDATE runner_jobs SET status = 'finished', finished_at = ?, error = ? WHERE id = ?",
        [nowIso(), body.ok === true ? null : String(body.error || "The route impact analysis failed."), job.id]
      );
      await wakeWorkerRunners(env);
    };
    if (body.ok !== true) {
      const detail = typeof body.error === "string" && body.error.trim()
        ? body.error.trim().slice(0, 2000)
        : "The route impact analysis failed without reporting a reason.";
      await finishJob();
      await failWorkerPrGateAnalysis(env, connection, prRun, detail);
      return res.status(202).json({ prRunId: prRun.id, accepted: false });
    }
    // Validated with the same parser the external caller's payload goes through. The container is
    // bugspray's own code, but it is still a separate process reporting over the network.
    const impact = parsePrGateImpact(body.impact);
    const { previewUrl, error } = await workerPrGatePreviewUrl(env, prRun);
    await finishJob();
    if (error) {
      await failWorkerPrGateAnalysis(
        env,
        connection,
        prRun,
        `The configured preview URL template could not be used for this pull request. ${error}`
      );
      return res.status(202).json({ prRunId: prRun.id, accepted: false });
    }
    const settled = await advanceWorkerPrGateRun(env, connection, prRun, { previewUrl, impact });
    res.status(202).json({ prRunId: settled.id, accepted: true });
  })
  );

  async function contextLease(job: RunnerJobRow, fence: unknown) {
    if (job.kind !== "discovery") throw badRequest("Only discovery jobs initialize browser contexts.");
    if (typeof fence !== "string" || !fence || fence.length > 255) throw badRequest("Invalid context fence.");
    const lease = await first<DiscoveryContextLease>(env.DB, `SELECT * FROM auth_profile_context_leases
      WHERE auth_profile_id = ? AND discovery_session_id = ? AND fence_token = ?`,
    [String(job.auth_profile_id), job.id, fence]);
    if (!lease) throw new HttpError(409, "Authentication context fence is no longer current.");
    return lease;
  }

  app.post("/api/internal/repro-runs/:id/context-state/acquire", runnerAuth,
    express.json({ limit: "1kb" }), asyncRoute(async (req, res) => {
      const job = (req as express.Request & { runnerJob: RunnerJobRow }).runnerJob;
      if (job.kind !== "discovery") throw badRequest("Only discovery jobs initialize browser contexts.");
      const lease = await acquireDiscoveryContextLease(env.DB, String(job.auth_profile_id), job.id);
      if (!lease) return res.status(409).set("Retry-After", "1").json({ error: "Authentication context initialization is busy." });
      try {
        const session = await getDiscoverySession(env, job.id);
        const profile = await requireWorkerAuthProfileRow(env, String(job.auth_profile_id));
        if (profile.reauth_blocked_until && String(profile.reauth_blocked_until) > nowIso()) {
          throw new HttpError(429, `Automatic reauthentication is blocked until ${String(profile.reauth_blocked_until)}.`);
        }
        const automaticReauth = await readAutomaticReauth(env, profile);
        if (!automaticReauth && !session.auth_state_object_key && await first(env.DB,
          `SELECT 1 FROM discovery_sessions WHERE auth_profile_id = ? AND id != ? AND status IN ('starting', 'running')`,
          [String(job.auth_profile_id), job.id])) {
          throw new HttpError(409, "Independent sign-in is no longer available while another discovery is active.");
        }
        // New credential-backed browsers sign in independently instead of cloning refresh tokens.
        const key = session.auth_state_object_key || (!automaticReauth ? profile.storage_state_object_key : null);
        let storageState: Record<string, unknown> = { cookies: [], origins: [] };
        if (key) {
          const object = await env.ARTIFACTS.get(String(key));
          if (!object) throw new HttpError(409, "Discovery authentication state is missing.");
          storageState = await decryptJson<Record<string, unknown>>(env.BUGSPRAY_DATA_KEY, await object.text());
          validateStorageState(storageState);
        } else if (!automaticReauth) {
          throw new HttpError(409, "Authentication profile is not ready.");
        }
        return res.set("Cache-Control", "no-store").json({ fenceToken: lease.fence_token, storageState, automaticReauth });
      } catch (error) {
        await releaseDiscoveryContextLease(env.DB, lease);
        throw error;
      }
    }));

  app.post("/api/internal/repro-runs/:id/context-state/heartbeat", runnerAuth,
    express.json({ limit: "1kb" }), asyncRoute(async (req, res) => {
      const job = (req as express.Request & { runnerJob: RunnerJobRow }).runnerJob;
      const lease = await contextLease(job, req.body?.fenceToken);
      if (!await renewDiscoveryContextLease(env.DB, lease)) throw new HttpError(409, "Authentication context fence expired.");
      res.set("Cache-Control", "no-store").json({ renewed: true });
    }));

  app.post("/api/internal/repro-runs/:id/context-state/complete", runnerAuth,
    express.json({ limit: STORAGE_STATE_BODY_LIMIT }), asyncRoute(async (req, res) => {
      const job = (req as express.Request & { runnerJob: RunnerJobRow }).runnerJob;
      const lease = await contextLease(job, req.body?.fenceToken);
      validateStorageState(req.body?.storageState);
      try {
        if (!await persistDiscoveryAuthState(env, job.id, lease.session_state_version, req.body.storageState, lease)) {
          throw new HttpError(409, "Discovery authentication state changed or its context fence expired.");
        }
      } finally {
        await releaseDiscoveryContextLease(env.DB, lease);
      }
      res.set("Cache-Control", "no-store").json({ completed: true });
    }));

  app.post("/api/internal/repro-runs/:id/context-state/fail", runnerAuth,
    express.json({ limit: "24kb" }), asyncRoute(async (req, res) => {
      const job = (req as express.Request & { runnerJob: RunnerJobRow }).runnerJob;
      const lease = await contextLease(job, req.body?.fenceToken);
      const error = typeof req.body?.error === "string" ? req.body.error.slice(0, 20_000) : "";
      const failure = error.startsWith(AUTOMATIC_REAUTH_ERROR_PREFIX)
        ? { error, failureLimit: AUTOMATIC_REAUTH_FAILURE_LIMIT, blockMs: AUTOMATIC_REAUTH_BLOCK_MS } : undefined;
      if (!await releaseDiscoveryContextLease(env.DB, lease, failure)) throw new HttpError(409, "Authentication context fence expired.");
      res.set("Cache-Control", "no-store").json({ failed: true });
    }));

  app.get("/api/internal/repro-runs/:id/bundle", runnerAuth, asyncRoute(async (req, res) => {
    const job = (req as express.Request & { runnerJob: RunnerJobRow }).runnerJob;
    if (job.kind === "analyze_routes") {
      await run(env.DB, "UPDATE runner_jobs SET status = 'running' WHERE id = ? AND status != 'finished'", [job.id]);
      const { prRun, connection } = await analysisJobContext(job);
      const changed = await connection.github.listChangedFiles(
        { id: prRun.repositoryId, fullName: prRun.repository },
        prRun.pullRequestNumber
      );
      // A truncated diff would make the gate reason about a subset of the change and report a
      // route set for a pull request it only partly read, so it is refused rather than analysed.
      if (changed.truncated) {
        throw new HttpError(
          409,
          "The pull request changes more files than GitHub will list, so its route impact cannot be established."
        );
      }
      return res.json({
        mode: "analyze_routes",
        prRunId: prRun.id,
        changedFiles: changed.files,
        timeoutSeconds: PR_GATE_ANALYSIS_TIMEOUT_SECONDS
      });
    }
    if (job.kind === "discovery") {
      const profileRow = await requireWorkerAuthProfileRow(env, String(job.auth_profile_id));
      const automaticReauth = await readAutomaticReauth(env, profileRow);
      if (!profileRow.storage_state_object_key && !automaticReauth) {
        throw new HttpError(409, "Authentication profile is not ready.");
      }
      const profileVerifyUrl = String(profileRow.verify_url);
      // The session origin replaces the profile origin rather than extending it, so allowedOrigin
      // stays a single string and the runner keeps enforcing exactly one application origin.
      const applicationOrigin = job.application_origin ? String(job.application_origin) : "";
      const verifyUrl = applicationOrigin && applicationOrigin !== new URL(profileVerifyUrl).origin
        ? previewVerifyUrl(profileVerifyUrl, applicationOrigin) : profileVerifyUrl;
      return res.json({
        mode: "discovery",
        loginUrl: String(profileRow.login_url),
        verifyUrl,
        authStateOrigin: new URL(profileVerifyUrl).origin,
        allowedOrigin: applicationOrigin || new URL(profileVerifyUrl).origin
      });
    }
    await run(env.DB, "UPDATE runner_jobs SET status = 'running' WHERE id = ? AND status != 'finished'", [job.id]);
    if (job.kind === "validate_auth") {
      const profileRow = await first(env.DB, "SELECT * FROM auth_profiles WHERE id = ?", [String(job.auth_profile_id)]);
      if (!profileRow) throw new HttpError(404, "Authentication profile no longer exists.");
      const pendingKey = `auth-pending/${job.id}.json.enc`;
      const pending = await env.ARTIFACTS.get(pendingKey);
      const objectKey = pending ? pendingKey : String(profileRow.storage_state_object_key || "");
      const object = pending || (objectKey ? await env.ARTIFACTS.get(objectKey) : null);
      if (!object) throw new HttpError(404, "Authentication state is missing.");
      const storageState = await decryptJson<Record<string, unknown>>(env.BUGSPRAY_DATA_KEY, await object.text());
      return res.json({
        mode: "validate_auth",
        storageState,
        loginUrl: String(profileRow.login_url),
        verifyUrl: String(profileRow.verify_url),
        timeoutSeconds: 30
      });
    }
    const runRow = await first(env.DB, "SELECT * FROM repro_runs WHERE id = ?", [String(job.repro_run_id)]);
    if (!runRow) throw new HttpError(404, "Repro run no longer exists.");
    const finding = await getFinding(String(runRow.finding_id));
    if (!finding) throw new HttpError(404, "Finding no longer exists.");
    const scriptRow = await first(
      env.DB,
      `SELECT * FROM artifacts
       WHERE kind = 'repro_script' AND id = COALESCE(?, ?)
       LIMIT 1`,
      [
        runRow.repro_script_artifact_id ? String(runRow.repro_script_artifact_id) : null,
        finding.activeReproScriptArtifactId
      ]
    );
    if (!scriptRow?.object_key) throw new HttpError(404, "Repro script is missing.");
    const scriptObject = await env.ARTIFACTS.get(String(scriptRow.object_key));
    if (!scriptObject) throw new HttpError(404, "Repro script object is missing.");
    let storageState: Record<string, unknown> | undefined;
    let loginUrl: string | undefined;
    let verifyUrl: string | undefined;
    let authStateOrigin: string | undefined;
    let automaticReauth: Awaited<ReturnType<typeof readAutomaticReauth>> = undefined;
    if (finding.requiresAuth && finding.authProfileId) {
      const profileRow = await first(env.DB, "SELECT * FROM auth_profiles WHERE id = ?", [finding.authProfileId]);
      if (!profileRow?.storage_state_object_key) throw new HttpError(409, "Authentication profile is not ready.");
      const stateObject = await env.ARTIFACTS.get(String(profileRow.storage_state_object_key));
      if (!stateObject) throw new HttpError(409, "Authentication state object is missing.");
      storageState = await decryptJson(env.BUGSPRAY_DATA_KEY, await stateObject.text());
      loginUrl = String(profileRow.login_url);
      authStateOrigin = new URL(String(profileRow.verify_url)).origin;
      // Rebased onto the run's target build, so the browser proves its session against the host
      // the script is about to run on rather than against the one the profile was captured on.
      verifyUrl = reproVerifyUrl(
        { verifyUrl: String(profileRow.verify_url), previewOriginPatterns: readPreviewOriginPatterns(profileRow) },
        finding.url,
        runRow.verification_target_url ? String(runRow.verification_target_url) : null
      );
      // A replay running beside others on this profile gets the stored session and nothing that
      // could replace it: a login here would sign the other browsers out mid-run.
      automaticReauth = await runnerJobSharesProfile(env.DB, String(job.id))
        ? undefined
        : await readAutomaticReauth(env, profileRow);
    }
    const settings = await getSettings();
    await run(
      env.DB,
      "UPDATE repro_runs SET runner_status = 'running', runner_started_at = ? WHERE id = ? AND runner_status IN ('queued', 'starting')",
      [new Date().toISOString(), String(job.repro_run_id)]
    );
    const scriptContent = Buffer.from(await scriptObject.arrayBuffer());
    const reproStepCount = reproStepNumbers(scriptContent.toString("utf8")).length
      ? finding.reproSteps.length
      : 0;
    res.json({
      mode: "repro",
      findingId: finding.id,
      script: {
        filename: String(scriptRow.filename),
        contentBase64: scriptContent.toString("base64")
      },
      reproStepCount,
      storageState,
      loginUrl,
      verifyUrl,
      authStateOrigin,
      automaticReauth,
      appBaseUrl: runRow.verification_target_url
        ? String(runRow.verification_target_url)
        : finding.appBaseUrl || settings.appBaseUrl || originFromUrl(finding.url) || "",
      timeoutSeconds: Math.min(settings.reproTimeoutSeconds, MAX_REPRO_TIMEOUT_SECONDS)
    });
  }));

  app.put(
    "/api/internal/repro-runs/:id/auth-state",
    runnerAuth,
    express.json({ limit: STORAGE_STATE_BODY_LIMIT }),
    asyncRoute(async (req, res) => {
      const job = (req as express.Request & { runnerJob: RunnerJobRow }).runnerJob;
      if (job.kind !== "repro") throw badRequest("Only repro jobs can refresh authentication state.");
      const runRow = await first(
        env.DB,
        "SELECT finding_id, verification_target_url FROM repro_runs WHERE id = ?",
        [String(job.repro_run_id)]
      );
      if (!runRow) throw new HttpError(404, "Repro run no longer exists.");
      const finding = await getFinding(String(runRow.finding_id));
      if (!finding?.requiresAuth || !finding.authProfileId) {
        throw badRequest("The repro run does not use an authentication profile.");
      }
      const profile = await getWorkerAuthProfile(env, finding.authProfileId);
      if (!profile) throw new HttpError(404, "Authentication profile no longer exists.");
      // A run rebased onto a preview receives a copy of the canonical session, so what comes back
      // also holds that preview's cookies. The shared profile is the durable session every other
      // finding replays with, and it keeps only the state belonging to its own origin.
      const previewOrigin = reproPreviewOrigin(profile, runRow.verification_target_url
        ? String(runRow.verification_target_url)
        : null);
      await persistWorkerAuthState(
        env,
        finding.authProfileId,
        previewOrigin
          ? withoutPreviewState(req.body, new URL(profile.verifyUrl).origin, previewOrigin)
          : req.body
      );
      res.json({ updated: true });
    })
  );

  app.post(
    "/api/internal/repro-runs/:id/artifacts",
    runnerAuth,
    upload.single("file"),
    asyncRoute(async (req, res) => {
      const job = (req as express.Request & { runnerJob: RunnerJobRow }).runnerJob;
      if (job.kind !== "repro") throw badRequest("Only repro jobs can upload runner artifacts.");
      if (!req.file) throw badRequest("file is required.");
      const kind = String(req.body.kind || "") as ArtifactKind;
      if (!["video", "trace", "screenshot", "stdout", "stderr", "repro_step_timing", "other"].includes(kind)) {
        throw badRequest("Unsupported runner artifact kind.");
      }
      const totals = await first<{ size: number }>(
        env.DB,
        "SELECT COALESCE(SUM(size_bytes), 0) AS size FROM artifacts WHERE repro_run_id = ?",
        [String(job.repro_run_id)]
      );
      if (Number(totals?.size || 0) + req.file.size > 500 * 1024 * 1024) {
        throw new HttpError(413, "Runner artifacts exceed the 500 MB total limit.");
      }
      const artifactId = makeId("artifact");
      const filename = sanitizeFilename(req.file.originalname);
      const mimeType = req.file.mimetype && req.file.mimetype !== "application/octet-stream"
        ? req.file.mimetype
        : inferredMimeType(kind, filename);
      const objectKey = `runs/${job.repro_run_id}/${artifactId}/${filename}`;
      await env.ARTIFACTS.put(objectKey, req.file.buffer, {
        httpMetadata: { contentType: mimeType || "application/octet-stream" }
      });
      try {
        await run(
          env.DB,
          `INSERT INTO artifacts
            (id, finding_id, repro_run_id, kind, filename, mime_type, size_bytes, object_key, created_at)
           VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?)`,
          [artifactId, String(job.repro_run_id), kind, filename, mimeType, req.file.size, objectKey, nowIso()]
        );
      } catch (error) {
        await env.ARTIFACTS.delete(objectKey);
        throw error;
      }
      res.status(201).json({ artifactId });
    })
  );

  app.post(
    "/api/internal/repro-runs/:id/complete",
    runnerAuth,
    express.json({ limit: "64kb" }),
    asyncRoute(async (req, res) => {
      const job = (req as express.Request & { runnerJob: RunnerJobRow }).runnerJob;
      if (job.status === "finished") return res.json({ completed: true });
      if (job.kind === "discovery") throw badRequest("Discovery sessions do not use the runner completion callback.");
      const outcome = String(req.body.outcome || "") as ReproOutcome;
      if (!outcomes.has(outcome)) throw badRequest("Unsupported repro outcome.");
      const summary = typeof req.body.summary === "string" && req.body.summary.trim()
        ? req.body.summary.trim().slice(0, 4_000)
        : "Runner finished.";
      const error = typeof req.body.error === "string" && req.body.error ? req.body.error.slice(0, 20_000) : null;
      if (job.kind === "validate_auth") {
        await completeAuthValidation(env, job, outcome, error);
        await wakeWorkerRunners(env);
        return res.json({ completed: true });
      }
      if (outcome === "failed_to_run" && error && SHARED_SESSION_REJECTED.test(error) &&
        await runnerJobSharesProfile(env.DB, String(job.id))) {
        await retryWorkerReplayWithProfile(env, job, error);
        return res.json({ completed: true, retried: true });
      }
      const runRow = await first(env.DB, "SELECT * FROM repro_runs WHERE id = ?", [String(job.repro_run_id)]);
      if (!runRow) throw new HttpError(404, "Repro run no longer exists.");
      let completedOutcome = outcome;
      let completedSummary = summary;
      let completedError = error;
      if ((runRow.verification_pull_request_url || runRow.validation_purpose === "replacement") &&
        (outcome === "reproduced" || outcome === "not_reproduced")) {
        const video = await first(env.DB, `SELECT id FROM artifacts
          WHERE repro_run_id = ? AND kind = 'video' AND size_bytes > 0 LIMIT 1`, [String(job.repro_run_id)]);
        if (!video) {
          completedOutcome = "inconclusive";
          completedSummary = runRow.validation_purpose === "replacement"
            ? "Updated repro script validation did not produce a video."
            : "Fix verification did not produce a video.";
          completedError = runRow.validation_purpose === "replacement"
            ? "A conclusive updated-script validation must include a non-empty runner video."
            : "A conclusive fix verification must include a non-empty runner video.";
        }
      }
      const previousVideoRunRow = await first(env.DB, `SELECT previous.* FROM repro_runs previous
        WHERE previous.finding_id = ? AND previous.id != ? AND previous.finished_at IS NOT NULL
          AND EXISTS (SELECT 1 FROM artifacts
            WHERE repro_run_id = previous.id AND kind = 'video' AND size_bytes > 0)
        ORDER BY previous.finished_at DESC, previous.started_at DESC
        LIMIT 1`, [String(runRow.finding_id), String(job.repro_run_id)]);
      const validationVideoProduced = runRow.validation_purpose
        ? Boolean(await first(env.DB, `SELECT id FROM artifacts
            WHERE repro_run_id = ? AND kind = 'video' AND size_bytes > 0 LIMIT 1`, [String(job.repro_run_id)]))
        : undefined;
      if (!shouldRetainReproVideo(
        { ...asReproRun(runRow), outcome: completedOutcome, summary: completedSummary, error: completedError },
        previousVideoRunRow ? asReproRun(previousVideoRunRow) : null
      )) {
        const media = await all(env.DB,
          "SELECT object_key FROM artifacts WHERE repro_run_id = ? AND kind IN ('video', 'screenshot')",
          [String(job.repro_run_id)]
        );
        try {
          await run(env.DB, "DELETE FROM artifacts WHERE repro_run_id = ? AND kind IN ('video', 'screenshot')", [String(job.repro_run_id)]);
          const objectKeys = media.map((artifact) => artifact.object_key ? String(artifact.object_key) : "").filter(Boolean);
          if (objectKeys.length) await env.ARTIFACTS.delete(objectKeys);
        } catch (error) {
          console.warn("Could not remove redundant repro media.", error);
        }
      }
      const artifactRows = await all(env.DB, "SELECT id FROM artifacts WHERE repro_run_id = ? ORDER BY created_at", [
        String(job.repro_run_id)
      ]);
      const updates = [
        statement(
          env.DB,
          `UPDATE repro_runs
           SET finished_at = ?, outcome = ?, summary = ?, exit_code = ?, error = ?, created_artifacts = ?, runner_status = 'finished'
           WHERE id = ? AND finished_at IS NULL`,
          [
            nowIso(),
            completedOutcome,
            completedSummary,
            Number.isInteger(req.body.exitCode) ? Number(req.body.exitCode) : null,
            completedError,
            JSON.stringify(artifactRows.map((row) => String(row.id))),
            String(job.repro_run_id)
          ]
        )
      ];
      if (completedOutcome === "failed_to_run" && completedError?.includes(AUTOMATIC_REAUTH_ERROR_PREFIX)) {
        const finding = await getFinding(String(runRow.finding_id));
        if (finding?.authProfileId) {
          updates.push(statement(
            env.DB,
            `UPDATE auth_profiles
             SET status = 'expired', error = ?,
                 reauth_failure_count = COALESCE(reauth_failure_count, 0) + 1,
                 reauth_blocked_until = CASE
                   WHEN COALESCE(reauth_failure_count, 0) + 1 >= ? THEN ? ELSE NULL END,
                 updated_at = ?
             WHERE id = ?
               AND EXISTS (SELECT 1 FROM runner_jobs WHERE id = ? AND status != 'finished')`,
            [
              completedError.slice(0, 2_000),
              AUTOMATIC_REAUTH_FAILURE_LIMIT,
              new Date(Date.now() + AUTOMATIC_REAUTH_BLOCK_MS).toISOString(),
              nowIso(),
              finding.authProfileId,
              job.id
            ]
          ));
        }
      }
      let regressionStatusUpdateIndex: number | null = null;
      let canonicalStatusUpdateIndex: number | null = null;
      const canonicalOutcome = completedOutcome === "reproduced" || completedOutcome === "not_reproduced"
        ? completedOutcome
        : null;
      let canonicalStatusFindingId: string | null = null;
      let canonicalStatusFinding: Finding | null = null;
      if (!runRow.validation_purpose && canonicalOutcome) {
        // A pull request gate replay is excluded twice over: it never became the finding's
        // last_repro_run_id, and it is named here explicitly. It asks what a candidate diff
        // would do, and answering that must not rewrite what is true of the product.
        const lifecycle = await first<{
          status: FindingStatus;
          verified_remediation_pull_request_url: string | null;
        }>(env.DB, `
          SELECT findings.status,
            (
              SELECT verification.verification_pull_request_url
              FROM finding_activity status_activity
              JOIN repro_runs verification
                ON status_activity.dedupe_key = 'repro-status:' || verification.id || ':fixed'
              WHERE status_activity.id = (
                SELECT latest.id FROM finding_activity latest
                WHERE latest.finding_id = findings.id AND latest.kind = 'status_changed'
                ORDER BY latest.created_at DESC, latest.rowid DESC LIMIT 1
              )
                AND verification.verification_pull_request_url IS NOT NULL
                AND verification.outcome = 'not_reproduced'
              LIMIT 1
            ) AS verified_remediation_pull_request_url
          FROM findings
          WHERE findings.id = ? AND findings.last_repro_run_id = ?
            AND NOT EXISTS (SELECT 1 FROM pr_run_replays WHERE repro_run_id = ?)`,
        [String(runRow.finding_id), String(job.repro_run_id), String(job.repro_run_id)]);
        if (lifecycle) {
          canonicalStatusFindingId = String(runRow.finding_id);
          const remediationPullRequestUrl = String(lifecycle.verified_remediation_pull_request_url || "");
          const remediationMergeState = !remediationPullRequestUrl
            ? "none"
            : lifecycle.status === "fixed" && canonicalOutcome === "reproduced" &&
                await workerGitHubPullRequestStatus(env, remediationPullRequestUrl) === "merged"
              ? "merged"
              : "unconfirmed";
          const nextStatus = findingStatusAfterCanonicalRepro(
            lifecycle.status,
            canonicalOutcome,
            remediationMergeState
          );
          const finding = await getWorkerFinding(env, canonicalStatusFindingId);
          if (finding) canonicalStatusFinding = { ...finding, status: nextStatus };
          const statusTimestamp = nowIso();
          if (nextStatus !== lifecycle.status) {
            const statusUpdateGuards = [
              String(runRow.finding_id),
              String(job.repro_run_id),
              lifecycle.status,
              job.id,
              String(job.repro_run_id)
            ];
            updates.push(statement(
              env.DB,
              `INSERT INTO finding_activity
                (id, finding_id, kind, actor_type, actor_id, actor_name, from_value, to_value, dedupe_key, created_at)
               SELECT ?, findings.id, 'status_changed', ?, ?, ?, findings.status, ?, ?, ?
               FROM findings
               WHERE findings.id = ? AND findings.last_repro_run_id = ?
                 AND findings.status = ?
                 AND EXISTS (SELECT 1 FROM runner_jobs WHERE id = ? AND status != 'finished')
                 AND NOT EXISTS (SELECT 1 FROM pr_run_replays WHERE repro_run_id = ?)
               ON CONFLICT(dedupe_key) DO NOTHING`,
              [
                makeId("activity"),
                reproActivityActor.type,
                reproActivityActor.id,
                reproActivityActor.name,
                nextStatus,
                `repro-status:${String(job.repro_run_id)}:${nextStatus}`,
                statusTimestamp,
                ...statusUpdateGuards
              ]
            ));
            if (lifecycle.status === "fixed" && canonicalOutcome === "reproduced") {
              regressionStatusUpdateIndex = updates.length;
            }
            canonicalStatusUpdateIndex = updates.length;
            updates.push(statement(
              env.DB,
              `UPDATE findings SET status = ?, updated_at = ?
               WHERE id = ? AND last_repro_run_id = ? AND status = ?
                 AND EXISTS (SELECT 1 FROM runner_jobs WHERE id = ? AND status != 'finished')
                 AND NOT EXISTS (SELECT 1 FROM pr_run_replays WHERE repro_run_id = ?)`,
              [
                nextStatus,
                statusTimestamp,
                ...statusUpdateGuards
              ]
            ));
          }
        }
      }
      const runnerJobUpdateIndex = updates.length;
      updates.push(statement(
        env.DB,
        `UPDATE runner_jobs SET status = 'finished', finished_at = ?, error = ?
         WHERE id = ? AND status = ? AND COALESCE(error, '') = ?`,
        [nowIso(), completedError, job.id, job.status, String(job.error || "")]
      ));
      let statusCompensation: LinearIssueStatusCompensation | undefined;
      let results;
      try {
        if (canonicalStatusFinding) {
          statusCompensation = await syncWorkerLinearIssueStatus(env, canonicalStatusFinding);
          await syncWorkerGitHubFindingIssue(env, canonicalStatusFinding);
        }
        results = await env.DB.batch(updates);
      } catch (error) {
        if (canonicalStatusFindingId) {
          await recoverWorkerFindingIssueStatus(env, canonicalStatusFindingId, statusCompensation);
        }
        throw error;
      }
      const [completed] = results;
      if (canonicalStatusFindingId && canonicalStatusUpdateIndex !== null &&
        !Number(results[canonicalStatusUpdateIndex]?.meta.changes || 0)) {
        await recoverWorkerFindingIssueStatus(env, canonicalStatusFindingId, statusCompensation);
      }
      const claimedValidationRetry = Boolean(runRow.validation_purpose) &&
        String(job.error || "") === VALIDATION_DELIVERY_RETRY_ERROR &&
        Number(results[runnerJobUpdateIndex]?.meta.changes || 0);
      if (!Number(completed.meta.changes || 0) && !claimedValidationRetry) {
        return res.json({ completed: true });
      }
      if (regressionStatusUpdateIndex !== null &&
        Number(results[regressionStatusUpdateIndex]?.meta.changes || 0)) {
        const finding = await getWorkerFinding(env, String(runRow.finding_id));
        if (finding) await tryNotifyWorkerSlackFinding(env, finding.id, finding, "regression");
      }
      if (runRow.validation_purpose) {
        try {
          await completeWorkerReproValidation(env, runRow, completedOutcome, completedError, validationVideoProduced);
        } catch (error) {
          await run(env.DB, `UPDATE runner_jobs
            SET status = 'running', finished_at = NULL, error = ?
            WHERE id = ? AND status = 'finished'`, [VALIDATION_DELIVERY_RETRY_ERROR, job.id]);
          throw error;
        }
      } else if (Number(runRow.platform_retry || 0) === 0 &&
        ((completedOutcome === "failed_to_run" && completedError?.startsWith(APPLICATION_UNAVAILABLE_ERROR_PREFIX)) ||
          (completedOutcome === "inconclusive" && isPlaywrightReadinessTimeout(completedError))) &&
        // Generic validation retries update the canonical finding. A PR replay is hypothetical:
        // preserve its failure and require a fresh gate run rather than mutating that finding.
        !await first(env.DB, "SELECT 1 AS found FROM pr_run_replays WHERE repro_run_id = ?", [String(runRow.id)])) {
        await queueWorkerValidationRun(env, runRow, {
          delaySeconds: platformRetryDelay(completedError),
          platformRetry: true
        });
      }
      await settleWorkerPrGateRun(env, String(job.repro_run_id));
      await wakeWorkerRunners(env);
      // The repro result is committed. Cron recovers a failed enqueue; queue/cron errors remain logged for operators.
      try { await workerSlackRetests(env).wake(String(job.repro_run_id)); }
      catch (error) { console.error("Slack retest completion enqueue failed", error); }
      res.json({ completed: true });
    })
  );
}

/** How the runner reports a stored session the application sent back to its login page. */
const SHARED_SESSION_REJECTED = /redirected to the login page/;

/**
 * Runs a shared replay again on its own, now allowed to log in, after the stored session it was
 * given was rejected. The replay never ran (the session is checked before the script), so this is
 * the same repro run with a new runner job rather than a new result. Only the first attempt shares
 * (`sharesProfile`), so this happens at most once per replay.
 */
async function retryWorkerReplayWithProfile(env: BugsprayBindings, job: RunnerJobRow, error: string) {
  const finished = await run(
    env.DB,
    "UPDATE runner_jobs SET status = 'finished', finished_at = ?, error = ? WHERE id = ? AND status != 'finished'",
    [nowIso(), error, job.id]
  );
  if (!Number(finished.meta.changes || 0)) return;
  await run(
    env.DB,
    "UPDATE repro_runs SET runner_status = 'queued', runner_started_at = NULL WHERE id = ? AND finished_at IS NULL",
    [String(job.repro_run_id)]
  );
  const retry = await createRunnerJob(env, { kind: "repro", reproRunId: String(job.repro_run_id) });
  await env.REPRO_QUEUE.send(runnerQueueMessage(env, retry));
  await wakeWorkerRunners(env);
}

/**
 * Gives the slot and auth profile a finished job released to the next waiting job now. Best
 * effort: a job that is not woken still has its own capacity retry on the queue.
 */
async function wakeWorkerRunners(env: BugsprayBindings) {
  try {
    await wakeQueuedRunnerJobs(env);
  } catch (error) {
    console.error("Could not wake queued runner jobs:", error);
  }
}

export async function completeWorkerReproValidation(
  env: BugsprayBindings,
  runRow: Record<string, unknown>,
  outcome: ReproOutcome,
  error: string | null = null,
  videoProduced?: boolean
) {
  const findingId = String(runRow.finding_id);
  if (runRow.validation_purpose === "replacement") {
    if ((outcome === "failed_to_run" || (outcome === "inconclusive" && isPlaywrightReadinessTimeout(error))) &&
      Number(runRow.platform_retry || 0) === 0 &&
      !error?.includes(AUTOMATIC_REAUTH_ERROR_PREFIX)) {
      await queueWorkerValidationRun(env, runRow, {
        delaySeconds: platformRetryDelay(error),
        platformRetry: true
      });
      return;
    }
    if (outcome !== "reproduced" && outcome !== "not_reproduced") return;
    const video = videoProduced ?? Boolean(await first(env.DB, `SELECT id FROM artifacts
      WHERE repro_run_id = ? AND kind = 'video' AND size_bytes > 0 LIMIT 1`, [String(runRow.id)]));
    if (!video) {
      await run(env.DB, `UPDATE repro_runs SET outcome = 'inconclusive', summary = ?, error = ? WHERE id = ?`, [
        "Updated repro script validation did not produce a video.",
        "A conclusive updated-script validation must include a non-empty runner video.",
        String(runRow.id)
      ]);
      return;
    }
    if (!(await confirmWorkerReproValidation(env, runRow, outcome))) return;
    await run(
      env.DB,
      `UPDATE findings SET active_repro_script_artifact_id = ?, last_repro_run_id = ?, updated_at = ?
       WHERE id = ? AND archived_at IS NULL AND repro_validation_status IN ('not_required', 'passed')
         AND status NOT IN ('dismissed', 'duplicate')
         AND EXISTS (SELECT 1 FROM artifacts
           WHERE id = ? AND finding_id = ? AND kind = 'repro_script')`,
      [
        String(runRow.repro_script_artifact_id),
        String(runRow.id),
        nowIso(),
        findingId,
        String(runRow.repro_script_artifact_id),
        findingId
      ]
    );
    return;
  }
  if (outcome === runRow.validation_expected_outcome) {
    const video = videoProduced ?? Boolean(await first(env.DB, `SELECT id FROM artifacts
      WHERE repro_run_id = ? AND kind = 'video' AND size_bytes > 0 LIMIT 1`, [String(runRow.id)]));
    if (!video) {
      await env.DB.batch([
        statement(env.DB, `UPDATE repro_runs SET outcome = 'inconclusive', summary = ?, error = ? WHERE id = ?`, [
          "Validation did not produce a video.",
          "A reproduced validation must include a non-empty video artifact.",
          String(runRow.id)
        ]),
        statement(env.DB, `UPDATE findings SET repro_validation_status = 'action_required', updated_at = ?
          WHERE id = ? AND repro_validation_status = 'pending'`, [nowIso(), findingId])
      ]);
      return;
    }
    if (!(await confirmWorkerReproValidation(env, runRow, outcome))) return;
    const publishedAt = nowIso();
    const publicationActivityId = makeId("activity");
    const publicationStatements = [statement(
      env.DB,
      `INSERT INTO finding_activity
        (id, finding_id, kind, actor_type, actor_id, actor_name, from_value, to_value, dedupe_key, created_at)
       SELECT ?, findings.id, 'status_changed', ?, ?, ?, findings.status, 'open', ?, ?
       FROM findings
       WHERE findings.id = ? AND findings.repro_validation_status = 'pending' AND findings.status IS NOT 'open'
       ON CONFLICT(dedupe_key) DO NOTHING`,
      [
        publicationActivityId,
        reproActivityActor.type,
        reproActivityActor.id,
        reproActivityActor.name,
        `repro-status:${String(runRow.id)}:open`,
        publishedAt,
        findingId
      ]
    ), statement(
      env.DB,
      `UPDATE findings SET repro_validation_status = 'passed', status = 'open',
       active_repro_script_artifact_id = ?, updated_at = ?
       WHERE id = ? AND repro_validation_status = 'pending'`,
      [String(runRow.repro_script_artifact_id), publishedAt, findingId]
    )];
    const [, published] = await env.DB.batch(publicationStatements);
    if (Number(published.meta.changes || 0)) {
      const finding = await getWorkerFinding(env, findingId);
      if (finding) {
        await tryCreateWorkerAutomaticIssues(env, finding);
        await tryNotifyWorkerSlackFinding(env, findingId, finding);
      }
    }
    await Promise.all([
      reconcileWorkerLinearIssueStatus(env, findingId),
      reconcileWorkerGitHubFindingIssue(env, findingId)
    ]);
    return;
  }
  if ((outcome === "failed_to_run" || (outcome === "inconclusive" && isPlaywrightReadinessTimeout(error))) &&
    Number(runRow.platform_retry || 0) === 0 &&
    !error?.includes(AUTOMATIC_REAUTH_ERROR_PREFIX)) {
    await queueWorkerValidationRun(env, runRow, {
      delaySeconds: platformRetryDelay(error),
      platformRetry: true
    });
    return;
  }
  await run(
    env.DB,
    "UPDATE findings SET repro_validation_status = ?, updated_at = ? WHERE id = ? AND repro_validation_status = 'pending'",
    [outcome === "failed_to_run" ? "platform_error" : "action_required", nowIso(), findingId]
  );
}

function platformRetryDelay(error: string | null | undefined) {
  return error?.startsWith(APPLICATION_UNAVAILABLE_ERROR_PREFIX) || isPlaywrightReadinessTimeout(error)
    ? TRANSIENT_REPRO_RETRY_DELAY_SECONDS
    : 0;
}

async function confirmWorkerReproValidation(
  env: BugsprayBindings,
  runRow: Record<string, unknown>,
  outcome: ReproOutcome
) {
  const prior = await first(env.DB, `SELECT outcome FROM repro_runs
    WHERE id != ?
      AND finding_id = ?
      AND repro_script_artifact_id = ?
      AND validation_attempt = ?
      AND validation_purpose = ?
      AND validation_expected_outcome = ?
      AND outcome IN ('reproduced', 'not_reproduced')
      AND EXISTS (SELECT 1 FROM artifacts
        WHERE repro_run_id = repro_runs.id AND kind = 'video' AND size_bytes > 0)
    LIMIT 1`, [
    String(runRow.id),
    String(runRow.finding_id),
    String(runRow.repro_script_artifact_id),
    Number(runRow.validation_attempt),
    String(runRow.validation_purpose),
    String(runRow.validation_expected_outcome)
  ]);
  if (prior) return prior.outcome === outcome;
  await queueWorkerValidationRun(env, runRow);
  return false;
}

async function queueWorkerValidationRun(
  env: BugsprayBindings,
  previousRun: Record<string, unknown>,
  options: { delaySeconds?: number; platformRetry?: boolean } = {}
) {
  const { reproRunId, timestamp, job } = await prepareQueuedReproJob(env);
  const retryAt = options.delaySeconds
    ? new Date(Date.parse(timestamp) + options.delaySeconds * 1_000).toISOString()
    : null;
  await env.DB.batch([
    statement(env.DB, `INSERT INTO repro_runs
      (id, finding_id, started_at, created_artifacts, runner_status, repro_script_artifact_id,
       validation_attempt, platform_retry, validation_purpose, validation_expected_outcome,
       verification_pull_request_url, verification_commit_sha, verification_target_url, retry_at)
      VALUES (?, ?, ?, '[]', 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [
      reproRunId,
      String(previousRun.finding_id),
      timestamp,
      String(previousRun.repro_script_artifact_id),
      previousRun.validation_attempt === null || previousRun.validation_attempt === undefined
        ? null
        : Number(previousRun.validation_attempt),
      options.platformRetry ? 1 : 0,
      previousRun.validation_purpose ? String(previousRun.validation_purpose) : null,
      previousRun.validation_expected_outcome ? String(previousRun.validation_expected_outcome) : null,
      previousRun.verification_pull_request_url ? String(previousRun.verification_pull_request_url) : null,
      previousRun.verification_commit_sha ? String(previousRun.verification_commit_sha) : null,
      previousRun.verification_target_url ? String(previousRun.verification_target_url) : null,
      retryAt
    ]),
    statement(env.DB, `INSERT INTO runner_jobs
      (id, kind, repro_run_id, auth_profile_id, status, token_hash, token_expires_at, created_at)
      VALUES (?, 'repro', ?, NULL, 'queued', ?, ?, ?)`, [job.jobId, reproRunId, job.tokenHash, job.expiresAt, timestamp]),
    statement(env.DB, `UPDATE slack_retest_requests SET repro_run_id=?, state='waiting', claim_id=NULL,
      claimed_at=0, notification_ts=NULL WHERE repro_run_id=? AND state IN ('queued','waiting','sending','done','unknown')`,
    [reproRunId, String(previousRun.id)]),
    previousRun.validation_purpose === "replacement"
      ? statement(env.DB, "UPDATE findings SET updated_at = ? WHERE id = ?", [
          timestamp, String(previousRun.finding_id)
        ])
      : statement(env.DB, "UPDATE findings SET last_repro_run_id = ?, updated_at = ? WHERE id = ?", [
          reproRunId, timestamp, String(previousRun.finding_id)
        ])
  ]);
  try {
    await env.REPRO_QUEUE.send(
      runnerQueueMessage(env, job),
      options.delaySeconds ? { delaySeconds: options.delaySeconds } : undefined
    );
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    const summary = options.platformRetry
      ? "The automatic validation retry could not be queued."
      : "The validation confirmation could not be queued.";
    await env.DB.batch([
      ...(previousRun.validation_purpose === "submission" ? [statement(
        env.DB,
        "UPDATE findings SET repro_validation_status = 'platform_error', updated_at = ? WHERE id = ?",
        [nowIso(), String(previousRun.finding_id)]
      )] : []),
      statement(env.DB, `UPDATE repro_runs SET runner_status = 'finished', finished_at = ?, outcome = 'failed_to_run',
        summary = ?, error = ? WHERE id = ?`, [nowIso(), summary, detail, reproRunId]),
      statement(env.DB, "UPDATE runner_jobs SET status = 'finished', finished_at = ?, error = ? WHERE id = ?", [
        nowIso(), detail, job.jobId
      ])
    ]);
  }
  return reproRunId;
}

async function verifyRunnerRequest(env: BugsprayBindings, req: express.Request) {
  if (!requestHasTenantHeader(
    new Headers(req.headers as Record<string, string>),
    env.BUGSPRAY_TENANT_ID,
    env.BUGSPRAY_ACCEPT_LEGACY_RUNNER_CALLBACKS?.trim() === "1"
  )) {
    throw new HttpError(401, "The runner tenant does not match this bugspray deployment.");
  }
  const id = routeParam(req.params.id);
  let job = await first(env.DB, "SELECT * FROM runner_jobs WHERE id = ?", [id]) as RunnerJobRow | null;
  if (!job) {
    const discovery = await first(env.DB, "SELECT * FROM discovery_sessions WHERE id = ?", [id]);
    if (discovery) job = { ...discovery, kind: "discovery" } as RunnerJobRow;
  }
  if (!job) throw new HttpError(404, "Runner job not found.");
  const authorization = req.header("authorization") || "";
  const token = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  if (!token || await hashToken(token) !== String(job.token_hash)) throw new HttpError(401, "Invalid runner token.");
  if (String(job.token_expires_at) <= nowIso()) throw new HttpError(401, "Runner token has expired.");
  // Interactive browsers can be quiet between recording/context reopens. Their callback credential
  // lasts for the owner's fixed hard lifetime; context leases still enforce idle and terminal state.
  await run(
    env.DB,
    job.kind === "discovery"
      ? "UPDATE discovery_sessions SET token_expires_at = hard_expires_at WHERE id = ? AND status != 'finished'"
      : "UPDATE runner_jobs SET token_expires_at = ? WHERE id = ? AND status != 'finished'",
    job.kind === "discovery" ? [id] : [runnerTokenExpiration(Date.now(), job.kind), id]
  );
  return job;
}

async function completeAuthValidation(
  env: BugsprayBindings,
  job: RunnerJobRow,
  outcome: ReproOutcome,
  error: string | null
) {
  const profileRow = await requireWorkerAuthProfileRow(env, String(job.auth_profile_id));
  const pendingKey = `auth-pending/${job.id}.json.enc`;
  const pending = await env.ARTIFACTS.head(pendingKey);
  const valid = outcome === "reproduced";
  const timestamp = nowIso();
  if (valid) {
    const nextKey = pending ? pendingKey : String(profileRow.storage_state_object_key || "");
    if (!nextKey) throw new HttpError(409, "Validated authentication state is missing.");
    await env.DB.batch([
      statement(
        env.DB,
        `UPDATE auth_profiles
         SET status = 'ready', error = NULL, storage_state_object_key = ?, last_validated_at = ?,
             reauth_failure_count = 0, reauth_blocked_until = NULL, updated_at = ?
         WHERE id = ?`,
        [nextKey, timestamp, timestamp, String(job.auth_profile_id)]
      ),
      statement(env.DB, "UPDATE runner_jobs SET status = 'finished', finished_at = ?, error = NULL WHERE id = ?", [
        timestamp,
        job.id
      ])
    ]);
    const previousKey = profileRow.storage_state_object_key ? String(profileRow.storage_state_object_key) : null;
    if (pending && previousKey && previousKey !== nextKey) await env.ARTIFACTS.delete(previousKey);
    return;
  }
  if (pending) await env.ARTIFACTS.delete(pendingKey);
  const previousKey = profileRow.storage_state_object_key ? String(profileRow.storage_state_object_key) : null;
  await env.DB.batch([
    statement(
      env.DB,
      "UPDATE auth_profiles SET status = ?, error = ?, updated_at = ? WHERE id = ?",
      [
        pending ? (previousKey ? "ready" : "invalid") : "expired",
        error || "The uploaded session could not be validated.",
        timestamp,
        String(job.auth_profile_id)
      ]
    ),
    statement(env.DB, "UPDATE runner_jobs SET status = 'finished', finished_at = ?, error = ? WHERE id = ?", [
      timestamp,
      error,
      job.id
    ])
  ]);
}

function originFromUrl(value: string | null) {
  if (!value) return null;
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

/** Shares authoritative finding updates with Slack actions. */
async function updateWorkerFinding(env: BugsprayBindings, findingId: string, body: Record<string, unknown>, actor: FindingActivityActor,
  expectedStatus?: FindingStatus): Promise<Finding> {
  const getFinding = (id: string) => getWorkerFinding(env, id);
  const validateAuthSelection = (required: boolean, profileId: string | null) => validateWorkerAuthSelection(env, required, profileId);
  const finding = await getFinding(findingId);
  if (!finding) throw new HttpError(404, "Finding not found.");
  if (expectedStatus !== undefined && finding.status !== expectedStatus) throw new HttpError(409, "Finding status changed. Refresh before retrying.");
  const timestamp = nowIso();
  const parsedUpdate = parseFindingFieldUpdates(body, finding, timestamp);
  const { updates, assignmentRequested, requestedStatus, priorityRequested, githubUpdateRequested } = parsedUpdate;
  const values: SqlValue[] = [...parsedUpdate.values];
  const activityStatements: ReturnType<typeof statement>[] = [];
  if (parsedUpdate.authUpdate) {
    await validateAuthSelection(parsedUpdate.authUpdate.requiresAuth, parsedUpdate.authUpdate.authProfileId);
  }
  const assigneeEmail = !assignmentRequested
    ? undefined
    : await workerAssigneeEmail(env, body.assigneeEmail);
  const assignmentChanged = assigneeEmail !== undefined && assigneeEmail !== finding.assigneeEmail;
  let statusCompensation: LinearIssueStatusCompensation | undefined;
  const recoverChanges = async (error: unknown) => {
    await Promise.all([
      recoverWorkerLinearIssueChanges(
        env, finding.id, assignmentChanged, priorityRequested,
        requestedStatus !== undefined, statusCompensation, error
      ),
      ...(githubUpdateRequested ? [reconcileWorkerGitHubFindingIssue(env, finding.id)] : [])
    ]);
  };
  await withWorkerLinearIssueRecovery(async () => {
    if (assignmentChanged) await syncWorkerLinearIssueAssignee(env, { ...finding, assigneeEmail });
    if (priorityRequested) {
      await syncWorkerLinearIssuePriority(env, { ...finding, severity: parsedUpdate.severityUpdate! });
    }
    if (requestedStatus !== undefined) {
      statusCompensation = await syncWorkerLinearIssueStatus(env, { ...finding, status: requestedStatus });
    }
    if (githubUpdateRequested) {
      await syncWorkerGitHubFindingIssue(env, {
        ...finding,
        severity: parsedUpdate.severityUpdate ?? finding.severity,
        status: requestedStatus ?? finding.status
      });
    }
  }, recoverChanges);
  const updateGuards = {
    ...(assignmentRequested ? { expectedAssigneeEmail: finding.assigneeEmail } : {}),
    ...(requestedStatus !== undefined || expectedStatus !== undefined ? { expectedStatus: finding.status } : {})
  };
  if (body.status !== undefined) {
    activityStatements.push(findingChangeActivityStatement(env, {
      findingId: finding.id,
      kind: "status_changed",
      actor,
      toValue: String(body.status),
      createdAt: timestamp,
      ...updateGuards
    }));
  }
  if (parsedUpdate.severityUpdate !== null) {
    activityStatements.push(findingChangeActivityStatement(env, {
      findingId: finding.id,
      kind: "severity_changed",
      actor,
      toValue: parsedUpdate.severityUpdate,
      createdAt: timestamp,
      ...updateGuards
    }));
  }
  if (assignmentChanged) {
    updates.push("assignee_email = ?");
    values.push(assigneeEmail);
    activityStatements.push(findingChangeActivityStatement(env, {
      findingId: finding.id,
      kind: "assignee_changed",
      actor,
      toValue: assigneeEmail,
      createdAt: timestamp,
      ...updateGuards
    }));
  }
  if (!updates.length && assignmentRequested) {
    await reconcileWorkerLinearIssueAssignee(env, finding.id);
    const current = await getFinding(finding.id);
    requireExpectedFindingAssignee(current?.assigneeEmail, assigneeEmail);
    return current!;
  }
  if (!updates.length) throw badRequest("No supported updates provided.");
  const sqlGuard = optimisticFindingUpdateGuard(finding, assignmentRequested, requestedStatus !== undefined || expectedStatus !== undefined);
  updates.push("updated_at = ?");
  values.push(timestamp, finding.id, ...sqlGuard.values);
  const results = await withWorkerLinearIssueRecovery(
    () => env.DB.batch([
      ...activityStatements,
      statement(env.DB, `UPDATE findings SET ${updates.join(", ")} WHERE id = ?${sqlGuard.clause}`, values)
    ]),
    recoverChanges
  );
  if (!results.at(-1)?.meta.changes && (assignmentRequested || requestedStatus !== undefined)) {
    await recoverWorkerLinearIssueChanges(
      env, finding.id, assignmentRequested, priorityRequested,
      requestedStatus !== undefined, statusCompensation
    );
    if (githubUpdateRequested) await reconcileWorkerGitHubFindingIssue(env, finding.id);
    if (!await getWorkerFinding(env, finding.id)) throw new HttpError(404, "Finding not found.");
    throw new HttpError(409, "Finding changed concurrently. Retry the update.");
  }
  if (assignmentRequested) await reconcileWorkerLinearIssueAssignee(env, finding.id);
  if (priorityRequested) await reconcileWorkerLinearIssuePriority(env, finding.id);
  if (requestedStatus !== undefined) await reconcileWorkerLinearIssueStatus(env, finding.id);
  if (githubUpdateRequested) await reconcileWorkerGitHubFindingIssue(env, finding.id);
  const current = await getFinding(finding.id);
  if (assignmentRequested) requireExpectedFindingAssignee(current?.assigneeEmail, assigneeEmail);
  if (requestedStatus !== undefined) requireExpectedFindingStatus(current?.status, requestedStatus);
  return current!;
}
