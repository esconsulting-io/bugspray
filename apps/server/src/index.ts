import { registerFindingPrMergeRoute } from "./finding-pr-merge.js";
import { setLinkedPullRequestState, mergeLinkedPullRequest, linkedPullRequestReadiness, updateLinkedPullRequestBranch } from "./merge-risk-merge.js";
import { registerApiMiddleware } from "./api-middleware.js";
import { preflightLookup } from "./preflight-lookup.js";
import { registerPrSuiteReportRoute } from "./pr-suite-report.js";
import { createSlackFindingActions } from "./slack-finding-actions.js";
import { registerSlackRoutes } from "./slack-action-route.js";
import { createSlackAgentRelay } from "./slack-agent-relay.js";
import { createSlackRetests } from "./slack-retests.js";
import { enforceCanonicalReproPause } from "./validation.js";
import { readFixAgentConfig } from "./fix-agent.js";
import { directRecordsActions } from "./records-github-actions.js";
import { createRecordsPilotAdapters } from "./records-pilot-adapter.js";
import { suitePlanJsonParser } from "./suite-plan-body.js";
import { initializeSuitePlans } from "./suite-plan-sqlite.js";
import { createSuitePlanRuntime, suitePlanReportSource } from "./suite-plan-runtime.js";
import { registerSuitePlanRoutes } from "./suite-plan-routes.js";
import { initializeSuiteCiDelivery } from "./suite-ci-delivery-sqlite.js";
import { createCatalog } from "./catalog.js";
import { registerSuitePlanningRoute } from "./suite-planning-routes.js";
import { createSuitePlanningCoordinator } from "./suite-planning-coordinator.js";
import { directSuiteEvidenceProvider } from "./suite-planning-provider.js";
import { createSuiteDiscovery } from "./suite-discovery.js";
import { registerSuiteDiscoveryRoutes } from "./suite-discovery-routes.js";
import { createMergeRiskSettings, registerMergeRiskSettingsRoutes } from "./merge-risk-settings.js";
import { createCandidateInventoryImports, type InventoryProvider } from "./suite-inventory-import.js";
import { initializeSuiteRegistry, createSqliteSuiteRegistryStore } from "./suite-registry-sqlite.js";
import { registerLocalInventoryWebhook, registerInventoryReadRoute } from "./suite-inventory-routes.js";
import { getGitHubManifestBlob, getGitHubPullRequestHead } from "./github-app.js";
import { catalogVideoJsonParser, catalogVideoPartParser } from "./catalog-video-body.js";
import { AGENT_FEEDBACK_RECENT_LIMIT, MCP_ACTIVITY_RECENT_LIMIT } from "../../shared/types.js";
import type {
  Artifact,
  ArtifactKind,
  AuthProfile,
  AuthProfileStatus,
  ConsoleLogEntry,
  Finding,
  FindingDetail,
  FindingStatus,
  GitHubIssueLink,
  IngestionOutcome,
  IngestionStats,
  LinearIssueLink,
  NetworkLogEntry,
  ReproOutcome,
  ReproRun,
  ReproRunStatus,
  Settings
} from "../../shared/types.js";
import { chromium } from "@playwright/test";
import { findingSeverityScoreLabel } from "../../shared/severity.js";
import { findingPath, parseFindingPublicNumber } from "../../shared/findings.js";
import { issueDescription } from "../../shared/issues.js";
import { reproInputGuidance } from "../../shared/repro-inputs.js";
import { DESCRIPTION_SECTION_LABELS } from "../../shared/descriptions.js";
import {
  shouldRetainReproVideo,
  parseReproStepTimingArtifact
} from "../../shared/video.js";
import express from "express";
import multer from "multer";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import crypto from "node:crypto";
import { githubUserReview } from "./github-user-review.js";
import { registerFindingPrReviewRoutes } from "./finding-pr-review.js";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { createServer as createViteServer } from "vite";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { unsupportedMcpProtocolError } from "./mcp-protocol.js";
import { createAccessControl } from "./access.js";
import { createLocalBoundary, requiresRemoteAuthentication } from "./local-boundary.js";
import { createSqliteCatalogStore, initializeCatalog } from "./catalog-sqlite.js";
import { cleanupCatalogVideos } from "./catalog-videos.js";
import { localCatalogVideoStorage } from "./catalog-video-local-storage.js";
import { registerCatalogRoutes } from "./catalog-routes.js";
import { registerDesignRuleRoutes } from "./design-rule-routes.js";
import { directRuleRepositoryAccess } from "./design-rule-repository.js";
import { initializeDesignRules } from "./design-rules-sqlite.js";
import { createClefBlueprintJudge, evaluateBlueprintCheck } from "./blueprint-check.js";
import { starterContentFor, starterLibrary } from "./blueprint-starter.js";
import { localBlueprintAssetStorage } from "./blueprints-local-assets.js";
import { blueprintCheckBodyParser, blueprintLargeBodyPaths, registerBlueprintRoutes } from "./blueprints-routes.js";
import { initializeBlueprints } from "./blueprints-sqlite.js";
import { runAutomaticIssueWorkflow } from "./automatic-issues.js";
import {
  prPreviewUrlTemplateSetting,
  resolveIntegrationSelections,
  resolveSettingsBasics,
  settingsDatabaseValues,
  settingsFromRow,
  SETTINGS_UPDATE_SQL,
  validateAutomaticSettings
} from "./settings.js";
import { findingSeveritySqlFilter } from "./finding-severity-filter.js";
import { asAgentFeedback, asIngestionEvent, asMcpActivity } from "./activity-row.js";
import { asFinding, findingStatusDetail as buildFindingStatusDetail } from "./finding-row.js";
import { asNextOpenFinding, NEXT_OPEN_FINDING_SQL } from "./finding-navigation.js";
import {
  asFindingActivity,
  findingActivityActor,
  findingActivityValues,
  findingStatusAfterCanonicalRepro,
  identityDisplayName,
  type FindingActivityInput,
  parseFindingAssigneeEmail,
  parseFindingComment,
  requireAssignableMember,
  requireExpectedFindingAssignee,
  requireExpectedFindingStatus,
  reproActivityActor
} from "./finding-activity.js";
import { asTenantMember } from "./tenant-row.js";
import { optimisticFindingUpdateGuard, parseFindingFieldUpdates } from "./finding-update.js";
import { createBugsprayMcpServer } from "./mcp.js";
import {
  FINDING_LIST_COLUMNS,
  FINDING_SEARCH_EXACT_MATCH_SQL,
  FINDING_SEARCH_MATCH_SQL,
  findingSearchPatterns,
  inTransaction,
  makeId,
  nowIso,
  parseJson
} from "./utils.js";
import { isMcpActivityDeployment } from "./tenant.js";
import { apiErrorResponse } from "./validation.js";
import {
  REPRO_VIDEO_CONFIG,
  isMissingCaptureExecutableError,
  prepareReproScript,
  recordVideoEnd,
  startReproRecording,
  trimRecordedVideos,
  withReproStepTimingError,
  writeReproStepTimingArtifact
} from "../../repro-runner/src/index.js";
import { reproStepNumbers } from "./repro-script-preflight.js";
import { badRequest, enforceReproScriptPreflight, HttpError, parseAgentFeedback, parseAgentFeedbackUpdate,
  parseFindingMetadata, parseMcpActivity, parseReproValidationSteps, validateTags } from "./validation.js";
import { convergeGitHubFindingIssue, createGitHubAppIssue, getGitHubInstallation, getGitHubPullRequestStatus,
  githubInstallationUrl, githubRepositoryTarget, hashGitHubState, linkedGitHubIssue, listGitHubRepositories,
  readGitHubAppConfig, updateGitHubIssueFromFinding } from "./github-app.js";
import {
  DEFAULT_SLACK_API_URL,
  exchangeSlackCode,
  listSlackChannels,
  postFindingToSlack,
  readSlackAppConfig,
  slackAuthorizationUrl,
  type SlackFindingNotificationKind
} from "./slack.js";
import {
  configuredLinearTeamId,
  convergeLinearIssueAssignee,
  convergeLinearIssuePriority,
  convergeLinearIssueStatus,
  createLinearFindingIssue,
  DEFAULT_LINEAR_API_URL,
  exchangeLinearCode,
  linkedLinearIssue,
  linearAuthorizationUrl,
  linearIssueStatusCompensation,
  linearIssueReference,
  listLinearTeams,
  type LinearIssueStatusCompensation,
  type LinearOAuthTokens,
  readLinearOAuthConfig,
  refreshLinearTokens,
  recoverLinearIssueChanges as recoverSyncedLinearIssueChanges,
  restoreLinearIssueStatus,
  revokeLinearTokens,
  updateLinearFindingAssignee,
  updateLinearFindingPriority,
  updateLinearFindingStatus
} from "./linear.js";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "../../..");
const DATA_DIR = process.env.QA_SUITE_DATA_DIR
  ? path.resolve(process.env.QA_SUITE_DATA_DIR)
  : path.join(ROOT_DIR, "data");
const TMP_DIR = path.join(DATA_DIR, "tmp");
const FINDING_ARTIFACT_DIR = path.join(DATA_DIR, "artifacts", "findings");
const RUN_ARTIFACT_DIR = path.join(DATA_DIR, "artifacts", "runs");
const AUTH_PROFILE_DIR = path.join(DATA_DIR, "auth-profiles");
const DB_PATH = path.join(DATA_DIR, "qa.sqlite");
const IS_PRODUCTION = process.env.NODE_ENV === "production";
const PORT = parsePort(process.env.PORT || "3737");
const HOST = process.env.HOST || (IS_PRODUCTION ? "0.0.0.0" : "127.0.0.1");
const PUBLIC_URL = parsePublicUrl(process.env.QA_SUITE_PUBLIC_URL);
const ADMIN_PASSWORD = process.env.BUGSPRAY_ADMIN_PASSWORD || "";
const API_TOKEN = process.env.QA_SUITE_TOKEN || "";
const ACCESS_CONTROL_ENABLED = IS_PRODUCTION || Boolean(ADMIN_PASSWORD) || requiresRemoteAuthentication(HOST, PUBLIC_URL);
const REPRO_EXECUTION_AVAILABLE = envFlag("BUGSPRAY_ENABLE_REPRO_EXECUTION", false);
const LOCAL_AUTH_BROWSER_AVAILABLE = envFlag("BUGSPRAY_ENABLE_LOCAL_AUTH_BROWSER", !IS_PRODUCTION);
const HOSTED_MCP_SETUP_AVAILABLE = envFlag("BUGSPRAY_ENABLE_HOSTED_MCP_SETUP", false) && !IS_PRODUCTION;
const FORCE_NATIVE_REPRO_VIDEO = process.env.QA_REPRO_USE_NATIVE_VIDEO === "1";
const LINEAR_API_URL = process.env.LINEAR_API_URL?.trim() || DEFAULT_LINEAR_API_URL;
const LINEAR_CONFIG = readLinearOAuthConfig({
  clientId: process.env.BUGSPRAY_LINEAR_CLIENT_ID,
  clientSecret: process.env.BUGSPRAY_LINEAR_CLIENT_SECRET,
  apiUrl: LINEAR_API_URL,
  oauthUrl: process.env.LINEAR_OAUTH_URL
});
const GITHUB_CONFIG = readGitHubAppConfig({
  appId: process.env.BUGSPRAY_GITHUB_APP_ID,
  slug: process.env.BUGSPRAY_GITHUB_APP_SLUG,
  privateKey: process.env.BUGSPRAY_GITHUB_APP_PRIVATE_KEY,
  apiUrl: process.env.GITHUB_API_URL
});
const SLACK_API_URL = (process.env.SLACK_API_URL?.trim() || DEFAULT_SLACK_API_URL).replace(/\/$/, "");
const SLACK_CONFIG = readSlackAppConfig({
  clientId: process.env.BUGSPRAY_SLACK_CLIENT_ID,
  clientSecret: process.env.BUGSPRAY_SLACK_CLIENT_SECRET,
  apiUrl: SLACK_API_URL
});
const GITHUB_SETUP_STATE_TTL_MS = 10 * 60 * 1000;
const SLACK_SETUP_STATE_TTL_MS = 10 * 60 * 1000;
const LINEAR_SETUP_STATE_TTL_MS = 10 * 60 * 1000;
const MAX_REPRO_TIMEOUT_SECONDS = 600;
const FINDINGS_PAGE_SIZE = 50;
const REPRO_SHUTDOWN_GRACE_SECONDS = 30;
const VIDEO_TRANSCODE_TIMEOUT_MS = 90_000;
const AUTH_VERIFY_TIMEOUT_MS = 15_000;
const authProcesses = new Map<string, ChildProcess>();
const reproProcesses = new Map<string, ChildProcess>();
const reproProcessBeforeStop = new WeakMap<ChildProcess, () => void>();
type ExecutedReproOutcome = Exclude<ReproOutcome, "cancelled" | "not_run">;

validateRuntimeConfiguration();

const statuses = new Set<FindingStatus>([
  "open",
  "in_progress",
  "fixed",
  "dismissed",
  "duplicate",
  "needs_review"
]);
const scriptOutcomes = new Set<ExecutedReproOutcome>([
  "reproduced",
  "not_reproduced",
  "inconclusive"
]);

function parsePort(value: string) {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error("PORT must be an integer from 1 through 65535.");
  }
  return port;
}

function parsePublicUrl(value: string | undefined) {
  const trimmed = value?.trim().replace(/\/$/, "") || "";
  if (!trimmed) return "";
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error("QA_SUITE_PUBLIC_URL must be an absolute http or https URL.");
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("QA_SUITE_PUBLIC_URL must be an absolute http or https URL without credentials.");
  }
  if (url.pathname !== "/" || url.search || url.hash) {
    throw new Error("QA_SUITE_PUBLIC_URL must be an origin without a path, query, or fragment.");
  }
  return url.origin;
}

function envFlag(name: string, defaultValue: boolean) {
  const value = process.env[name];
  if (value === undefined || value === "") return defaultValue;
  if (value === "1") return true;
  if (value === "0") return false;
  throw new Error(`${name} must be 0 or 1.`);
}

function validateRuntimeConfiguration() {
  if (IS_PRODUCTION && !PUBLIC_URL) throw new Error("QA_SUITE_PUBLIC_URL is required in production.");
  if (IS_PRODUCTION && !PUBLIC_URL.startsWith("https://")) {
    throw new Error("QA_SUITE_PUBLIC_URL must use https in production.");
  }
  if (!ACCESS_CONTROL_ENABLED) return;
  if (ADMIN_PASSWORD.length < 12) {
    throw new Error("BUGSPRAY_ADMIN_PASSWORD must contain at least 12 characters when access control is enabled.");
  }
  if (API_TOKEN.length < 32) {
    throw new Error("QA_SUITE_TOKEN must contain at least 32 characters when access control is enabled.");
  }
}

const uploadRules: Record<
  string,
  { kind: ArtifactKind; maxBytes: number; mimes?: string[]; extensions?: string[]; subdir?: string }
> = {
  video: { kind: "video", maxBytes: 500 * 1024 * 1024, mimes: ["video/webm", "video/mp4"], extensions: [".webm", ".mp4"] },
  trace: {
    kind: "trace",
    maxBytes: 200 * 1024 * 1024,
    mimes: ["application/zip", "application/x-zip-compressed"],
    extensions: [".zip"]
  },
  screenshot: {
    kind: "screenshot",
    maxBytes: 25 * 1024 * 1024,
    mimes: ["image/png", "image/jpeg", "image/webp"],
    subdir: "screenshots"
  },
  consoleLog: {
    kind: "console_log",
    maxBytes: 25 * 1024 * 1024,
    mimes: ["application/json", "text/json", "text/plain"]
  },
  networkLog: {
    kind: "network_log",
    maxBytes: 25 * 1024 * 1024,
    mimes: ["application/json", "text/json", "text/plain"]
  },
  reproScript: {
    kind: "repro_script",
    maxBytes: 2 * 1024 * 1024,
    extensions: [".ts", ".js", ".mjs"]
  }
};

function ingestionGuide() {
  return {
    reproInputGuidance,
    endpoint: "POST /api/findings",
    contentType: "multipart/form-data",
    requiredFields: {
      metadata: "JSON string matching metadataSchema"
    },
    metadataSchema: {
      title: "string, required, non-empty",
      description: `string, required, with sections: ${DESCRIPTION_SECTION_LABELS.map((label) => `${label}:`).join(", ")}`,
      analysis: "string, required; best-effort internal analysis covering checks performed, likely or unknown explanation, alternatives, product-intent questions, and limitations",
      analysisConfidence: "low | medium | high, required; confidence in the analysis rather than reproduction",
      url: "string, required, absolute http or https URL for the page where the bug occurred",
      severity: "number, required, 1.0 through 10.0",
      reproSteps: 'string[], required; validated repro scripts must contain one sequential await test.step("Repro N", ...) marker per item',
      tags: "string[], optional, up to 10 unique non-empty tags of 32 characters or fewer",
      agentName: "string | null, optional",
      sourceRunId: "string | null, optional",
      appBaseUrl: "string | null, optional",
      requiresAuth: "boolean, optional; true for protected findings",
      authProfileId: "string | null, required when requiresAuth is true; must identify a ready configured profile",
      notifySlack: "boolean, optional; overrides the default Slack notification behavior for this finding",
      reproValidationRequired: "boolean, internal; attached MCP repros set true"
    },
    fileFields: Object.fromEntries(
      Object.entries(uploadRules).map(([field, rule]) => [
        field,
        {
          kind: rule.kind,
          maxBytes: rule.maxBytes,
          acceptedMimeTypes: rule.mimes || null,
          acceptedExtensions: rule.extensions || null,
          multiple: field === "screenshot"
        }
      ])
    ),
    exampleMetadata: {
      title: "[Settings] Save button opens blank modal",
      description:
        "What happened:\nClicking Save opens a blank confirmation modal.\n\nExpected behavior:\nThe modal explains the save result and offers actions.\n\nActual behavior:\nThe modal body is empty.\n\nUser impact:\nUsers cannot tell whether their profile was saved.\n\nEvidence:\nSee the attached video and console log.",
      analysis:
        "The settled modal contradicts the documented save result. The request and implementation path were not inspected, so the root cause remains unknown.",
      analysisConfidence: "medium",
      url: "http://localhost:3000/settings/profile",
      severity: 7.5,
      reproSteps: ["Open /settings/profile", "Change Display Name", "Click Save", "Observe blank modal"],
      tags: ["settings", "modal", "save"],
      agentName: "codex-cli",
      sourceRunId: "qa-run-001",
      appBaseUrl: "http://localhost:3000",
      requiresAuth: false,
      authProfileId: null
    },
    derivedArtifacts: {
      download_video:
        "When ffmpeg is available, uploaded WebM videos also get an MP4 download artifact. The original WebM remains the playback source."
    },
    exampleCurl:
      "curl -X POST http://localhost:3737/api/findings -F 'metadata={\"title\":\"[Settings] Save button opens blank modal\",\"description\":\"What happened:\\nClicking Save opens a blank confirmation modal.\\n\\nExpected behavior:\\nThe modal explains the save result and offers actions.\\n\\nActual behavior:\\nThe modal body is empty.\\n\\nUser impact:\\nUsers cannot tell whether their profile was saved.\\n\\nEvidence:\\nSee the attached video.\",\"analysis\":\"The settled modal contradicts the documented save result; the root cause remains unknown.\",\"analysisConfidence\":\"medium\",\"url\":\"http://localhost:3000/settings/profile\",\"severity\":7.5,\"reproSteps\":[\"Open /settings/profile\",\"Click Save\",\"Observe blank modal\"],\"tags\":[\"settings\",\"modal\"],\"agentName\":\"codex-cli\"}' -F video=@./bug-video.webm"
  };
}

for (const dir of [DATA_DIR, TMP_DIR, FINDING_ARTIFACT_DIR, RUN_ARTIFACT_DIR, AUTH_PROFILE_DIR]) {
  fs.mkdirSync(dir, { recursive: true });
}
fs.chmodSync(AUTH_PROFILE_DIR, 0o700);

const db = new DatabaseSync(DB_PATH);
initializeCatalog(db);
initializeDesignRules(db);
initializeBlueprints(db);
initializeSuiteRegistry(db);
initializeSuiteCiDelivery(db);
initializeSuitePlans(db);
db.exec(fs.readFileSync(path.join(ROOT_DIR, "migrations/0045_suite_inventory_imports.sql"), "utf8"));
db.exec(fs.readFileSync(path.join(ROOT_DIR, "migrations/0046_suite_discovery_settings.sql"), "utf8"));
const suiteDiscovery = createSuiteDiscovery({ store: createSqliteSuiteRegistryStore(db),
  defaults: { workspaceId: process.env.BUGSPRAY_TENANT_ID || "local", productId: process.env.BUGSPRAY_SUITE_PRODUCT_ID, manifestPath: process.env.BUGSPRAY_SUITE_MANIFEST_PATH },
  providerReady: async () => Boolean(GITHUB_CONFIG), webhookReady: Boolean(process.env.BUGSPRAY_GITHUB_WEBHOOK_SECRET?.trim())
});
const suiteInventoryProvider = async (installationId: number): Promise<InventoryProvider | null> => GITHUB_CONFIG ? {
  getPullRequestHead: (repo, number) => getGitHubPullRequestHead(GITHUB_CONFIG, installationId, repo, number),
  readManifest: (repo, candidate, path) => getGitHubManifestBlob(GITHUB_CONFIG, installationId, repo, candidate, path)
} : null;
const candidateInventoryImports = createCandidateInventoryImports({ store: createSqliteSuiteRegistryStore(db),
  config: suiteDiscovery.configuration,
  provider: suiteInventoryProvider
});
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS auth_profiles (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    login_url TEXT NOT NULL,
    verify_url TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'not_authenticated',
    last_validated_at TEXT,
    error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS findings (
    id TEXT PRIMARY KEY,
    public_number INTEGER,
    title TEXT NOT NULL,
    description TEXT NOT NULL,
    analysis TEXT,
    analysis_confidence TEXT CHECK (analysis_confidence IN ('low', 'medium', 'high')),
    url TEXT,
    severity REAL NOT NULL CHECK (severity >= 1.0 AND severity <= 10.0),
    status TEXT NOT NULL,
    assignee_email TEXT,
    repro_validation_status TEXT NOT NULL DEFAULT 'not_required',
    active_repro_script_artifact_id TEXT,
    false_positive_feedback TEXT,
    false_positive_feedback_deleted_at TEXT,
    repro_steps TEXT NOT NULL,
    tags TEXT NOT NULL DEFAULT '[]',
    agent_name TEXT,
    source_run_id TEXT,
    app_base_url TEXT,
    requires_auth INTEGER NOT NULL DEFAULT 0,
    auth_profile_id TEXT,
    notify_slack INTEGER CHECK (notify_slack IN (0, 1)),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    last_repro_run_id TEXT,
    archived_at TEXT,
    FOREIGN KEY (auth_profile_id) REFERENCES auth_profiles(id)
  );

  CREATE TABLE IF NOT EXISTS artifacts (
    id TEXT PRIMARY KEY,
    finding_id TEXT,
    repro_run_id TEXT,
    kind TEXT NOT NULL,
    filename TEXT NOT NULL,
    mime_type TEXT,
    size_bytes INTEGER NOT NULL,
    storage_path TEXT NOT NULL,
    created_at TEXT NOT NULL,
    FOREIGN KEY (finding_id) REFERENCES findings(id) ON DELETE CASCADE,
    FOREIGN KEY (repro_run_id) REFERENCES repro_runs(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS repro_runs (
    id TEXT PRIMARY KEY,
    finding_id TEXT NOT NULL,
    queued_at TEXT,
    runner_started_at TEXT,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    outcome TEXT,
    summary TEXT,
    exit_code INTEGER,
    error TEXT,
    created_artifacts TEXT NOT NULL DEFAULT '[]',
    runner_status TEXT NOT NULL DEFAULT 'queued'
      CHECK (runner_status IN ('queued', 'starting', 'running', 'finished')),
    retry_at TEXT,
    repro_script_artifact_id TEXT,
    validation_attempt INTEGER,
    validation_purpose TEXT,
    validation_expected_outcome TEXT,
    platform_retry INTEGER NOT NULL DEFAULT 0,
    verification_pull_request_url TEXT,
    verification_commit_sha TEXT,
    verification_target_url TEXT,
    FOREIGN KEY (finding_id) REFERENCES findings(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    next_finding_number INTEGER NOT NULL DEFAULT 1,
    app_base_url TEXT NOT NULL DEFAULT '',
    report_missing_features INTEGER NOT NULL DEFAULT 0,
    trusted_repro_execution INTEGER NOT NULL DEFAULT 0,
    repro_timeout_seconds INTEGER NOT NULL DEFAULT 120,
    linear_api_key TEXT,
    linear_team_id TEXT NOT NULL DEFAULT '',
    github_token TEXT,
    github_repository TEXT NOT NULL DEFAULT ''
  );

  CREATE TABLE IF NOT EXISTS ingestion_events (
    id TEXT PRIMARY KEY,
    created_at TEXT NOT NULL,
    outcome TEXT NOT NULL,
    agent_name TEXT,
    source_run_id TEXT,
    finding_id TEXT,
    error TEXT,
    details TEXT NOT NULL DEFAULT '[]',
    metadata_title TEXT,
    metadata_fields TEXT NOT NULL DEFAULT '[]',
    artifact_count INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS agent_feedback (
    id TEXT PRIMARY KEY,
    feedback TEXT NOT NULL,
    agent_name TEXT,
    source_run_id TEXT,
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'addressed', 'verified')),
    resolution TEXT,
    pull_request_url TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS tenant_memberships (
    email TEXT PRIMARY KEY COLLATE NOCASE,
    role TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'reviewer', 'read_only')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS audit_events (
    id TEXT PRIMARY KEY,
    actor TEXT NOT NULL,
    action TEXT NOT NULL,
    target TEXT NOT NULL,
    status INTEGER NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS audit_events_created_at_idx ON audit_events(created_at);

  CREATE TABLE IF NOT EXISTS finding_activity (
    id TEXT PRIMARY KEY,
    finding_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('comment', 'status_changed', 'severity_changed', 'assignee_changed')),
    actor_type TEXT NOT NULL CHECK (actor_type IN ('user', 'service', 'system')),
    actor_id TEXT NOT NULL,
    actor_name TEXT NOT NULL,
    from_value TEXT,
    to_value TEXT,
    body TEXT,
    dedupe_key TEXT UNIQUE,
    created_at TEXT NOT NULL,
    FOREIGN KEY (finding_id) REFERENCES findings(id) ON DELETE CASCADE,
    CHECK (
      (kind = 'comment' AND body IS NOT NULL AND length(trim(body)) > 0 AND from_value IS NULL AND to_value IS NULL)
      OR (kind = 'status_changed' AND body IS NULL AND from_value IS NOT NULL AND to_value IS NOT NULL)
      OR (kind = 'severity_changed' AND body IS NULL AND from_value IS NOT NULL AND to_value IS NOT NULL)
      OR (kind = 'assignee_changed' AND body IS NULL AND (from_value IS NOT NULL OR to_value IS NOT NULL))
    )
  );

  CREATE TABLE IF NOT EXISTS mcp_activity (
    id TEXT PRIMARY KEY,
    tool_name TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('success', 'error')),
    duration_ms INTEGER NOT NULL CHECK (duration_ms >= 0),
    service_token_id TEXT,
    service_token_name TEXT,
    client_name TEXT,
    client_version TEXT,
    agent_name TEXT,
    source_run_id TEXT,
    finding_id TEXT,
    repro_run_id TEXT,
    discovery_session_id TEXT,
    script_sha256 TEXT,
    validation_errors TEXT NOT NULL DEFAULT '[]',
    validation_warnings TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS linear_status_sync_queue (
    finding_id TEXT PRIMARY KEY,
    queued_at TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1,
    FOREIGN KEY (finding_id) REFERENCES findings(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS github_issue_sync_queue (
    finding_id TEXT PRIMARY KEY,
    queued_at TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1,
    FOREIGN KEY (finding_id) REFERENCES findings(id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS findings_status_idx ON findings(status);
  CREATE INDEX IF NOT EXISTS findings_created_at_idx ON findings(created_at);
  CREATE INDEX IF NOT EXISTS findings_severity_idx ON findings(severity);
  CREATE INDEX IF NOT EXISTS artifacts_finding_id_idx ON artifacts(finding_id);
  CREATE INDEX IF NOT EXISTS artifacts_repro_run_id_idx ON artifacts(repro_run_id);
  CREATE INDEX IF NOT EXISTS repro_runs_finding_id_idx ON repro_runs(finding_id);
  CREATE INDEX IF NOT EXISTS ingestion_events_created_at_idx ON ingestion_events(created_at);
  CREATE INDEX IF NOT EXISTS ingestion_events_outcome_idx ON ingestion_events(outcome);
  CREATE INDEX IF NOT EXISTS agent_feedback_created_at_idx ON agent_feedback(created_at);
  CREATE INDEX IF NOT EXISTS finding_activity_finding_created_idx ON finding_activity(finding_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS mcp_activity_created_at_idx ON mcp_activity(created_at);
  CREATE INDEX IF NOT EXISTS mcp_activity_finding_id_idx ON mcp_activity(finding_id);
  CREATE INDEX IF NOT EXISTS mcp_activity_script_sha256_idx ON mcp_activity(script_sha256);
`);

const findingActivitySchema = db.prepare(
  "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'finding_activity'"
).get() as { sql?: string } | undefined;
if (!findingActivitySchema?.sql?.includes("'severity_changed'")) {
  inImmediateTransaction(() => {
    db.exec(fs.readFileSync(path.join(ROOT_DIR, "migrations/0039_finding_activity_severity.sql"), "utf8"));
  });
}

function ensureColumn(table: string, column: string, definition: string) {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (!rows.some((row) => row.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

ensureColumn("findings", "linear_issue_id", "TEXT");
ensureColumn("agent_feedback", "status", "TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'addressed', 'verified'))");
ensureColumn("agent_feedback", "resolution", "TEXT");
ensureColumn("agent_feedback", "pull_request_url", "TEXT");
ensureColumn("agent_feedback", "updated_at", "TEXT NOT NULL DEFAULT ''");
db.prepare("UPDATE agent_feedback SET updated_at = created_at WHERE updated_at = ''").run();
ensureColumn("findings", "linear_issue_identifier", "TEXT");
ensureColumn("findings", "linear_issue_url", "TEXT");
ensureColumn("findings", "github_issue_number", "INTEGER");
ensureColumn("findings", "github_issue_url", "TEXT");
ensureColumn("findings", "tags", "TEXT NOT NULL DEFAULT '[]'");
ensureColumn("findings", "analysis", "TEXT");
ensureColumn("findings", "analysis_confidence", "TEXT CHECK (analysis_confidence IN ('low', 'medium', 'high'))");
ensureColumn("findings", "false_positive_feedback", "TEXT");
ensureColumn("findings", "false_positive_feedback_deleted_at", "TEXT");
ensureColumn("findings", "archived_at", "TEXT");
ensureColumn("findings", "requires_auth", "INTEGER NOT NULL DEFAULT 0");
ensureColumn("findings", "auth_profile_id", "TEXT REFERENCES auth_profiles(id)");
ensureColumn("findings", "notify_slack", "INTEGER CHECK (notify_slack IN (0, 1))");
ensureColumn("findings", "repro_validation_status", "TEXT NOT NULL DEFAULT 'not_required'");
ensureColumn("findings", "active_repro_script_artifact_id", "TEXT");
ensureColumn("findings", "public_number", "INTEGER");
ensureColumn("findings", "assignee_email", "TEXT");
db.prepare("UPDATE findings SET status = 'fixed' WHERE status = 'addressed'").run();

function inImmediateTransaction<T>(operation: () => T) {
  return inTransaction(db, operation, "BEGIN IMMEDIATE");
}
ensureColumn("repro_runs", "repro_script_artifact_id", "TEXT");
const hadRunnerStatus = (db.prepare("PRAGMA table_info(repro_runs)").all() as Array<{ name: string }>)
  .some((row) => row.name === "runner_status");
ensureColumn("repro_runs", "runner_status", "TEXT NOT NULL DEFAULT 'queued'");
if (!hadRunnerStatus) {
  db.prepare("UPDATE repro_runs SET runner_status = CASE WHEN finished_at IS NULL THEN 'running' ELSE 'finished' END").run();
}
ensureColumn("repro_runs", "retry_at", "TEXT");
ensureColumn("repro_runs", "queued_at", "TEXT");
ensureColumn("repro_runs", "runner_started_at", "TEXT");
db.prepare("UPDATE repro_runs SET queued_at = started_at WHERE queued_at IS NULL").run();
db.prepare(`UPDATE repro_runs SET runner_started_at = started_at
  WHERE runner_started_at IS NULL AND runner_status IN ('running', 'finished')`).run();
db.exec(`DROP TRIGGER IF EXISTS repro_runs_set_queued_at;
  CREATE TRIGGER repro_runs_set_queued_at
  AFTER INSERT ON repro_runs
  WHEN NEW.queued_at IS NULL
  BEGIN
    UPDATE repro_runs SET queued_at = NEW.started_at WHERE id = NEW.id;
  END`);
ensureColumn("repro_runs", "validation_attempt", "INTEGER");
ensureColumn("repro_runs", "validation_purpose", "TEXT");
ensureColumn("repro_runs", "validation_expected_outcome", "TEXT");
ensureColumn("repro_runs", "platform_retry", "INTEGER NOT NULL DEFAULT 0");
ensureColumn("repro_runs", "verification_pull_request_url", "TEXT");
ensureColumn("repro_runs", "verification_commit_sha", "TEXT");
ensureColumn("repro_runs", "verification_target_url", "TEXT");
ensureColumn("settings", "linear_api_key", "TEXT");
ensureColumn("settings", "next_finding_number", "INTEGER NOT NULL DEFAULT 1");
ensureColumn("settings", "report_missing_features", "INTEGER NOT NULL DEFAULT 0");
ensureColumn("settings", "linear_team_id", "TEXT NOT NULL DEFAULT ''");
ensureColumn("settings", "linear_oauth_tokens", "TEXT");
ensureColumn("settings", "linear_workspace_id", "TEXT NOT NULL DEFAULT ''");
ensureColumn("settings", "linear_workspace_name", "TEXT NOT NULL DEFAULT ''");
ensureColumn("settings", "linear_app_user_id", "TEXT NOT NULL DEFAULT ''");
ensureColumn("settings", "linear_team_name", "TEXT NOT NULL DEFAULT ''");
ensureColumn("settings", "auto_create_linear_issues", "INTEGER NOT NULL DEFAULT 0");
ensureColumn("settings", "linear_setup_state_hash", "TEXT");
ensureColumn("settings", "linear_setup_state_expires_at", "INTEGER");
db.prepare("UPDATE settings SET linear_api_key = NULL WHERE linear_api_key IS NOT NULL").run();
ensureColumn("settings", "github_token", "TEXT");
ensureColumn("settings", "github_repository", "TEXT NOT NULL DEFAULT ''");
ensureColumn("settings", "github_installation_id", "INTEGER");
ensureColumn("settings", "github_account", "TEXT NOT NULL DEFAULT ''");
ensureColumn("settings", "github_repository_id", "INTEGER");
ensureColumn("settings", "auto_create_github_issues", "INTEGER NOT NULL DEFAULT 0");
ensureColumn("settings", "pr_preview_url_template", "TEXT");
ensureColumn("settings", "github_setup_state_hash", "TEXT");
ensureColumn("settings", "github_setup_state_expires_at", "INTEGER");
ensureColumn("settings", "slack_access_token", "TEXT");
ensureColumn("settings", "slack_team_id", "TEXT NOT NULL DEFAULT ''");
ensureColumn("settings", "slack_team_name", "TEXT NOT NULL DEFAULT ''");
ensureColumn("settings", "slack_channel_id", "TEXT");
ensureColumn("settings", "slack_channel_name", "TEXT NOT NULL DEFAULT ''");
ensureColumn("settings", "slack_setup_state_hash", "TEXT");
ensureColumn("settings", "slack_setup_state_expires_at", "INTEGER");
db.exec(fs.readFileSync(path.join(ROOT_DIR, "migrations/0051_slack_finding_actions.sql"), "utf8"));
db.exec(fs.readFileSync(path.join(ROOT_DIR, "migrations/0072_slack_retests.sql"), "utf8"));
db.exec(fs.readFileSync(path.join(ROOT_DIR, "migrations/0074_preflight_receipts.sql"), "utf8"));
db.exec(fs.readFileSync(path.join(ROOT_DIR, "migrations/0076_preflight_drift.sql"), "utf8"));
db.exec(fs.readFileSync(path.join(ROOT_DIR, "migrations/0056_merge_risk_settings.sql"), "utf8"));
db.exec(fs.readFileSync(path.join(ROOT_DIR, "migrations/0057_merge_risk_heads.sql"), "utf8"));
db.exec(fs.readFileSync(path.join(ROOT_DIR, "migrations/0070_merge_risk_finalized.sql"), "utf8"));
// migrations/0058_merge_risk_ai_review_settings.sql, re-runnable.
ensureColumn("merge_risk_settings", "ai_review", "TEXT CHECK (ai_review IS NULL OR json_valid(ai_review))");
db.exec(fs.readFileSync(path.join(ROOT_DIR, "migrations/0059_ai_reviews.sql"), "utf8"));
db.exec(fs.readFileSync(path.join(ROOT_DIR, "migrations/0060_ai_review_claims.sql"), "utf8"));
// migrations/0061_ai_review_risk.sql, re-runnable.
ensureColumn("ai_reviews", "risk", "INTEGER CHECK (risk IS NULL OR (risk BETWEEN 0 AND 100))");
ensureColumn("ai_reviews", "risk_reason", "TEXT");
// migrations/0071_ai_review_signals.sql, re-runnable.
ensureColumn("ai_reviews", "signals_json", "TEXT CHECK (signals_json IS NULL OR json_valid(signals_json))");
db.prepare(`UPDATE repro_runs
  SET validation_purpose = 'submission', validation_expected_outcome = 'reproduced'
  WHERE validation_attempt IS NOT NULL AND validation_purpose IS NULL`).run();
db.prepare(`UPDATE findings
  SET last_repro_run_id = (
    SELECT candidate.id
    FROM repro_runs candidate
    WHERE candidate.finding_id = findings.id
      AND (
        candidate.validation_purpose IS NULL
        OR candidate.validation_purpose != 'replacement'
        OR (
          candidate.repro_script_artifact_id = findings.active_repro_script_artifact_id
          AND candidate.outcome IN ('reproduced', 'not_reproduced')
        )
      )
    ORDER BY candidate.rowid DESC
    LIMIT 1
  )
  WHERE last_repro_run_id IN (
    SELECT id FROM repro_runs WHERE validation_purpose = 'replacement'
  )`).run();
db.prepare(`UPDATE findings
  SET active_repro_script_artifact_id = (
    SELECT a.id FROM artifacts a
    WHERE a.finding_id = findings.id AND a.kind = 'repro_script'
    ORDER BY a.created_at DESC, a.id DESC LIMIT 1
  )
  WHERE active_repro_script_artifact_id IS NULL
    AND repro_validation_status IN ('not_required', 'passed')
    AND EXISTS (SELECT 1 FROM artifacts a
      WHERE a.finding_id = findings.id AND a.kind = 'repro_script')`).run();
db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS repro_runs_pending_replacement_idx
  ON repro_runs(finding_id)
  WHERE validation_purpose = 'replacement' AND finished_at IS NULL`);
db.prepare("INSERT OR IGNORE INTO settings (id) VALUES (1)").run();
const hasUnnumberedFindings = db.prepare(
  "SELECT 1 FROM findings WHERE public_number IS NULL LIMIT 1"
).get();
if (hasUnnumberedFindings) {
  db.exec(`WITH unnumbered AS (
      SELECT id,
        ROW_NUMBER() OVER (ORDER BY created_at, id) +
          (SELECT COALESCE(MAX(public_number), 0) FROM findings) AS public_number
      FROM findings
      WHERE public_number IS NULL
    )
    UPDATE findings
    SET public_number = (
      SELECT unnumbered.public_number
      FROM unnumbered
      WHERE unnumbered.id = findings.id
    )
    WHERE public_number IS NULL`);
}
db.exec("CREATE UNIQUE INDEX IF NOT EXISTS findings_public_number_idx ON findings(public_number)");
db.prepare(`UPDATE settings
  SET next_finding_number = MAX(
    next_finding_number,
    COALESCE((SELECT MAX(public_number) + 1 FROM findings), 1)
  )
  WHERE id = 1
    AND next_finding_number < COALESCE((SELECT MAX(public_number) + 1 FROM findings), 1)`).run();
db.exec(`CREATE TRIGGER IF NOT EXISTS findings_assign_public_number
  AFTER INSERT ON findings
  WHEN NEW.public_number IS NULL
  BEGIN
    UPDATE findings
    SET public_number = (SELECT next_finding_number FROM settings WHERE id = 1)
    WHERE id = NEW.id;

    UPDATE settings
    SET next_finding_number = next_finding_number + 1
    WHERE id = 1;
  END`);
db.prepare("UPDATE settings SET github_token = NULL WHERE github_token IS NOT NULL").run();
db.prepare(
  `UPDATE auth_profiles
   SET status = 'invalid', error = 'Authentication was interrupted by a server restart.', updated_at = ?
   WHERE status = 'authenticating'`
).run(nowIso());
for (const filename of [DB_PATH, `${DB_PATH}-shm`, `${DB_PATH}-wal`]) {
  if (fs.existsSync(filename)) fs.chmodSync(filename, 0o600);
}

function asAuthProfile(row: Record<string, unknown>): AuthProfile {
  return {
    id: String(row.id),
    name: String(row.name),
    loginUrl: String(row.login_url),
    verifyUrl: String(row.verify_url),
    status: String(row.status) as AuthProfileStatus,
    automaticReauthConfigured: false,
    automaticReauthOrigins: [],
    automaticReauthBlockedUntil: null,
    previewOriginPatterns: [],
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
    storagePath: String(row.storage_path),
    createdAt: String(row.created_at),
    url: `/api/artifacts/${id}`
  };
}

function asReproRun(row: Record<string, unknown>): ReproRun {
  const runnerStatus = row.finished_at
    ? "finished"
    : ["queued", "starting", "running"].includes(String(row.runner_status))
      ? String(row.runner_status) as ReproRunStatus
      : "running";
  return {
    id: String(row.id),
    findingId: String(row.finding_id),
    queuedAt: String(row.queued_at || row.started_at),
    startedAt: row.runner_started_at ? String(row.runner_started_at) : null,
    finishedAt: row.finished_at ? String(row.finished_at) : null,
    outcome: row.outcome ? (String(row.outcome) as ReproOutcome) : null,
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

function logIngestionEvent(input: {
  outcome: IngestionOutcome;
  agentName?: string | null;
  sourceRunId?: string | null;
  findingId?: string | null;
  error?: string | null;
  details?: string[];
  metadataTitle?: string | null;
  metadataFields?: string[];
  artifactCount?: number;
}) {
  db.prepare(
    `INSERT INTO ingestion_events
      (id, created_at, outcome, agent_name, source_run_id, finding_id, error, details,
       metadata_title, metadata_fields, artifact_count)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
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
  );
}

function tryLogIngestionEvent(input: Parameters<typeof logIngestionEvent>[0]) {
  try {
    logIngestionEvent(input);
  } catch (error) {
    console.error("Failed to log ingestion event", error);
  }
}

function getFinding(id: string) {
  const publicNumber = parseFindingPublicNumber(id);
  const row = publicNumber === null
    ? db.prepare("SELECT * FROM findings WHERE id = ?").get(id)
    : db.prepare("SELECT * FROM findings WHERE public_number = ?").get(publicNumber) as Record<string, unknown> | undefined;
  return row ? asFinding(row) : null;
}

function requireFinding(id: string) {
  const finding = getFinding(id);
  if (!finding) throw new HttpError(404, "Finding not found.");
  return finding;
}

function getFindingActivity(findingId: string) {
  return (db.prepare(
    "SELECT * FROM finding_activity WHERE finding_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 200"
  ).all(findingId) as Record<string, unknown>[]).map(asFindingActivity);
}

function insertFindingActivity(input: FindingActivityInput) {
  db.prepare(`INSERT INTO finding_activity
    (id, finding_id, kind, actor_type, actor_id, actor_name, from_value, to_value, body, dedupe_key, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(...findingActivityValues(input));
}

function validAssigneeEmail(value: unknown) {
  const email = parseFindingAssigneeEmail(value);
  if (!email) return null;
  const member = db.prepare(
    "SELECT role FROM tenant_memberships WHERE email = ? COLLATE NOCASE"
  ).get(email) as { role?: string } | undefined;
  return requireAssignableMember(email, member?.role);
}

function findingPublicUrl(req: express.Request, publicNumber: number) {
  const base = PUBLIC_URL || `${req.protocol}://${req.get("host")}`;
  return `${base}${findingPath(publicNumber)}`;
}

function slackRedirectUri(req: express.Request) {
  const base = PUBLIC_URL || `${req.protocol}://${req.get("host")}`;
  return `${base}/api/integrations/slack/callback`;
}

function linearRedirectUri(req: express.Request) {
  const base = PUBLIC_URL || `${req.protocol}://${req.get("host")}`;
  return `${base}/api/integrations/linear/callback`;
}

function hashSlackState(state: string) {
  return crypto.createHash("sha256").update(state).digest("base64url");
}

const responseAttribution = (res: express.Response) => {
  const identity = res.locals.bugsprayIdentity as { email?: string; name?: string | null } | undefined;
  return identityDisplayName(identity);
};

async function tryNotifySlackFinding(
  findingId: string,
  finding: Pick<Finding, "title" | "severity" | "agentName" | "url" | "notifySlack">,
  bugsprayUrl: string,
  notificationKind: SlackFindingNotificationKind = "new"
) {
  if (finding.notifySlack === false) return;
  try {
    await notifySlackFinding(findingId, finding, bugsprayUrl, notificationKind);
  } catch (error) {
    const message = error instanceof Error ? error.message : error;
    console.error(`Could not notify Slack for finding ${findingId}:`, message);
  }
}

/** Reposts an existing finding on request; an explicit send overrides the agent's notifySlack opt-out. */
async function sendFindingToSlack(id: string, publicUrl: (publicNumber: number) => string) {
  const finding = getFinding(id);
  if (!finding || finding.archivedAt) throw new HttpError(404, "Finding not found.");
  await notifySlackFinding(finding.id, finding, publicUrl(finding.publicNumber));
}

/** Posts the finding card to the configured channel and throws when Slack is unavailable or rejects it. */
async function notifySlackFinding(
  findingId: string,
  finding: Pick<Finding, "title" | "severity" | "agentName" | "url">,
  bugsprayUrl: string,
  notificationKind: SlackFindingNotificationKind = "new"
) {
  const row = db.prepare(
    "SELECT slack_access_token, slack_channel_id FROM settings WHERE id = 1"
  ).get() as Record<string, unknown>;
  const accessToken = String(row.slack_access_token || "");
  const channelId = String(row.slack_channel_id || "");
  if (!accessToken || !channelId) throw new HttpError(409, "Connect Slack and choose a channel in Settings first.");
  const videoRow = db.prepare(
    `SELECT a.*, r.summary AS repro_summary FROM artifacts a
     LEFT JOIN repro_runs r ON r.id = a.repro_run_id
     WHERE a.kind = 'video' AND a.size_bytes > 0 AND (a.finding_id = ? OR r.finding_id = ?)
     ORDER BY a.created_at DESC LIMIT 1`
  ).get(findingId, findingId) as Record<string, unknown> | undefined;
  const video = videoRow ? asArtifact(videoRow) : null;
  const current = getFinding(findingId);
  await postFindingToSlack(
    SLACK_API_URL,
    accessToken,
    channelId,
    current || finding,
    bugsprayUrl,
    video
      ? {
          filename: video.filename,
          sizeBytes: video.sizeBytes,
          mimeType: video.mimeType,
          reproSummary: String(videoRow?.repro_summary || ""),
          body: () =>
            Readable.toWeb(fs.createReadStream(resolveStoragePath(video.storagePath))) as unknown as BodyInit
        }
      : undefined,
    notificationKind,
    current && process.env.BUGSPRAY_SLACK_SIGNING_SECRET ? {
      blocks: await slackActions.blocks(current), remember: ts => slackActions.remember(current, channelId, ts)
    } : undefined
  );
}

function parseLinearTokens(value: string): LinearOAuthTokens {
  let tokens: LinearOAuthTokens;
  try {
    tokens = JSON.parse(value) as LinearOAuthTokens;
  } catch {
    throw new Error("The stored Linear OAuth token is invalid.");
  }
  if (!tokens.accessToken || !tokens.refreshToken || !Number.isFinite(tokens.expiresAt)) {
    throw new Error("The stored Linear OAuth token is invalid.");
  }
  return tokens;
}

async function linearAccessToken() {
  const row = db.prepare("SELECT linear_oauth_tokens FROM settings WHERE id = 1").get() as Record<string, unknown>;
  if (!row.linear_oauth_tokens) throw new HttpError(409, "Connect Linear before selecting a team or creating an issue.");
  const tokens = parseLinearTokens(String(row.linear_oauth_tokens));
  if (tokens.expiresAt > Date.now() + 60_000) return tokens.accessToken;
  if (!LINEAR_CONFIG) throw new HttpError(409, "Restore the Linear OAuth deployment secrets before creating issues.");
  const refreshed = await refreshLinearTokens(LINEAR_CONFIG, tokens.refreshToken);
  db.prepare("UPDATE settings SET linear_oauth_tokens = ? WHERE id = 1").run(JSON.stringify(refreshed));
  return refreshed.accessToken;
}

async function createLinearIssue(
  finding: Finding,
  bugsprayUrl: string,
  createdBy?: string
): Promise<LinearIssueLink> {
  const row = db.prepare("SELECT linear_oauth_tokens, linear_team_id FROM settings WHERE id = 1").get() as Record<string, unknown>;
  const teamId = configuredLinearTeamId(row.linear_oauth_tokens, row.linear_team_id);
  if (!teamId) {
    throw badRequest("Linear is not configured. Connect Linear and select a team in Settings.");
  }
  const description = issueDescription(finding, bugsprayUrl, createdBy);
  return createLinearFindingIssue(LINEAR_API_URL, `Bearer ${await linearAccessToken()}`, {
    teamId, finding, description, createdBy
  });
}

async function syncLinearIssueAssignee(finding: Finding) {
  await updateLinearFindingAssignee(LINEAR_API_URL, async () => `Bearer ${await linearAccessToken()}`, finding);
}

async function reconcileLinearIssueAssignee(findingId: string) {
  const stable = await convergeLinearIssueAssignee(
    () => requireFinding(findingId),
    syncLinearIssueAssignee
  );
  if (!stable) throw new HttpError(409, "Finding assignment kept changing. Retry the assignment.");
}

async function syncLinearIssuePriority(finding: Finding) {
  await updateLinearFindingPriority(LINEAR_API_URL, async () => `Bearer ${await linearAccessToken()}`, finding);
}

async function reconcileLinearIssuePriority(findingId: string) {
  const stable = await convergeLinearIssuePriority(
    () => requireFinding(findingId),
    syncLinearIssuePriority
  );
  if (!stable) throw new HttpError(409, "Finding severity kept changing. Retry the severity update.");
}

async function syncLinearIssueStatus(finding: Finding) {
  return updateLinearFindingStatus(LINEAR_API_URL, async () => `Bearer ${await linearAccessToken()}`, finding);
}

async function reconcileLinearIssueStatus(findingId: string) {
  const stable = await convergeLinearIssueStatus(
    () => requireFinding(findingId),
    syncLinearIssueStatus
  );
  if (!stable) throw new HttpError(409, "Finding status kept changing. Retry the status update.");
}

function localGitHubIssueTarget(required = true) {
  const row = db.prepare(
    "SELECT github_installation_id, github_repository_id, github_repository FROM settings WHERE id = 1"
  ).get() as Record<string, unknown>;
  const target = githubRepositoryTarget(row);
  if (GITHUB_CONFIG && target) return target;
  if (!required) return null;
  throw badRequest("GitHub is not configured. Connect the GitHub App and select a repository in Settings.");
}

async function syncGitHubFindingIssue(finding: Finding) {
  if (!finding.githubIssueNumber) return;
  const target = localGitHubIssueTarget(false);
  if (!target) return;
  const { installationId, repository } = target;
  await updateGitHubIssueFromFinding(GITHUB_CONFIG!, installationId, repository, finding);
}

async function reconcileGitHubFindingIssue(findingId: string) {
  const stable = await convergeGitHubFindingIssue(
    () => requireFinding(findingId),
    syncGitHubFindingIssue
  );
  if (!stable) throw new HttpError(409, "Finding kept changing. Retry the GitHub issue update.");
}

function enqueueLinearIssueStatus(findingId: string, queuedAt = nowIso()) {
  enqueueIssueSync("linear_status_sync_queue", findingId, queuedAt);
}

function enqueueGitHubIssueSync(findingId: string, queuedAt = nowIso()) {
  enqueueIssueSync("github_issue_sync_queue", findingId, queuedAt);
}

function enqueueIssueSync(
  table: "linear_status_sync_queue" | "github_issue_sync_queue",
  findingId: string,
  queuedAt: string
) {
  db.prepare(`INSERT INTO ${table} (finding_id, queued_at)
    VALUES (?, ?)
    ON CONFLICT(finding_id) DO UPDATE SET queued_at = excluded.queued_at, revision = revision + 1`)
    .run(findingId, queuedAt);
}

const issueSyncDrains = new Map<string, Promise<void>>();
const issueSyncReschedules = new Set<string>();

function drainIssueSyncQueue(
  table: "linear_status_sync_queue" | "github_issue_sync_queue",
  provider: string,
  reconcile: (findingId: string) => Promise<void>
) {
  const active = issueSyncDrains.get(table);
  if (active) {
    issueSyncReschedules.add(table);
    return active;
  }
  const drain = (async () => {
    const queued = db.prepare(`SELECT finding_id, revision FROM ${table} ORDER BY queued_at`)
      .all() as Array<{ finding_id: string; revision: number }>;
    for (const item of queued) {
      try {
        await reconcile(item.finding_id);
        db.prepare(`DELETE FROM ${table} WHERE finding_id = ? AND revision = ?`)
          .run(item.finding_id, item.revision);
      } catch (error) {
        console.error(`Could not sync ${provider} for finding ${item.finding_id}:`,
          error instanceof Error ? error.message : error);
      }
    }
  })().finally(() => {
    issueSyncDrains.delete(table);
    if (issueSyncReschedules.delete(table)) void drainIssueSyncQueue(table, provider, reconcile);
  });
  issueSyncDrains.set(table, drain);
  return drain;
}

function scheduleLinearIssueStatusDrain() {
  scheduleIssueSyncDrain(
    drainIssueSyncQueue("linear_status_sync_queue", "Linear status", reconcileLinearIssueStatus)
  );
}

function scheduleGitHubIssueSyncDrain() {
  scheduleIssueSyncDrain(
    drainIssueSyncQueue("github_issue_sync_queue", "GitHub issue", reconcileGitHubFindingIssue)
  );
}

function scheduleIssueSyncDrain(drain: Promise<void>) {
  void drain.catch((error) => {
    console.error("Could not drain queued issue updates:", error instanceof Error ? error.message : error);
  });
}

async function recoverLinearIssueStatus(
  findingId: string,
  compensation?: LinearIssueStatusCompensation
) {
  if (compensation) {
    try {
      await restoreLinearIssueStatus(LINEAR_API_URL, `Bearer ${await linearAccessToken()}`, compensation);
    } catch (error) {
      console.error(`Could not restore Linear status for finding ${findingId}:`,
        error instanceof Error ? error.message : error);
    }
  }
  await reconcileLinearIssueStatus(findingId);
}

async function recoverLinearIssueChanges(
  findingId: string,
  assignment: boolean,
  priority: boolean,
  status: boolean,
  statusCompensation?: LinearIssueStatusCompensation,
  error?: unknown
) {
  await recoverSyncedLinearIssueChanges({
    assignment,
    priority,
    status,
    statusCompensation,
    error,
    recoverStatus: (compensation) => recoverLinearIssueStatus(findingId, compensation),
    reconcilePriority: () => reconcileLinearIssuePriority(findingId),
    reconcileAssignee: () => reconcileLinearIssueAssignee(findingId)
  });
}

async function createGitHubIssue(finding: Finding, bugsprayUrl: string): Promise<GitHubIssueLink> {
  const { installationId, repository } = localGitHubIssueTarget()!;
  const selectedRepository = { ...repository, private: false };
  const body = issueDescription(finding, bugsprayUrl);
  return createGitHubAppIssue(GITHUB_CONFIG!, installationId, selectedRepository, finding.title, body);
}

async function createAndLinkLinearIssue(finding: Finding, bugsprayUrl: string, createdBy?: string) {
  const issue = await createLinearIssue(finding, bugsprayUrl, createdBy);
  db.prepare(
    `UPDATE findings
     SET linear_issue_id = ?, linear_issue_identifier = ?, linear_issue_url = ?, updated_at = ?
     WHERE id = ?`
  ).run(issue.id, issue.identifier, issue.url, nowIso(), finding.id);
  const linkedFinding = requireFinding(finding.id);
  if (linkedFinding.assigneeEmail !== finding.assigneeEmail) {
    await reconcileLinearIssueAssignee(finding.id);
  }
  if (linkedFinding.severity !== finding.severity) await reconcileLinearIssuePriority(finding.id);
  await reconcileLinearIssueStatus(finding.id);
  return issue;
}

async function createAndLinkGitHubIssue(finding: Finding, bugsprayUrl: string) {
  const issue = await createGitHubIssue(finding, bugsprayUrl);
  db.prepare(
    `UPDATE findings
     SET github_issue_number = ?, github_issue_url = ?, updated_at = ?
     WHERE id = ?`
  ).run(issue.number, issue.url, nowIso(), finding.id);
  await reconcileGitHubFindingIssue(finding.id);
  return issue;
}

async function tryCreateAutomaticIssues(finding: Finding, bugsprayUrl: string) {
  await runAutomaticIssueWorkflow({
    findingId: finding.id,
    loadSettings: getSettings,
    createLinearIssue: () => createAndLinkLinearIssue(finding, bugsprayUrl),
    createGitHubIssue: () => createAndLinkGitHubIssue(finding, bugsprayUrl)
  });
}

function getSettings(): Settings {
  const row = db.prepare("SELECT * FROM settings WHERE id = 1").get() as Record<string, unknown>;
  return settingsFromRow(row, {
    mcpActivityAvailable: isMcpActivityDeployment(PUBLIC_URL),
    mcpOauthAvailable: HOSTED_MCP_SETUP_AVAILABLE,
    reproExecutionAvailable: REPRO_EXECUTION_AVAILABLE,
    localAuthBrowserAvailable: LOCAL_AUTH_BROWSER_AVAILABLE,
    automaticReauthAvailable: false,
    linearAppAvailable: Boolean(LINEAR_CONFIG),
    githubAppAvailable: Boolean(GITHUB_CONFIG),
    slackAppAvailable: Boolean(SLACK_CONFIG)
  });
}

function getAuthProfile(id: string) {
  const row = db.prepare(
    `SELECT auth_profiles.*,
       (SELECT COUNT(*) FROM findings
        WHERE auth_profile_id = auth_profiles.id AND archived_at IS NULL) AS active_finding_count
     FROM auth_profiles
     WHERE id = ?`
  ).get(id) as
    | Record<string, unknown>
    | undefined;
  return row ? asAuthProfile(row) : null;
}

function validateAuthSelection(requiresAuth: boolean, authProfileId: string | null) {
  if (!requiresAuth && authProfileId) throw badRequest("authProfileId requires authentication.");
  if (requiresAuth && !authProfileId) throw badRequest("authProfileId is required when authentication is required.");
  if (!authProfileId) return;
  const profile = getAuthProfile(authProfileId);
  if (!profile) {
    throw badRequest("authProfileId does not identify a configured authentication profile.");
  }
  if (profile.status !== "ready") throw badRequest("authProfileId must identify a ready authentication profile.");
}

function listAuthProfiles() {
  return (db.prepare(
    `SELECT auth_profiles.*,
       (SELECT COUNT(*) FROM findings
        WHERE auth_profile_id = auth_profiles.id AND archived_at IS NULL) AS active_finding_count
     FROM auth_profiles
     ORDER BY name COLLATE NOCASE`
  ).all() as Record<string, unknown>[])
    .map(asAuthProfile);
}

function authStatePath(id: string) {
  return path.join(AUTH_PROFILE_DIR, `${id}.json`);
}

function setAuthProfileStatus(
  id: string,
  status: AuthProfileStatus,
  error: string | null,
  lastValidatedAt: string | null = null
) {
  db.prepare(
    `UPDATE auth_profiles
     SET status = ?, error = ?, last_validated_at = ?, updated_at = ?
     WHERE id = ?`
  ).run(status, error, lastValidatedAt, nowIso(), id);
}

function requiredHttpUrl(value: unknown, field: string) {
  if (typeof value !== "string" || !value.trim()) throw badRequest(`${field} is required.`);
  const trimmed = value.trim();
  if (!URL.canParse(trimmed)) {
    throw badRequest(`${field} must be an absolute http or https URL.`);
  }
  const url = new URL(trimmed);
  if (!["http:", "https:"].includes(url.protocol)) throw badRequest(`${field} must be an absolute http or https URL.`);
  if (url.username || url.password) throw badRequest(`${field} must not include credentials.`);
  return trimmed;
}

function chromiumExecutablePath() {
  return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ||
    ["/usr/bin/google-chrome-stable", "/usr/bin/google-chrome", "/snap/bin/chromium"]
      .find((candidate) => fs.existsSync(candidate));
}

function isLoginUrl(currentUrl: string, profile: AuthProfile) {
  const current = new URL(currentUrl);
  const login = new URL(profile.loginUrl);
  const verify = new URL(profile.verifyUrl);
  if (current.origin !== verify.origin) return true;
  const loginPath = login.pathname.replace(/\/+$/, "") || "/";
  return current.origin === login.origin &&
    (current.pathname === loginPath || (loginPath !== "/" && current.pathname.startsWith(`${loginPath}/`)));
}

async function inspectAuthState(profile: AuthProfile, statePath = authStatePath(profile.id)) {
  if (!fs.existsSync(statePath)) {
    return { status: "not_authenticated" as const, error: "Authenticate this profile before using it." };
  }
  fs.chmodSync(statePath, 0o600);
  let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;
  try {
    browser = await chromium.launch({
      headless: true,
      executablePath: chromiumExecutablePath()
    });
    const context = await browser.newContext({ storageState: statePath });
    const page = await context.newPage();
    const response = await page.goto(profile.verifyUrl, { waitUntil: "domcontentloaded", timeout: AUTH_VERIFY_TIMEOUT_MS });
    // ponytail: URL redirects are the readiness contract; add an app-specific marker only when a target does not redirect on logout.
    await page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => {});
    if (isLoginUrl(page.url(), profile)) {
      return { status: "expired" as const, error: "The saved session redirected to the login flow." };
    }
    if (response && !response.ok()) {
      return { status: "invalid" as const, error: `The verification URL returned HTTP ${response.status()}.` };
    }
    return { status: "ready" as const, error: null };
  } catch (error) {
    const message = (error instanceof Error ? error.message : String(error))
      .replaceAll(DATA_DIR, "[data]")
      .replaceAll(ROOT_DIR, "[bugspray]");
    return { status: "invalid" as const, error: `Could not verify the saved session: ${message}` };
  } finally {
    await browser?.close().catch(() => {});
  }
}

async function validateAuthProfile(profile: AuthProfile) {
  const result = await inspectAuthState(profile);
  const validatedAt = result.status === "ready" || result.status === "expired" ? nowIso() : null;
  setAuthProfileStatus(profile.id, result.status, result.error, validatedAt);
  return getAuthProfile(profile.id)!;
}

async function installAuthState(profile: AuthProfile, value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw badRequest("storageState must be a Playwright storage state object.");
  }
  const state = value as Record<string, unknown>;
  if (!Array.isArray(state.cookies) || !Array.isArray(state.origins)) {
    throw badRequest("storageState must include cookies and origins arrays.");
  }

  const statePath = authStatePath(profile.id);
  const temporaryPath = path.join(AUTH_PROFILE_DIR, `.${profile.id}-${crypto.randomUUID()}.json`);
  const hadPreviousState = fs.existsSync(statePath);
  try {
    fs.writeFileSync(temporaryPath, JSON.stringify(state), { flag: "wx", mode: 0o600 });
    const result = await inspectAuthState(profile, temporaryPath);
    if (result.status !== "ready") {
      if (!hadPreviousState) setAuthProfileStatus(profile.id, result.status, result.error);
      throw new HttpError(422, result.error || "The uploaded session could not be validated.");
    }
    await fsp.rename(temporaryPath, statePath);
    fs.chmodSync(statePath, 0o600);
    setAuthProfileStatus(profile.id, "ready", null, nowIso());
    return getAuthProfile(profile.id)!;
  } finally {
    await fsp.rm(temporaryPath, { force: true });
  }
}

function startAuthProfileAuthentication(profile: AuthProfile) {
  if (!LOCAL_AUTH_BROWSER_AVAILABLE) {
    throw new HttpError(409, "This deployment cannot open a local browser. Authenticate the profile through the bugspray MCP server instead.");
  }
  if (authProcesses.has(profile.id)) throw new HttpError(409, "Authentication is already in progress.");
  const statePath = authStatePath(profile.id);
  const temporaryPath = path.join(AUTH_PROFILE_DIR, `.${profile.id}-${crypto.randomUUID()}.json`);
  const args = ["exec", "playwright", "open"];
  if (chromiumExecutablePath()?.includes("google-chrome")) args.push("--channel", "chrome");
  if (fs.existsSync(statePath)) {
    fs.chmodSync(statePath, 0o600);
    args.push("--load-storage", statePath);
  }
  args.push("--save-storage", temporaryPath, profile.loginUrl);
  fs.writeFileSync(temporaryPath, "", { mode: 0o600 });
  setAuthProfileStatus(profile.id, "authenticating", null);

  const child = spawn("pnpm", args, {
    cwd: ROOT_DIR,
    env: process.env,
    stdio: "ignore"
  });
  authProcesses.set(profile.id, child);
  let settled = false;
  const finish = async (exitCode: number | null, launchError?: Error) => {
    if (settled) return;
    settled = true;
    try {
      const latest = getAuthProfile(profile.id);
      if (!latest) return;
      if (launchError || exitCode !== 0 || !fs.existsSync(temporaryPath)) {
        setAuthProfileStatus(
          profile.id,
          "invalid",
          launchError ? "Could not open the authentication browser." : "Authentication closed before a session was saved."
        );
        return;
      }
      fs.chmodSync(temporaryPath, 0o600);
      const result = await inspectAuthState(latest, temporaryPath);
      if (result.status !== "ready") {
        setAuthProfileStatus(
          profile.id,
          result.status,
          result.error,
          result.status === "expired" ? nowIso() : null
        );
        return;
      }
      await fsp.rename(temporaryPath, statePath);
      fs.chmodSync(statePath, 0o600);
      setAuthProfileStatus(profile.id, "ready", null, nowIso());
    } catch {
      setAuthProfileStatus(profile.id, "invalid", "Could not save the authenticated browser session.");
    } finally {
      await fsp.rm(temporaryPath, { force: true }).catch(() => {
        setAuthProfileStatus(profile.id, "invalid", "Could not remove the temporary authentication state.");
      });
      authProcesses.delete(profile.id);
    }
  };
  child.once("error", (error) => void finish(null, error));
  child.once("close", (code) => void finish(code));
}

function sanitizeFilename(filename: string) {
  const base = path.basename(filename).replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^\.+/, "");
  return base || "artifact";
}

function uniquePath(dir: string, filename: string) {
  const parsed = path.parse(filename);
  let candidate = filename;
  let index = 2;
  while (fs.existsSync(path.join(dir, candidate))) {
    candidate = `${parsed.name}-${index}${parsed.ext}`;
    index += 1;
  }
  return path.join(dir, candidate);
}

function toStoragePath(filePath: string) {
  return path.relative(ROOT_DIR, filePath).split(path.sep).join("/");
}

function resolveStoragePath(storagePath: string) {
  const fullPath = path.resolve(ROOT_DIR, storagePath);
  const dataRoot = path.resolve(DATA_DIR);
  if (fullPath !== dataRoot && !fullPath.startsWith(`${dataRoot}${path.sep}`)) {
    throw new Error("Artifact path is outside data directory.");
  }
  return fullPath;
}

function validateUploadedFile(field: string, file: Express.Multer.File) {
  const rule = uploadRules[field];
  if (!rule) throw badRequest(`Unsupported upload field: ${field}`);
  if (file.size > rule.maxBytes) throw badRequest(`${field} exceeds its size limit.`);
  const ext = path.extname(file.originalname).toLowerCase();
  const mimeAllowed = !rule.mimes || rule.mimes.includes(file.mimetype);
  const extAllowed = !rule.extensions || rule.extensions.includes(ext);
  if (rule.mimes && rule.extensions && !mimeAllowed && !extAllowed) {
    throw badRequest(`${field} must use one of: ${[...rule.mimes, ...rule.extensions].join(", ")}`);
  }
  if (rule.mimes && !rule.extensions && !mimeAllowed) {
    throw badRequest(`${field} has unsupported type: ${file.mimetype || "unknown"}`);
  }
  if (rule.extensions && !rule.mimes && !extAllowed) {
    throw badRequest(`${field} must use one of: ${rule.extensions.join(", ")}`);
  }
}

function artifactMimeType(rule: (typeof uploadRules)[string], file: Express.Multer.File) {
  if (file.mimetype && file.mimetype !== "application/octet-stream") return file.mimetype;
  const ext = path.extname(file.originalname).toLowerCase();
  if (rule.kind === "video" && ext === ".webm") return "video/webm";
  if (rule.kind === "video" && ext === ".mp4") return "video/mp4";
  return file.mimetype || null;
}

function insertArtifact(input: {
  findingId?: string | null;
  reproRunId?: string | null;
  kind: ArtifactKind;
  filename: string;
  mimeType?: string | null;
  sizeBytes: number;
  storagePath: string;
}) {
  const id = makeId("artifact");
  const createdAt = nowIso();
  db.prepare(
    `INSERT INTO artifacts
      (id, finding_id, repro_run_id, kind, filename, mime_type, size_bytes, storage_path, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    input.findingId || null,
    input.reproRunId || null,
    input.kind,
    input.filename,
    input.mimeType || null,
    input.sizeBytes,
    input.storagePath,
    createdAt
  );
  return id;
}

async function insertDownloadVideoArtifact(findingId: string, sourcePath: string) {
  const parsed = path.parse(sourcePath);
  const targetPath = uniquePath(parsed.dir, `${parsed.name}.mp4`);
  try {
    await execFileAsync(
      "ffmpeg",
      [
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        sourcePath,
        "-map",
        "0:v:0",
        "-map",
        "0:a?",
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-crf",
        "23",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        "-b:a",
        "128k",
        "-movflags",
        "+faststart",
        targetPath
      ],
      { timeout: VIDEO_TRANSCODE_TIMEOUT_MS, maxBuffer: 1024 * 1024 }
    );
    const stat = fs.statSync(targetPath);
    if (stat.size === 0) throw new Error("ffmpeg created an empty MP4 video.");
    return insertArtifact({
      findingId,
      kind: "download_video",
      filename: path.basename(targetPath),
      mimeType: "video/mp4",
      sizeBytes: stat.size,
      storagePath: toStoragePath(targetPath)
    });
  } catch (error) {
    fs.rmSync(targetPath, { force: true });
    console.warn("Failed to create MP4 download artifact", error);
    return null;
  }
}

function listArtifacts(where: string, params: SQLInputValue[] = []) {
  return (
    db
      .prepare(`SELECT * FROM artifacts WHERE ${where} ORDER BY created_at ASC`)
      .all(...params) as Record<string, unknown>[]
  ).map(asArtifact);
}

function cleanupUploads(files: Record<string, Express.Multer.File[]> | undefined) {
  if (!files) return;
  for (const fileList of Object.values(files)) {
    for (const file of fileList) {
      fs.rmSync(file.path, { force: true });
    }
  }
}

function countUploadedFiles(files: Record<string, Express.Multer.File[]> | undefined) {
  return Object.values(files || {}).reduce((total, fileList) => total + fileList.length, 0);
}

function metadataHint(raw: unknown) {
  if (typeof raw !== "string") return { fields: [] as string[], title: null, agentName: null, sourceRunId: null };
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { fields: [] as string[], title: null, agentName: null, sourceRunId: null };
    }
    const metadata = parsed as Record<string, unknown>;
    return {
      fields: Object.keys(metadata),
      title: typeof metadata.title === "string" && metadata.title.trim() ? metadata.title.trim() : null,
      agentName: typeof metadata.agentName === "string" && metadata.agentName.trim() ? metadata.agentName.trim() : null,
      sourceRunId:
        typeof metadata.sourceRunId === "string" && metadata.sourceRunId.trim() ? metadata.sourceRunId.trim() : null
    };
  } catch {
    return { fields: [] as string[], title: null, agentName: null, sourceRunId: null };
  }
}

function classifyIngestionError(error: unknown): IngestionOutcome {
  const status = (error as { status?: number }).status;
  const message = error instanceof Error ? error.message : String(error);
  const details = (error as { details?: string[] }).details || [];
  if (
    status === 400 &&
    (message.startsWith("metadata ") ||
      message.includes("finding schema") ||
      details.some((detail) => detail.startsWith("metadata.")))
  ) {
    return "schema_error";
  }
  if (status === 400) return "upload_error";
  return "server_error";
}

function readJsonArtifact<T>(artifact: Artifact): T[] {
  try {
    const raw = fs.readFileSync(resolveStoragePath(artifact.storagePath), "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) return parsed as T[];
    if (parsed && typeof parsed === "object" && Array.isArray((parsed as { entries?: unknown }).entries)) {
      return (parsed as { entries: T[] }).entries;
    }
    return [parsed as T];
  } catch {
    return [];
  }
}

function getReproRuns(findingId: string) {
  return (
    db
      .prepare("SELECT * FROM repro_runs WHERE finding_id = ? ORDER BY queued_at DESC, rowid DESC")
      .all(findingId) as Record<string, unknown>[]
  ).map((row) => {
    const run = asReproRun(row);
    run.artifacts = listArtifacts("repro_run_id = ?", [run.id]);
    const timingArtifact = run.artifacts.find((artifact) => artifact.kind === "repro_step_timing");
    if (timingArtifact) {
      run.reproStepTimings = parseReproStepTimingArtifact(readJsonArtifact<unknown>(timingArtifact)[0]);
    }
    return run;
  });
}

const upload = multer({
  storage: multer.diskStorage({
    destination: TMP_DIR,
    filename: (_req, _file, cb) => cb(null, crypto.randomUUID())
  }),
  limits: {
    fileSize: 500 * 1024 * 1024,
    files: 30
  }
});

const app = express();
app.disable("x-powered-by");
if (IS_PRODUCTION) app.set("trust proxy", 1);
app.use((_req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  if (IS_PRODUCTION) {
    res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; base-uri 'self'; connect-src 'self'; font-src 'self'; form-action 'self'; frame-ancestors 'none'; img-src 'self' data: blob:; media-src 'self' blob:; object-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'"
    );
  }
  next();
});

const accessControl = createAccessControl({
  enabled: ACCESS_CONTROL_ENABLED,
  adminPassword: ADMIN_PASSWORD,
  apiToken: API_TOKEN,
  publicOrigin: PUBLIC_URL,
  secureCookie: IS_PRODUCTION
});

app.use(createLocalBoundary({
  host: HOST, port: PORT, publicOrigin: PUBLIC_URL,
  hasServiceCredential: accessControl.hasServiceCredential
}));

app.post("/api/suite-plans", accessControl.requireApiAccess, suitePlanJsonParser);

app.post(
  "/mcp",
  accessControl.requireServiceToken,
  requireMcpOrigin,
  express.json({ limit: "40mb", type: ["application/json", "application/*+json"] }),
  async (req, res) => {
    const protocolError = unsupportedMcpProtocolError(req.get("mcp-protocol-version"), req.body);
    if (protocolError) return res.status(400).json(protocolError);
    const server = createBugsprayMcpServer({
      apiBaseUrl: `http://127.0.0.1:${PORT}`,
      apiToken: API_TOKEN,
      artifactMode: "inline",
      localAuthentication: false,
      publicBaseUrl: PUBLIC_URL || `${req.protocol}://${req.get("host")}`,
      activityActor: res.locals.bugsprayServiceToken
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => {
      void Promise.allSettled([transport.close(), server.close()]);
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      console.error("Could not handle MCP request:", error instanceof Error ? error.message : error);
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: "2.0",
          error: { code: -32603, message: "Internal server error" },
          id: null
        });
      }
    }
  }
);

app.get("/mcp/artifacts/:id", accessControl.requireApiAccess, sendArtifact);

app.all("/mcp", accessControl.requireServiceToken, (_req, res) => {
  res.setHeader("Allow", "POST");
  res.status(405).json({
    jsonrpc: "2.0",
    error: { code: -32000, message: "Method not allowed." },
    id: null
  });
});

registerLocalInventoryWebhook(app, candidateInventoryImports, process.env.BUGSPRAY_GITHUB_WEBHOOK_SECRET);
const slackActions = createSlackFindingActions({
  store: createSqliteCatalogStore(db), apiUrl: SLACK_API_URL, publicUrl: PUBLIC_URL || `http://localhost:${PORT}`,
  fixAgent: readFixAgentConfig({ BUGSPRAY_FIX_AGENT: process.env.BUGSPRAY_FIX_AGENT,
    BUGSPRAY_CURSOR_API_KEY: process.env.BUGSPRAY_CURSOR_API_KEY, BUGSPRAY_FIX_REPOSITORY: process.env.BUGSPRAY_FIX_REPOSITORY,
    BUGSPRAY_FIX_BASE_BRANCH: process.env.BUGSPRAY_FIX_BASE_BRANCH, CURSOR_API_URL: process.env.CURSOR_API_URL }),
  getFinding, updateFinding: updateLocalFinding,
  token: async () => String(db.prepare("SELECT slack_access_token FROM settings WHERE id=1").get()?.slack_access_token || ""),
  enqueue: async (id) => { setImmediate(() => void slackActions.process(id).catch(error => console.error("Slack action processing failed", error))); }
});
registerSlackRoutes(app, process.env.BUGSPRAY_SLACK_SIGNING_SECRET, slackActions, createSlackAgentRelay({
  store: createSqliteCatalogStore(db), apiUrl: SLACK_API_URL, eventsUrl: process.env.BUGSPRAY_SLACK_AGENT_EVENTS_URL,
  token: async () => String(db.prepare("SELECT slack_access_token FROM settings WHERE id=1").get()?.slack_access_token || "")
}));
const slackRetests = createSlackRetests({
  store: createSqliteCatalogStore(db), apiUrl: SLACK_API_URL, publicUrl: PUBLIC_URL || `http://localhost:${PORT}`,
  token: async () => String(db.prepare("SELECT slack_access_token FROM settings WHERE id=1").get()?.slack_access_token || ""),
  getFinding, startRepro: startLocalFindingRepro,
  getRun: id => { const row = db.prepare("SELECT * FROM repro_runs WHERE id=?").get(id); return row ? asReproRun(row) : null; },
  enqueue: async id => { setImmediate(() => void slackRetests.process(id).catch(error => console.error("Slack retest processing failed", error))); }
});
const slackReconciliation = setInterval(() => {
  void slackActions.reconcile().catch(error => console.error("Slack reconciliation failed", error));
  void slackRetests.reconcile().catch(error => console.error("Slack retest reconciliation failed", error));
}, 30_000);
slackReconciliation.unref();
app.post(["/api/product-workflows/:workflowId/videos", "/api/product-workflows/:workflowId/videos/:artifactId/replace"], accessControl.requireApiAccess, catalogVideoJsonParser);
app.put("/api/product-workflows/:workflowId/video-uploads/:uploadId/parts/:partNumber", accessControl.requireApiAccess, catalogVideoPartParser);
app.post(blueprintLargeBodyPaths, accessControl.requireApiAccess, blueprintCheckBodyParser);
registerApiMiddleware(app, "3mb");

app.post("/api/preflight/lookup", async (req, res) => {
  const result = await preflightLookup({
    workspaceId: process.env.BUGSPRAY_TENANT_ID || "local",
    audience: process.env.BUGSPRAY_PREFLIGHT_AUDIENCE,
    store: createSqliteSuiteRegistryStore(db),
    installation: async id => GITHUB_CONFIG ? {
      access: directRuleRepositoryAccess(GITHUB_CONFIG, id),
      head: (repo, number) => getGitHubPullRequestHead(GITHUB_CONFIG, id, repo, number)
    } : null
  }, req.get("authorization") || "", req.body);
  res.status(result.status).json(result.body);
});

function requireMcpOrigin(req: express.Request, res: express.Response, next: express.NextFunction) {
  const origin = req.header("origin");
  if (!origin) return next();
  const expected = PUBLIC_URL || `${req.protocol}://${req.get("host")}`;
  if (origin === expected) return next();
  return res.status(403).json({ error: "The request origin does not match this bugspray deployment." });
}

function requireIngestionToken(req: express.Request, res: express.Response, next: express.NextFunction) {
  if (!API_TOKEN) return next();
  if (req.header("authorization") === `Bearer ${API_TOKEN}`) return next();
  return res.status(401).json({ error: "Missing or invalid ingestion token." });
}

app.post("/api/mcp-activity", requireIngestionToken, (req, res, next) => {
  try {
    const activity = parseMcpActivity(req.body);
    const id = makeId("mcp");
    db.prepare(
      `INSERT INTO mcp_activity
        (id, tool_name, status, duration_ms, service_token_id, service_token_name, client_name, client_version,
         agent_name, source_run_id, finding_id, repro_run_id, discovery_session_id,
         script_sha256, validation_errors, validation_warnings, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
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
    );
    res.status(201).json({ id, received: true });
  } catch (error) {
    next(error);
  }
});

app.get("/api/health", (_req, res) => {
  try {
    db.prepare("SELECT 1").get();
    res.json({ ok: true });
  } catch {
    res.status(503).json({ ok: false });
  }
});

app.get("/api/session", accessControl.sessionStatus);
app.post("/api/session", accessControl.login);
app.delete("/api/session", accessControl.logout);
if (process.env.BUGSPRAY_UI_PREVIEW === "1") {
  const { createUiPreviewRouter } = await import("./ui-preview.js");
  app.use("/api", accessControl.requireApiAccess);
  app.use(createUiPreviewRouter(DATA_DIR, getSettings));
}
app.get("/api/integrations/github/callback", async (req, res, next) => {
  try {
    if (!GITHUB_CONFIG) throw new HttpError(409, "The GitHub App is not configured for this deployment.");
    const state = typeof req.query.state === "string" ? req.query.state : "";
    const installationId = Number(req.query.installation_id);
    if (!state || !Number.isSafeInteger(installationId) || installationId < 1) {
      throw badRequest("GitHub returned an invalid installation callback.");
    }
    const claimed = db.prepare(
      `UPDATE settings
       SET github_setup_state_hash = NULL, github_setup_state_expires_at = NULL
       WHERE id = 1 AND github_setup_state_hash = ? AND github_setup_state_expires_at >= ?`
    ).run(await hashGitHubState(state), Date.now());
    if (!claimed.changes) throw badRequest("The GitHub installation link expired or was already used.");
    const installation = await getGitHubInstallation(GITHUB_CONFIG, installationId);
    db.prepare(
      `UPDATE settings
       SET github_installation_id = ?, github_account = ?, github_repository_id = NULL, github_repository = '',
           auto_create_github_issues = 0
       WHERE id = 1`
    ).run(installation.id, installation.account);
    res.redirect(302, "/settings?github=connected");
  } catch (error) {
    next(error);
  }
});
app.get("/api/integrations/slack/callback", async (req, res, next) => {
  try {
    if (!SLACK_CONFIG) throw new HttpError(409, "The Slack app is not configured for this deployment.");
    if (typeof req.query.error === "string" && req.query.error) {
      throw badRequest(`Slack authorization failed: ${req.query.error}.`);
    }
    const state = typeof req.query.state === "string" ? req.query.state : "";
    const code = typeof req.query.code === "string" ? req.query.code : "";
    if (!state || !code) throw badRequest("Slack returned an invalid authorization callback.");
    const claimed = db.prepare(
      `UPDATE settings
       SET slack_setup_state_hash = NULL, slack_setup_state_expires_at = NULL
       WHERE id = 1 AND slack_setup_state_hash = ? AND slack_setup_state_expires_at >= ?`
    ).run(hashSlackState(state), Date.now());
    if (!claimed.changes) throw badRequest("The Slack connection link expired or was already used.");
    const connection = await exchangeSlackCode(SLACK_CONFIG, slackRedirectUri(req), code);
    db.prepare(
      `UPDATE settings
       SET slack_access_token = ?, slack_team_id = ?, slack_team_name = ?,
           slack_channel_id = NULL, slack_channel_name = ''
       WHERE id = 1`
    ).run(connection.accessToken, connection.teamId, connection.teamName);
    res.redirect(302, "/settings?slack=connected");
  } catch (error) {
    next(error);
  }
});
app.get("/api/integrations/linear/callback", async (req, res, next) => {
  try {
    if (!LINEAR_CONFIG) throw new HttpError(409, "The Linear OAuth app is not configured for this deployment.");
    if (typeof req.query.error === "string" && req.query.error) {
      throw badRequest(`Linear authorization failed: ${req.query.error}.`);
    }
    const state = typeof req.query.state === "string" ? req.query.state : "";
    const code = typeof req.query.code === "string" ? req.query.code : "";
    if (!state || !code) throw badRequest("Linear returned an invalid authorization callback.");
    const claimed = db.prepare(
      `UPDATE settings
       SET linear_setup_state_hash = NULL, linear_setup_state_expires_at = NULL
       WHERE id = 1 AND linear_setup_state_hash = ? AND linear_setup_state_expires_at >= ?`
    ).run(hashSlackState(state), Date.now());
    if (!claimed.changes) throw badRequest("The Linear connection link expired or was already used.");
    const connection = await exchangeLinearCode(LINEAR_CONFIG, linearRedirectUri(req), code);
    db.prepare(
      `UPDATE settings
       SET linear_oauth_tokens = ?, linear_workspace_id = ?, linear_workspace_name = ?, linear_app_user_id = ?,
           linear_team_id = '', linear_team_name = '', auto_create_linear_issues = 0
       WHERE id = 1`
    ).run(
      JSON.stringify(connection.tokens),
      connection.workspaceId,
      connection.workspaceName,
      connection.appUserId
    );
    res.redirect(302, "/settings?linear=connected");
  } catch (error) {
    next(error);
  }
});
app.use("/api", accessControl.requireApiAccess);

registerInventoryReadRoute(app, candidateInventoryImports);
const suitePlanningCoordinator = createSuitePlanningCoordinator({
  store: createSqliteSuiteRegistryStore(db), imports: candidateInventoryImports,
  catalog: createCatalog(createSqliteCatalogStore(db), { principal: "suite-planner", canWrite: false, baseUrl: PUBLIC_URL || `http://127.0.0.1:${PORT}` }),
  readPolicy: () => process.env.BUGSPRAY_SUITE_PLANNING_POLICY,
  provider: async installationId => GITHUB_CONFIG ? directSuiteEvidenceProvider(GITHUB_CONFIG, installationId) : null
});
registerSuitePlanningRoute(app, suitePlanningCoordinator);
const suitePlanRuntime = createSuitePlanRuntime({ store: createSqliteSuiteRegistryStore(db), configuration: suiteDiscovery.configuration, coordinator: suitePlanningCoordinator,
  inventoryProvider: suiteInventoryProvider,
  ci: async (scope, connection) => GITHUB_CONFIG && connection.repository.id === 341532874 && connection.repository.fullName.toLowerCase() === "synclyus/snc-spa"
    ? createRecordsPilotAdapters({ scope, actions: directRecordsActions(GITHUB_CONFIG, connection.installationId, connection.repository) }) : undefined
});
registerSuitePlanRoutes(app, suitePlanRuntime);
registerPrSuiteReportRoute(app, { store: createSqliteSuiteRegistryStore(db), imports: candidateInventoryImports, source: suitePlanReportSource(suitePlanRuntime) });
const catalogStore = createSqliteCatalogStore(db);
const catalogStorage = localCatalogVideoStorage(DATA_DIR);
registerCatalogRoutes(app, catalogStore, PUBLIC_URL, { videoStorage: catalogStorage, downloadKey: API_TOKEN || crypto.randomUUID() });
registerDesignRuleRoutes(app, catalogStore, { baseUrl: PUBLIC_URL, environment: () => process.env.BUGSPRAY_UI_REVIEW_PROJECTS,
  // Import, export and drift checks go through the Settings installation when the GitHub App is configured.
  access: () => {
    const installationId = Number((db.prepare("SELECT github_installation_id FROM settings WHERE id = 1").get() as Record<string, unknown> | undefined)?.github_installation_id);
    return GITHUB_CONFIG && Number.isSafeInteger(installationId) && installationId > 0 ? directRuleRepositoryAccess(GITHUB_CONFIG, installationId) : null;
  } });
// Blueprint images live beside finding artifacts. Local installs have no Workers AI, so Clef points come back unverified.
const blueprintDependencies = { assets: localBlueprintAssetStorage(DATA_DIR), evaluate: evaluateBlueprintCheck, judge: createClefBlueprintJudge(undefined),
  starter: { contentFor: starterContentFor, library: starterLibrary } };
registerBlueprintRoutes(app, catalogStore, { baseUrl: PUBLIC_URL, dependencies: () => blueprintDependencies });
const cleanCatalogVideos = () => cleanupCatalogVideos(catalogStore, catalogStorage).catch(error => console.error("Catalog upload cleanup failed", error));
void cleanCatalogVideos();
setInterval(() => void cleanCatalogVideos(), 5 * 60 * 1000).unref();
registerSuiteDiscoveryRoutes(app, suiteDiscovery);
registerMergeRiskSettingsRoutes(app, createMergeRiskSettings({ store: createSqliteSuiteRegistryStore(db),
  gatedRepositories: async () => {
    const row = db.prepare("SELECT github_repository FROM settings WHERE id = 1").get() as { github_repository?: string } | undefined;
    return row?.github_repository ? [row.github_repository] : [];
  }
}));

app.get("/api/auth-profiles", (_req, res) => {
  res.json({ authProfiles: listAuthProfiles() });
});

app.get("/api/auth-profiles/:id", (req, res) => {
  const profile = getAuthProfile(req.params.id);
  if (!profile) return res.status(404).json({ error: "Authentication profile not found." });
  res.json(profile);
});

app.post("/api/auth-profiles", (req, res, next) => {
  try {
    if (typeof req.body.name !== "string" || !req.body.name.trim()) throw badRequest("name is required.");
    const name = req.body.name.trim();
    if (name.length > 80) throw badRequest("name must be 80 characters or fewer.");
    if (/[\u0000-\u001f\u007f]/.test(name)) throw badRequest("name must not contain control characters.");
    if (db.prepare("SELECT 1 FROM auth_profiles WHERE name = ? COLLATE NOCASE").get(name)) {
      throw new HttpError(409, "An authentication profile with that name already exists.");
    }
    const id = makeId("auth");
    const timestamp = nowIso();
    db.prepare(
      `INSERT INTO auth_profiles
        (id, name, login_url, verify_url, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'not_authenticated', ?, ?)`
    ).run(
      id,
      name,
      requiredHttpUrl(req.body.loginUrl, "loginUrl"),
      requiredHttpUrl(req.body.verifyUrl, "verifyUrl"),
      timestamp,
      timestamp
    );
    res.status(201).json(getAuthProfile(id));
  } catch (error) {
    next(error);
  }
});

app.delete("/api/auth-profiles/:id", async (req, res, next) => {
  try {
    const profile = getAuthProfile(req.params.id);
    if (!profile) return res.status(404).json({ error: "Authentication profile not found." });
    if (authProcesses.has(profile.id)) throw new HttpError(409, "Close the authentication browser before removing this profile.");
    const references = db.prepare(
      "SELECT COUNT(*) AS count FROM findings WHERE auth_profile_id = ? AND archived_at IS NULL"
    ).get(profile.id) as { count: number };
    const activeFindingCount = Number(references.count);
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
      if (replacementProfileId === profile.id) {
        throw badRequest("replacementProfileId must identify a different authentication profile.");
      }
      if (!getAuthProfile(replacementProfileId)) {
        throw badRequest("replacementProfileId does not identify a configured authentication profile.");
      }
    }
    await fsp.rm(authStatePath(profile.id), { force: true });
    inTransaction(db, () => {
      if (replacementProfileId) {
        db.prepare(
          "UPDATE findings SET auth_profile_id = ?, updated_at = ? WHERE auth_profile_id = ? AND archived_at IS NULL"
        ).run(replacementProfileId, nowIso(), profile.id);
      }
      db.prepare(
        "UPDATE findings SET auth_profile_id = NULL, updated_at = ? WHERE auth_profile_id = ? AND archived_at IS NOT NULL"
      ).run(nowIso(), profile.id);
      db.prepare("DELETE FROM auth_profiles WHERE id = ?").run(profile.id);
    });
    res.json({ deleted: true, reassignedFindingCount: activeFindingCount });
  } catch (error) {
    next(error);
  }
});

app.post("/api/auth-profiles/:id/authenticate", (req, res, next) => {
  try {
    const profile = getAuthProfile(req.params.id);
    if (!profile) return res.status(404).json({ error: "Authentication profile not found." });
    startAuthProfileAuthentication(profile);
    res.status(202).json(getAuthProfile(profile.id));
  } catch (error) {
    next(error);
  }
});

app.put("/api/auth-profiles/:id/storage-state", async (req, res, next) => {
  try {
    const profile = getAuthProfile(req.params.id);
    if (!profile) return res.status(404).json({ error: "Authentication profile not found." });
    if (authProcesses.has(profile.id)) {
      throw new HttpError(409, "Close the authentication browser before replacing this session.");
    }
    res.json(await installAuthState(profile, req.body));
  } catch (error) {
    next(error);
  }
});

app.post("/api/auth-profiles/:id/validate", async (req, res, next) => {
  try {
    const profile = getAuthProfile(req.params.id);
    if (!profile) return res.status(404).json({ error: "Authentication profile not found." });
    if (authProcesses.has(profile.id)) throw new HttpError(409, "Authentication is still in progress.");
    res.json(await validateAuthProfile(profile));
  } catch (error) {
    next(error);
  }
});

app.get("/api/integrations/github/install", async (_req, res, next) => {
  try {
    if (!GITHUB_CONFIG) throw new HttpError(409, "Configure the Bugspray GitHub App deployment secrets first.");
    const state = `${crypto.randomUUID()}${crypto.randomUUID()}`.replaceAll("-", "");
    db.prepare(
      "UPDATE settings SET github_setup_state_hash = ?, github_setup_state_expires_at = ? WHERE id = 1"
    ).run(await hashGitHubState(state), Date.now() + GITHUB_SETUP_STATE_TTL_MS);
    res.redirect(302, githubInstallationUrl(GITHUB_CONFIG, state));
  } catch (error) {
    next(error);
  }
});

app.get("/api/integrations/github/repositories", async (_req, res, next) => {
  try {
    const row = db.prepare("SELECT github_installation_id FROM settings WHERE id = 1").get() as Record<string, unknown>;
    const installationId = Number(row.github_installation_id);
    if (!GITHUB_CONFIG || !Number.isSafeInteger(installationId) || installationId < 1) {
      throw new HttpError(409, "Connect the Bugspray GitHub App first.");
    }
    res.json({ repositories: await listGitHubRepositories(GITHUB_CONFIG, installationId) });
  } catch (error) {
    next(error);
  }
});

app.delete("/api/integrations/github", (_req, res, next) => {
  try {
    db.prepare(
      `UPDATE settings
       SET github_installation_id = NULL, github_account = '', github_repository_id = NULL,
           github_repository = '', auto_create_github_issues = 0,
           github_setup_state_hash = NULL, github_setup_state_expires_at = NULL
       WHERE id = 1`
    ).run();
    res.json(getSettings());
  } catch (error) {
    next(error);
  }
});

app.get("/api/integrations/slack/install", async (req, res, next) => {
  try {
    if (!SLACK_CONFIG) throw new HttpError(409, "Configure the Bugspray Slack app deployment secrets first.");
    const state = `${crypto.randomUUID()}${crypto.randomUUID()}`.replaceAll("-", "");
    db.prepare(
      "UPDATE settings SET slack_setup_state_hash = ?, slack_setup_state_expires_at = ? WHERE id = 1"
    ).run(hashSlackState(state), Date.now() + SLACK_SETUP_STATE_TTL_MS);
    const mentions = Boolean(process.env.BUGSPRAY_SLACK_AGENT_EVENTS_URL?.trim());
    const authorizationUrl = slackAuthorizationUrl(SLACK_CONFIG, slackRedirectUri(req), state, mentions);
    res.redirect(302, authorizationUrl);
  } catch (error) {
    return next(error);
  }
});

app.get("/api/integrations/slack/channels", async (_req, res, next) => {
  try {
    const row = db.prepare("SELECT slack_access_token FROM settings WHERE id = 1").get() as Record<string, unknown>;
    const accessToken = String(row.slack_access_token || "");
    if (!accessToken) throw new HttpError(409, "Connect Slack first.");
    res.json({ channels: await listSlackChannels(SLACK_API_URL, accessToken) });
  } catch (error) {
    next(error);
  }
});

app.delete("/api/integrations/slack", (_req, res, next) => {
  try {
    db.prepare(
      `UPDATE settings
       SET slack_access_token = NULL, slack_team_id = '', slack_team_name = '',
           slack_channel_id = NULL, slack_channel_name = '',
           slack_setup_state_hash = NULL, slack_setup_state_expires_at = NULL
       WHERE id = 1`
    ).run();
    res.json(getSettings());
  } catch (error) {
    next(error);
  }
});

app.get("/api/integrations/linear/install", (req, res, next) => {
  try {
    if (!LINEAR_CONFIG) throw new HttpError(409, "Configure the Bugspray Linear OAuth app deployment secrets first.");
    const state = `${crypto.randomUUID()}${crypto.randomUUID()}`.replaceAll("-", "");
    db.prepare(
      "UPDATE settings SET linear_setup_state_hash = ?, linear_setup_state_expires_at = ? WHERE id = 1"
    ).run(hashSlackState(state), Date.now() + LINEAR_SETUP_STATE_TTL_MS);
    res.redirect(302, linearAuthorizationUrl(LINEAR_CONFIG, linearRedirectUri(req), state));
  } catch (error) {
    next(error);
  }
});

app.get("/api/integrations/linear/teams", async (_req, res, next) => {
  try {
    res.json({ teams: await listLinearTeams(LINEAR_API_URL, `Bearer ${await linearAccessToken()}`) });
  } catch (error) {
    next(error);
  }
});

app.delete("/api/integrations/linear", async (_req, res, next) => {
  try {
    const row = db.prepare("SELECT linear_oauth_tokens FROM settings WHERE id = 1").get() as Record<string, unknown>;
    if (row.linear_oauth_tokens) {
      if (!LINEAR_CONFIG) throw new HttpError(409, "Restore the Linear OAuth deployment secrets before disconnecting.");
      const tokens = parseLinearTokens(String(row.linear_oauth_tokens));
      await revokeLinearTokens(LINEAR_CONFIG, tokens);
    }
    db.prepare(
      `UPDATE settings
       SET linear_oauth_tokens = NULL, linear_workspace_id = '', linear_workspace_name = '', linear_app_user_id = '',
           linear_team_id = '', linear_team_name = '', auto_create_linear_issues = 0,
           linear_setup_state_hash = NULL, linear_setup_state_expires_at = NULL
       WHERE id = 1`
    ).run();
    res.json(getSettings());
  } catch (error) {
    next(error);
  }
});

app.get("/api/settings", (_req, res) => {
  res.json(getSettings());
});

app.patch("/api/settings", async (req, res, next) => {
  void (async () => {
    const current = getSettings();
    const { appBaseUrl, timeout, automatic } = resolveSettingsBasics(req.body, current, MAX_REPRO_TIMEOUT_SECONDS);
    const prPreviewUrlTemplate = prPreviewUrlTemplateSetting(req.body.prPreviewUrlTemplate, current.prPreviewUrlTemplate);
    const selected = await resolveIntegrationSelections(req.body, current, {
      linearTeams: async () => listLinearTeams(LINEAR_API_URL, `Bearer ${await linearAccessToken()}`),
      githubRepositories: async () => {
        const row = db.prepare("SELECT github_installation_id FROM settings WHERE id = 1").get() as Record<string, unknown>;
        const installationId = Number(row.github_installation_id);
        if (!GITHUB_CONFIG || !Number.isSafeInteger(installationId) || installationId < 1) return [];
        return listGitHubRepositories(GITHUB_CONFIG, installationId);
      },
      slackChannels: async () => {
        const row = db.prepare("SELECT slack_access_token FROM settings WHERE id = 1").get() as Record<string, unknown>;
        return listSlackChannels(SLACK_API_URL, String(row.slack_access_token || ""));
      }
    });
    validateAutomaticSettings(current, automatic, selected);
    db.prepare(SETTINGS_UPDATE_SQL).run(...settingsDatabaseValues({
      appBaseUrl,
      automatic,
      prPreviewUrlTemplate,
      ...selected,
      timeout
    }));
    res.json(getSettings());
  })().catch(next);
});

app.get("/api/ingestion-stats", (_req, res, next) => {
  try {
    const byOutcome: Record<IngestionOutcome, number> = {
      success: 0,
      schema_error: 0,
      upload_error: 0,
      server_error: 0
    };
    const counts = db
      .prepare("SELECT outcome, COUNT(*) AS count FROM ingestion_events GROUP BY outcome")
      .all() as Record<string, unknown>[];
    for (const row of counts) {
      const outcome = String(row.outcome) as IngestionOutcome;
      if (outcome in byOutcome) byOutcome[outcome] = Number(row.count);
    }
    const total = Object.values(byOutcome).reduce((sum, count) => sum + count, 0);
    const successes = byOutcome.success;
    const errors = total - successes;
    const validation = db.prepare(`WITH effective_validation_runs AS (
      SELECT current.* FROM repro_runs current
      WHERE current.validation_purpose = 'submission'
        AND NOT EXISTS (
          SELECT 1 FROM repro_runs retry
          WHERE retry.finding_id = current.finding_id
            AND retry.validation_purpose = current.validation_purpose
            AND retry.validation_attempt = current.validation_attempt
            AND retry.platform_retry > current.platform_retry
        )
    ) SELECT
      COUNT(DISTINCT finding_id) AS findings,
      COUNT(DISTINCT CASE WHEN validation_attempt = 1 AND outcome = 'reproduced' THEN finding_id END) AS first_attempt_reproduced,
      COUNT(DISTINCT CASE WHEN validation_attempt = 1 AND outcome IN ('not_reproduced', 'inconclusive', 'cancelled') THEN finding_id END) AS first_attempt_action_required,
      COUNT(DISTINCT CASE WHEN validation_attempt > 1 THEN finding_id END) AS agent_retries,
      COUNT(DISTINCT CASE WHEN validation_attempt = 2 AND outcome = 'reproduced' THEN finding_id END) AS second_attempt_reproduced,
      SUM(CASE WHEN platform_retry = 1 THEN 1 ELSE 0 END) AS platform_retries
      FROM effective_validation_runs`).get() as Record<string, unknown>;
    const platformErrors = db.prepare(
      "SELECT COUNT(*) AS count FROM findings WHERE repro_validation_status = 'platform_error'"
    ).get() as { count: number };
    const recentEvents = (
      db.prepare("SELECT * FROM ingestion_events ORDER BY created_at DESC LIMIT 50").all() as Record<
        string,
        unknown
      >[]
    ).map(asIngestionEvent);
    const stats: IngestionStats = {
      total,
      successes,
      errors,
      successRate: total ? (successes / total) * 100 : 0,
      errorRate: total ? (errors / total) * 100 : 0,
      byOutcome,
      reproValidation: {
        findings: Number(validation.findings || 0),
        firstAttemptReproduced: Number(validation.first_attempt_reproduced || 0),
        firstAttemptActionRequired: Number(validation.first_attempt_action_required || 0),
        agentRetries: Number(validation.agent_retries || 0),
        secondAttemptReproduced: Number(validation.second_attempt_reproduced || 0),
        platformRetries: Number(validation.platform_retries || 0),
        platformErrors: Number(platformErrors.count || 0)
      },
      recentEvents
    };
    res.json(stats);
  } catch (error) {
    next(error);
  }
});

app.get("/api/mcp-activity", (_req, res) => {
  if (!isMcpActivityDeployment(PUBLIC_URL)) {
    return res.status(404).json({ error: "API route not found." });
  }
  const activity = (db.prepare(`SELECT mcp_activity.*, findings.public_number AS finding_public_number
      FROM mcp_activity
      LEFT JOIN findings ON findings.id = mcp_activity.finding_id
      ORDER BY mcp_activity.created_at DESC
      LIMIT ?`)
    .all(MCP_ACTIVITY_RECENT_LIMIT) as Record<string, unknown>[])
    .map(asMcpActivity);
  res.json({ activity });
});

app.post("/api/agent-feedback", (req, res, next) => {
  try {
    const feedback = parseAgentFeedback(req.body);
    const id = makeId("feedback");
    const timestamp = nowIso();
    db.prepare(
      `INSERT INTO agent_feedback (id, feedback, agent_name, source_run_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run(id, feedback.feedback, feedback.agentName || null, feedback.sourceRunId || null, timestamp, timestamp);
    res.status(201).json({ id, received: true });
  } catch (error) {
    next(error);
  }
});

app.get("/api/agent-feedback", (_req, res) => {
  const feedback = (db.prepare(
    "SELECT * FROM agent_feedback ORDER BY CASE status WHEN 'open' THEN 0 ELSE 1 END, created_at DESC LIMIT ?"
  ).all(AGENT_FEEDBACK_RECENT_LIMIT) as Record<string, unknown>[])
    .map(asAgentFeedback);
  res.json({ feedback });
});

app.get("/api/agent-feedback/:id", (req, res) => {
  const row = db.prepare("SELECT * FROM agent_feedback WHERE id = ?").get(req.params.id) as Record<string, unknown> | undefined;
  if (!row) throw new HttpError(404, "Agent feedback not found.");
  res.json(asAgentFeedback(row));
});

app.patch("/api/agent-feedback/:id", (req, res, next) => {
  try {
    const update = parseAgentFeedbackUpdate(req.body);
    const result = db.prepare(
      "UPDATE agent_feedback SET status = ?, resolution = ?, pull_request_url = ?, updated_at = ? WHERE id = ?"
    ).run(update.status, update.resolution || null, update.pullRequestUrl || null, nowIso(), req.params.id);
    if (!result.changes) throw new HttpError(404, "Agent feedback not found.");
    const row = db.prepare("SELECT * FROM agent_feedback WHERE id = ?").get(req.params.id) as Record<string, unknown>;
    res.json(asAgentFeedback(row));
  } catch (error) {
    next(error);
  }
});

app.get("/api/findings/schema", (_req, res) => {
  res.json(ingestionGuide());
});

app.post(
  "/api/findings",
  requireIngestionToken,
  upload.fields([
    { name: "video", maxCount: 1 },
    { name: "trace", maxCount: 1 },
    { name: "screenshot", maxCount: 20 },
    { name: "consoleLog", maxCount: 1 },
    { name: "networkLog", maxCount: 1 },
    { name: "reproScript", maxCount: 1 }
  ]),
  async (req, res, next) => {
    const files = req.files as Record<string, Express.Multer.File[]> | undefined;
    const hint = metadataHint(req.body.metadata);
    let findingId: string | null = null;
    try {
      const metadata = parseFindingMetadata(req.body.metadata);
      validateAuthSelection(metadata.requiresAuth, metadata.authProfileId);
      for (const [field, fileList] of Object.entries(files || {})) {
        for (const file of fileList) validateUploadedFile(field, file);
      }
      const visualFiles = [...(files?.video || []), ...(files?.screenshot || [])];
      if (metadata.reproValidationRequired && visualFiles.length > 0) {
        throw badRequest(
          "Validated repro submissions cannot include video or screenshot uploads; Bugspray records the validation run."
        );
      }
      const scriptFiles = files?.reproScript || [];
      if (metadata.reproValidationRequired && scriptFiles.length !== 1) {
        throw badRequest("reproValidationRequired requires one reproScript upload.");
      }
      if (metadata.reproValidationRequired) {
        enforceReproScriptPreflight(fs.readFileSync(scriptFiles[0].path, "utf8"), metadata.reproSteps.length);
      }
      if (metadata.reproValidationRequired && !REPRO_EXECUTION_AVAILABLE) {
        throw new HttpError(409, "Attached repro validation is unavailable because repro execution is disabled for this deployment.");
      }

      findingId = makeId("finding");
      const timestamp = nowIso();
      db.prepare(
        `INSERT INTO findings
          (id, title, description, analysis, analysis_confidence, url, severity, status, repro_steps, tags, agent_name, source_run_id,
           app_base_url, requires_auth, auth_profile_id, notify_slack, repro_validation_status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'needs_review', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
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
        timestamp
      );

      const findingDir = path.join(FINDING_ARTIFACT_DIR, findingId);
      fs.mkdirSync(findingDir, { recursive: true });
      let artifactCount = 0;
      let scriptArtifactId: string | null = null;
      for (const [field, fileList] of Object.entries(files || {})) {
        const rule = uploadRules[field];
        for (const file of fileList) {
          const targetDir = rule.subdir ? path.join(findingDir, rule.subdir) : findingDir;
          fs.mkdirSync(targetDir, { recursive: true });
          const targetPath = uniquePath(targetDir, sanitizeFilename(file.originalname));
          fs.renameSync(file.path, targetPath);
          const artifactId = insertArtifact({
            findingId,
            kind: rule.kind,
            filename: path.basename(targetPath),
            mimeType: artifactMimeType(rule, file),
            sizeBytes: file.size,
            storagePath: toStoragePath(targetPath)
          });
          if (rule.kind === "repro_script") scriptArtifactId = artifactId;
          artifactCount += 1;
          if (rule.kind === "video" && path.extname(targetPath).toLowerCase() === ".webm" && (await insertDownloadVideoArtifact(findingId, targetPath))) {
            artifactCount += 1;
          }
        }
      }
      tryLogIngestionEvent({
        outcome: "success",
        agentName: metadata.agentName,
        sourceRunId: metadata.sourceRunId,
        findingId,
        metadataTitle: metadata.title,
        metadataFields: hint.fields,
        artifactCount
      });
      let reproRunId: string | null = null;
      let publicNumber: number;
      if (metadata.reproValidationRequired && scriptArtifactId) {
        reproRunId = queueLocalValidationRun(
          findingId,
          scriptArtifactId,
          1,
          "submission",
          "reproduced",
          0
        );
        const row = db.prepare("SELECT public_number FROM findings WHERE id = ?").get(findingId) as
          | { public_number: number }
          | undefined;
        if (!row) throw new Error("The created finding could not be loaded.");
        publicNumber = Number(row.public_number);
      } else {
        if (scriptArtifactId) {
          db.prepare("UPDATE findings SET active_repro_script_artifact_id = ?, updated_at = ? WHERE id = ?")
            .run(scriptArtifactId, nowIso(), findingId);
        }
        const finding = getFinding(findingId);
        if (!finding) throw new Error("The created finding could not be loaded.");
        publicNumber = finding.publicNumber;
        const bugsprayUrl = findingPublicUrl(req, publicNumber);
        await tryCreateAutomaticIssues(finding, bugsprayUrl);
        await tryNotifySlackFinding(findingId, finding, bugsprayUrl);
      }
      res.status(201).json({
        id: findingId,
        publicNumber,
        status: "needs_review",
        reproValidationStatus: metadata.reproValidationRequired ? "pending" : "not_required",
        reproRunId,
        artifactCount
      });
    } catch (error) {
      cleanupUploads(files);
      if (findingId) db.prepare("DELETE FROM findings WHERE id = ?").run(findingId);
      tryLogIngestionEvent({
        outcome: classifyIngestionError(error),
        agentName: hint.agentName,
        sourceRunId: hint.sourceRunId,
        findingId: null,
        error: error instanceof Error ? error.message : String(error),
        details: (error as { details?: string[] }).details || [],
        metadataTitle: hint.title,
        metadataFields: hint.fields,
        artifactCount: countUploadedFiles(files)
      });
      next(error);
    }
  }
);

app.get("/api/members", (_req, res) => {
  const members = (db.prepare(
    "SELECT * FROM tenant_memberships ORDER BY email COLLATE NOCASE"
  ).all() as Record<string, unknown>[]).map(asTenantMember);
  res.json({ members });
});

app.get("/api/findings", (req, res, next) => {
  try {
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
    const sort = typeof req.query.sort === "string" && req.query.sort in sortMap ? req.query.sort : "createdAt";
    const sortKey = sort as keyof typeof sortMap;
    const direction = req.query.direction === "asc" ? "ASC" : "DESC";
    const nullsLast = sort === "url" || sort === "agent" || sort === "lastResult" || sort === "lastRepro";
    const where = ["f.archived_at IS NULL"];
    if (req.query.includeValidationDrafts !== "true") {
      where.push("f.repro_validation_status IN ('not_required', 'passed')");
    }
    const tagWhere = [...where];
    const params: SQLInputValue[] = [];
    let exactSearchPattern: string | null = null;

    if (typeof req.query.status === "string" && req.query.status) {
      if (!statuses.has(req.query.status as FindingStatus)) throw badRequest("Unsupported status.");
      where.push("f.status = ?");
      params.push(req.query.status);
    }
    if (req.query.minSeverity !== undefined) {
      const value = Number(req.query.minSeverity);
      if (!Number.isFinite(value)) throw badRequest("minSeverity must be a number.");
      where.push("f.severity >= ?");
      params.push(value);
    }
    if (req.query.maxSeverity !== undefined) {
      const value = Number(req.query.maxSeverity);
      if (!Number.isFinite(value)) throw badRequest("maxSeverity must be a number.");
      where.push("f.severity <= ?");
      params.push(value);
    }
    if (req.query.severityLevel !== undefined) {
      if (typeof req.query.severityLevel !== "string") throw badRequest("Unsupported severity level.");
      const filter = findingSeveritySqlFilter(req.query.severityLevel);
      if (!filter) throw badRequest("Unsupported severity level.");
      where.push(...filter.clauses);
      params.push(...filter.parameters);
    }
    const tagFilterDetails: string[] = [];
    const includedTags = validateTags(queryValues(req.query.includeTag), tagFilterDetails, "includeTag", 50);
    const excludedTags = validateTags(queryValues(req.query.excludeTag), tagFilterDetails, "excludeTag", 50);
    if (tagFilterDetails.length) throw badRequest("Invalid tag filter.", tagFilterDetails);
    if (includedTags.length) {
      where.push("EXISTS (SELECT 1 FROM json_each(f.tags) AS tag WHERE tag.value IN (SELECT value FROM json_each(?)))");
      params.push(JSON.stringify(includedTags));
    }
    if (excludedTags.length) {
      where.push("NOT EXISTS (SELECT 1 FROM json_each(f.tags) AS tag WHERE tag.value IN (SELECT value FROM json_each(?)))");
      params.push(JSON.stringify(excludedTags));
    }
    if (req.query.lastRepro !== undefined) {
      if (typeof req.query.lastRepro !== "string") throw badRequest("Unsupported last repro result.");
      if (["reproduced", "not_reproduced", "inconclusive", "failed_to_run", "cancelled"].includes(req.query.lastRepro)) {
        where.push("latest.outcome = ?");
        params.push(req.query.lastRepro);
      } else if (req.query.lastRepro === "queued") {
        where.push("0");
      } else if (req.query.lastRepro === "running") {
        where.push("latest.id IS NOT NULL AND latest.finished_at IS NULL");
      } else if (req.query.lastRepro === "not_run") {
        where.push("latest.id IS NULL AND f.active_repro_script_artifact_id IS NOT NULL");
      } else if (req.query.lastRepro === "no_test") {
        where.push("latest.id IS NULL AND f.active_repro_script_artifact_id IS NULL");
      } else {
        throw badRequest("Unsupported last repro result.");
      }
    }
    if (typeof req.query.q === "string" && req.query.q.trim()) {
      const query = req.query.q.trim().replace(/^#/, "");
      if (query) {
        const patterns = findingSearchPatterns(query);
        if (!patterns) throw badRequest("Search query is too long.", ["Use fewer words or fewer wildcard characters."]);
        where.push(FINDING_SEARCH_MATCH_SQL);
        params.push(JSON.stringify(patterns.tokens.length ? patterns.tokens : [patterns.exact]));
        exactSearchPattern = patterns.exact;
      }
    }

    const pageParam = req.query.page;
    const paginated = pageParam !== undefined;
    const requestedPage = typeof pageParam === "string" ? Number(pageParam) : NaN;
    if (paginated && (!Number.isSafeInteger(requestedPage) || requestedPage < 1)) {
      throw badRequest("page must be a positive integer.");
    }
    const from = `FROM findings f
      LEFT JOIN repro_runs latest ON latest.id = f.last_repro_run_id
      WHERE ${where.join(" AND ")}`;
    const total = paginated
      ? Number((db.prepare(`SELECT COUNT(*) AS total ${from}`).get(...params) as { total: number }).total)
      : 0;
    const totalPages = Math.max(1, Math.ceil(total / FINDINGS_PAGE_SIZE));
    const page = paginated ? Math.min(requestedPage, totalPages) : 1;
    const rowParams = [...params];
    if (exactSearchPattern) rowParams.push(exactSearchPattern, exactSearchPattern, exactSearchPattern, exactSearchPattern);
    if (paginated) rowParams.push(FINDINGS_PAGE_SIZE, (page - 1) * FINDINGS_PAGE_SIZE);
    const rows = db
      .prepare(
        `SELECT ${FINDING_LIST_COLUMNS},
          latest.outcome AS latest_outcome,
          CASE WHEN latest.id IS NULL THEN NULL
            WHEN latest.finished_at IS NOT NULL THEN 'finished'
            ELSE latest.runner_status
          END AS latest_runner_status,
          latest.started_at AS latest_repro_at,
          (SELECT COUNT(*) FROM artifacts a WHERE a.finding_id = f.id) AS artifact_count,
          (f.active_repro_script_artifact_id IS NOT NULL) AS has_repro_script
         ${from}
         ORDER BY ${exactSearchPattern ? `CASE WHEN ${FINDING_SEARCH_EXACT_MATCH_SQL} THEN 1 ELSE 0 END DESC, ` : ""}${nullsLast ? `${sortMap[sortKey]} IS NULL, ` : ""}${sortMap[sortKey]} ${direction}, f.created_at DESC
         ${paginated ? "LIMIT ? OFFSET ?" : "LIMIT 500"}`
      )
      .all(...rowParams) as Record<string, unknown>[];

    if (!paginated) return res.json({ findings: rows.map(asFinding) });
    const tags = db.prepare(
      `SELECT DISTINCT tag.value
       FROM findings f, json_each(f.tags) AS tag
       WHERE ${tagWhere.join(" AND ")}
       ORDER BY tag.value COLLATE NOCASE`
    ).all().map((row) => String((row as Record<string, unknown>).value));
    res.json({
      findings: rows.map(asFinding),
      tags,
      pagination: { page, pageSize: FINDINGS_PAGE_SIZE, total, totalPages }
    });
  } catch (error) {
    next(error);
  }
});

function queryValues(value: unknown): unknown[] {
  return value === undefined ? [] : Array.isArray(value) ? value : [value];
}

app.get("/api/findings/:id", (req, res, next) => {
  try {
    const finding = getFinding(req.params.id);
    if (!finding) return res.status(404).json({ error: "Finding not found." });
    const view = req.query.view;
    if (view !== undefined && view !== "full" && view !== "status") {
      throw badRequest('view must be "full" or "status".');
    }
    if (view === "status") return res.json(findingStatusDetail(finding));
    const artifacts = listArtifacts("finding_id = ?", [finding.id]);
    const reproRuns = getReproRuns(finding.id);
    const consoleEntries = artifacts
      .filter((artifact) => artifact.kind === "console_log")
      .flatMap((artifact) => readJsonArtifact<ConsoleLogEntry>(artifact));
    const networkEntries = artifacts
      .filter((artifact) => artifact.kind === "network_log")
      .flatMap((artifact) => readJsonArtifact<NetworkLogEntry>(artifact));
    const latestReproRun = reproRuns.find((run) => run.id === finding.lastReproRunId) || null;
    const latestReproReplacementRun = latestReproRun?.validationPurpose === "replacement"
      ? latestReproRun
      : reproRuns.find((run) => run.validationPurpose === "replacement") || null;
    const detail: FindingDetail = {
      ...finding,
      nextOpenFinding: asNextOpenFinding(db.prepare(NEXT_OPEN_FINDING_SQL).get(finding.createdAt)),
      activity: getFindingActivity(finding.id),
      artifacts,
      reproRuns,
      latestReproRun,
      reproReplacementStatus: replacementStatus(finding, latestReproReplacementRun),
      latestReproReplacementRun,
      consoleEntries,
      networkEntries
    };
    res.json(detail);
  } catch (error) {
    next(error);
  }
});

function findingStatusDetail(finding: Finding) {
  const latestRow = finding.lastReproRunId
    ? db.prepare("SELECT * FROM repro_runs WHERE id = ?").get(finding.lastReproRunId) as Record<string, unknown> | undefined
    : undefined;
  const replacementRow = db.prepare(
    `SELECT * FROM repro_runs
     WHERE finding_id = ? AND validation_purpose = 'replacement'
     ORDER BY queued_at DESC, rowid DESC
     LIMIT 1`
  ).get(finding.id) as Record<string, unknown> | undefined;
  const latestReproRun = latestRow ? asReproRun(latestRow) : null;
  const latestReproReplacementRun = replacementRow ? asReproRun(replacementRow) : null;
  return buildFindingStatusDetail(
    finding,
    latestReproRun,
    replacementStatus(finding, latestReproReplacementRun),
    latestReproReplacementRun
  );
}

function replacementStatus(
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

app.patch("/api/findings/:id", async (req, res) => {
  res.json(await updateLocalFinding(req.params.id, req.body, findingActivityActor(res.locals)));
});

/** Shares authoritative finding updates with Slack actions. */
async function updateLocalFinding(findingId: string, body: Record<string, unknown>, actor: import("../../shared/types.js").FindingActivityActor,
  expectedStatus?: FindingStatus): Promise<Finding> {
  const finding = requireFinding(findingId);
  if (expectedStatus !== undefined && finding.status !== expectedStatus) throw new HttpError(409, "Finding status changed. Refresh before retrying.");
  const timestamp = nowIso();
  const { updates, values, authUpdate, severityUpdate, assignmentRequested, requestedStatus,
    priorityRequested, githubUpdateRequested } = parseFindingFieldUpdates(body, finding, timestamp);
  const params: SQLInputValue[] = values;
  if (authUpdate) {
    validateAuthSelection(authUpdate.requiresAuth, authUpdate.authProfileId);
  }
  let assignmentChanged = false;
  let assigneeEmail: string | null | undefined;
  if (assignmentRequested) {
    assigneeEmail = validAssigneeEmail(body.assigneeEmail);
    assignmentChanged = assigneeEmail !== finding.assigneeEmail;
    if (assignmentChanged) {
      updates.push("assignee_email = ?");
      params.push(assigneeEmail);
    }
  }
  let statusCompensation: LinearIssueStatusCompensation | undefined;
  const recoverChanges = async (error?: unknown, assignment = assignmentChanged) => {
    await Promise.all([
      recoverLinearIssueChanges(
        finding.id, assignment, priorityRequested, requestedStatus !== undefined, statusCompensation, error
      ),
      ...(githubUpdateRequested ? [reconcileGitHubFindingIssue(finding.id)] : [])
    ]);
  };
  try {
    if (assignmentChanged) await syncLinearIssueAssignee({ ...finding, assigneeEmail: assigneeEmail! });
    if (priorityRequested) await syncLinearIssuePriority({ ...finding, severity: severityUpdate! });
    if (requestedStatus !== undefined) {
      statusCompensation = await syncLinearIssueStatus({ ...finding, status: requestedStatus });
    }
    if (githubUpdateRequested) {
      await syncGitHubFindingIssue({
        ...finding,
        severity: severityUpdate ?? finding.severity,
        status: requestedStatus ?? finding.status
      });
    }
  } catch (error) {
    await recoverChanges(error);
    throw error;
  }
  if (updates.length === 0) {
    if (!assignmentRequested) throw badRequest("No supported updates provided.");
    await reconcileLinearIssueAssignee(finding.id);
    const current = requireFinding(finding.id);
    requireExpectedFindingAssignee(current.assigneeEmail, assigneeEmail);
    return current;
  }
  const guardStatus = requestedStatus !== undefined || expectedStatus !== undefined;
  const updateGuard = optimisticFindingUpdateGuard(finding, assignmentRequested, guardStatus);
  updates.push("updated_at = ?");
  params.push(timestamp, finding.id, ...updateGuard.values);
  let updated: boolean;
  try {
    updated = inImmediateTransaction(() => {
      const current = requireFinding(finding.id);
      if (assignmentRequested && current.assigneeEmail !== finding.assigneeEmail) return false;
      if (guardStatus && current.status !== finding.status) return false;
      const activity: Array<Parameters<typeof insertFindingActivity>[0]> = [];
      if (body.status !== undefined && body.status !== current.status) {
        activity.push({
          findingId: finding.id,
          kind: "status_changed",
          actor,
          fromValue: current.status,
          toValue: String(body.status),
          createdAt: timestamp
        });
      }
      if (severityUpdate !== null && severityUpdate !== current.severity) {
        activity.push({
          findingId: finding.id,
          kind: "severity_changed",
          actor,
          fromValue: findingSeverityScoreLabel(current.severity),
          toValue: findingSeverityScoreLabel(severityUpdate),
          createdAt: timestamp
        });
      }
      if (assignmentChanged) {
        activity.push({
          findingId: finding.id,
          kind: "assignee_changed",
          actor,
          fromValue: current.assigneeEmail,
          toValue: assigneeEmail ?? null,
          createdAt: timestamp
        });
      }
      const result = db.prepare(`UPDATE findings SET ${updates.join(", ")} WHERE id = ?${updateGuard.clause}`)
        .run(...params);
      if (!result.changes) return false;
      for (const event of activity) insertFindingActivity(event);
      return true;
    });
  } catch (error) {
    await recoverChanges(error);
    throw error;
  }
  if (!updated && (assignmentRequested || requestedStatus !== undefined)) {
    await recoverChanges(undefined, assignmentRequested);
    throw new HttpError(409, "Finding changed concurrently. Retry the update.");
  }
  if (assignmentRequested) await reconcileLinearIssueAssignee(finding.id);
  if (priorityRequested) await reconcileLinearIssuePriority(finding.id);
  if (requestedStatus !== undefined) await reconcileLinearIssueStatus(finding.id);
  if (githubUpdateRequested) await reconcileGitHubFindingIssue(finding.id);
  const current = requireFinding(finding.id);
  if (assignmentRequested) requireExpectedFindingAssignee(current.assigneeEmail, assigneeEmail);
  if (requestedStatus !== undefined) requireExpectedFindingStatus(current.status, requestedStatus);
  return current;
}

app.post("/api/findings/:id/comments", (req, res) => {
  const finding = requireFinding(req.params.id);
  const body = parseFindingComment(req.body?.body);
  const timestamp = nowIso();
  inImmediateTransaction(() => {
    insertFindingActivity({
      findingId: finding.id,
      kind: "comment",
      actor: findingActivityActor(res.locals),
      body,
      createdAt: timestamp
    });
    db.prepare("UPDATE findings SET updated_at = ? WHERE id = ?").run(timestamp, finding.id);
  });
  res.status(201).json(getFindingActivity(finding.id)[0]);
});

// Express 5 forwards a rejected handler promise to the error middleware.
app.post("/api/findings/:id/slack", async (req, res) => {
  await sendFindingToSlack(req.params.id, (publicNumber) => findingPublicUrl(req, publicNumber));
  res.status(201).json({ sent: true });
});

app.delete("/api/findings/:id", (req, res, next) => {
  try {
    const finding = getFinding(req.params.id);
    if (!finding) return res.status(404).json({ error: "Finding not found." });
    const timestamp = nowIso();
    const result = db.prepare(
      "UPDATE findings SET archived_at = ?, updated_at = ? WHERE id = ? AND archived_at IS NULL"
    ).run(timestamp, timestamp, finding.id);
    if (result.changes === 0) return res.status(404).json({ error: "Finding not found." });
    res.json({ archived: true });
  } catch (error) {
    next(error);
  }
});

app.delete("/api/findings/:id/validation-draft", (req, res, next) => {
  try {
    const finding = getFinding(req.params.id);
    if (!finding || finding.archivedAt) return res.status(404).json({ error: "Finding not found." });
    if (!["action_required", "platform_error"].includes(finding.reproValidationStatus)) {
      return res.status(409).json({ error: "Only an action_required or platform_error validation draft can be withdrawn." });
    }
    const timestamp = nowIso();
    db.prepare("UPDATE findings SET archived_at = ?, updated_at = ? WHERE id = ?")
      .run(timestamp, timestamp, finding.id);
    res.json({ id: finding.id, withdrawn: true });
  } catch (error) {
    next(error);
  }
});

app.post("/api/findings/:id/linear", async (req, res, next) => {
  try {
    const finding = getFinding(req.params.id);
    if (!finding) return res.status(404).json({ error: "Finding not found." });
    if (finding.linearIssueUrl) {
      await Promise.all([
        reconcileLinearIssueAssignee(finding.id),
        reconcileLinearIssuePriority(finding.id),
        reconcileLinearIssueStatus(finding.id)
      ]);
      return res.json({ created: false, issue: linkedLinearIssue(finding) });
    }
    const issue = await createAndLinkLinearIssue(
      finding,
      findingPublicUrl(req, finding.publicNumber),
      responseAttribution(res)
    );
    res.status(201).json({ created: true, issue });
  } catch (error) {
    next(error);
  }
});

app.post("/api/findings/:id/github", async (req, res, next) => {
  try {
    const finding = getFinding(req.params.id);
    if (!finding) return res.status(404).json({ error: "Finding not found." });
    if (finding.githubIssueUrl) {
      await reconcileGitHubFindingIssue(finding.id);
      return res.json({ issue: linkedGitHubIssue(finding), created: false });
    }
    const issue = await createAndLinkGitHubIssue(finding, findingPublicUrl(req, finding.publicNumber));
    res.status(201).json({ created: true, issue });
  } catch (error) {
    next(error);
  }
});

async function startLocalFindingRepro(findingId: string, reservedRunId?: string) {
  const finding = requireFinding(findingId);
  const reproRunId = reservedRunId ?? makeId("repro");
  if (reservedRunId) {
    const existing = db.prepare("SELECT id, finding_id, runner_status FROM repro_runs WHERE id=?").get(reservedRunId);
    if (existing) {
      if (existing.finding_id !== finding.id) throw new HttpError(409, "The reserved repro belongs to another finding.");
      if (existing.runner_status === "queued") void runRepro(reservedRunId);
      return { reproRunId: reservedRunId, status: "queued" };
    }
  }
  if (!REPRO_EXECUTION_AVAILABLE) {
    throw new HttpError(409, "Repro execution is disabled for this deployment.");
  }
  const script = finding.activeReproScriptArtifactId ? db.prepare(
    "SELECT id FROM artifacts WHERE id = ? AND finding_id = ? AND kind = 'repro_script'"
  ).get(finding.activeReproScriptArtifactId, finding.id) as { id: string } | undefined : undefined;
  if (!script) throw new HttpError(409, "No repro script is attached to this finding.");
  const recentRuns = db.prepare(`SELECT * FROM repro_runs
    WHERE finding_id = ? AND repro_script_artifact_id = ?
      AND validation_purpose IS NULL AND verification_pull_request_url IS NULL
      AND finished_at IS NOT NULL
    ORDER BY finished_at DESC, started_at DESC
    LIMIT 2`).all(finding.id, script.id) as Record<string, unknown>[];
  enforceCanonicalReproPause(recentRuns.map(asReproRun));
  db.prepare(
    `INSERT INTO repro_runs (id, finding_id, started_at, created_artifacts, repro_script_artifact_id, runner_status)
     VALUES (?, ?, ?, '[]', ?, 'queued')`
  ).run(reproRunId, finding.id, nowIso(), script.id);
  db.prepare("UPDATE findings SET last_repro_run_id = ?, updated_at = ? WHERE id = ?").run(
    reproRunId,
    nowIso(),
    finding.id
  );
  void runRepro(reproRunId);
  return { reproRunId, status: "queued" };
}

app.post("/api/findings/:id/repro", (req, res, next) => {
  void startLocalFindingRepro(req.params.id).then(result => res.status(202).json(result)).catch(next);
});

app.post("/api/slack-retests", (req, res, next) => {
  void slackRetests.request(req.body).then(result => res.status(202).json(result)).catch(next);
});

app.post("/api/findings/:id/fix-verifications", (req, res, next) => {
  const reproRunId = makeId("repro");
  let scriptPath = "";
  let persisted = false;
  try {
    const finding = getFinding(req.params.id);
    if (!finding) return res.status(404).json({ error: "Finding not found." });
    const input = parseFixVerificationInput(req.body);
    if (input.reproScript) {
      enforceReproScriptPreflight(input.reproScript.bytes.toString("utf8"), finding.reproSteps.length);
    }
    const timestamp = nowIso();
    if (!input.targetUrl) {
      db.exec("BEGIN");
      try {
        db.prepare(`INSERT INTO repro_runs
          (id, finding_id, started_at, finished_at, outcome, summary, created_artifacts,
           verification_pull_request_url, verification_commit_sha)
          VALUES (?, ?, ?, ?, 'not_run', ?, '[]', ?, ?)`).run(
          reproRunId,
          finding.id,
          timestamp,
          timestamp,
          "PR submitted without verification.",
          input.pullRequestUrl,
          input.commitSha
        );
        db.prepare("UPDATE findings SET updated_at = ? WHERE id = ?").run(timestamp, finding.id);
        db.exec("COMMIT");
        persisted = true;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
      return res.status(202).json({
        reproRunId,
        status: "not_run",
        pullRequestUrl: input.pullRequestUrl,
        commitSha: input.commitSha,
        targetUrl: null
      });
    }
    if (!REPRO_EXECUTION_AVAILABLE) {
      throw new HttpError(409, "Repro execution is disabled for this deployment.");
    }
    validateAuthSelection(finding.requiresAuth, finding.authProfileId);
    const canonicalScript = input.reproScript || !finding.activeReproScriptArtifactId ? null : db.prepare(
      "SELECT id FROM artifacts WHERE id = ? AND finding_id = ? AND kind = 'repro_script'"
    ).get(finding.activeReproScriptArtifactId, finding.id) as { id: string } | undefined;
    if (!input.reproScript && !canonicalScript) {
      throw new HttpError(409, "No canonical repro script is attached to this finding.");
    }
    if (input.reproScript) {
      const targetDir = path.join(RUN_ARTIFACT_DIR, reproRunId, "submitted");
      fs.mkdirSync(targetDir, { recursive: true });
      scriptPath = path.join(targetDir, input.reproScript.filename);
      fs.writeFileSync(scriptPath, input.reproScript.bytes, { flag: "wx" });
    }

    db.exec("BEGIN");
    try {
      db.prepare(`INSERT INTO repro_runs
        (id, finding_id, started_at, created_artifacts, repro_script_artifact_id,
         verification_pull_request_url, verification_commit_sha, verification_target_url)
        VALUES (?, ?, ?, '[]', ?, ?, ?, ?)`).run(
        reproRunId,
        finding.id,
        timestamp,
        canonicalScript?.id || null,
        input.pullRequestUrl,
        input.commitSha,
        input.targetUrl
      );
      if (input.reproScript) {
        const artifactId = insertArtifact({
          reproRunId,
          kind: "repro_script",
          filename: input.reproScript.filename,
          mimeType: "text/plain",
          sizeBytes: input.reproScript.bytes.length,
          storagePath: toStoragePath(scriptPath)
        });
        db.prepare("UPDATE repro_runs SET repro_script_artifact_id = ? WHERE id = ?").run(artifactId, reproRunId);
      }
      db.prepare("UPDATE findings SET last_repro_run_id = ?, updated_at = ? WHERE id = ?").run(
        reproRunId,
        timestamp,
        finding.id
      );
      db.exec("COMMIT");
      persisted = true;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }

    setImmediate(() => void runRepro(reproRunId));
    res.status(202).json({
      reproRunId,
      status: "queued",
      pullRequestUrl: input.pullRequestUrl,
      commitSha: input.commitSha,
      targetUrl: input.targetUrl
    });
  } catch (error) {
    if (!persisted && scriptPath) fs.rmSync(path.dirname(scriptPath), { recursive: true, force: true });
    next(error);
  }
});

app.post("/api/findings/:id/repro-validation", (req, res, next) => {
  try {
    const finding = getFinding(req.params.id);
    if (!finding) return res.status(404).json({ error: "Finding not found." });
    if (!["action_required", "platform_error"].includes(finding.reproValidationStatus)) {
      throw new HttpError(409, "Only an action_required or platform_error validation draft can be retried.");
    }
    if (!REPRO_EXECUTION_AVAILABLE) {
      throw new HttpError(409, "Attached repro validation is unavailable because repro execution is disabled for this deployment.");
    }
    validateAuthSelection(finding.requiresAuth, finding.authProfileId);
    const revisedSteps = parseReproValidationSteps(req.body?.reproSteps, req.body?.reproScript !== undefined);
    if (finding.reproValidationStatus === "platform_error" && req.body?.reproScript === undefined) {
      const previousRun = db.prepare(`SELECT * FROM repro_runs
        WHERE finding_id = ? AND validation_purpose = 'submission' AND repro_script_artifact_id IS NOT NULL
        ORDER BY started_at DESC LIMIT 1`).get(finding.id) as Record<string, unknown> | undefined;
      if (!previousRun) throw new HttpError(409, "No submitted repro script is available to retry.");
      const reproRunId = queueLocalValidationRun(
        finding.id,
        String(previousRun.repro_script_artifact_id),
        Number(previousRun.validation_attempt || 1),
        "submission",
        "reproduced",
        1
      );
      return res.status(202).json({
        id: finding.id,
        reproValidationStatus: "pending",
        reproRunId,
        validationAttempt: Number(previousRun.validation_attempt || 1)
      });
    }
    if (req.body?.reproScript === undefined) {
      throw badRequest("A revised repro script is required after action_required validation.");
    }
    const candidate = storeFindingReproScript(finding.id, req.body.reproScript, (revisedSteps ?? finding.reproSteps).length);
    try {
      const row = db.prepare(
        `SELECT COALESCE(MAX(validation_attempt), 0) + 1 AS attempt FROM repro_runs
         WHERE finding_id = ? AND validation_purpose = 'submission'`
      ).get(finding.id) as { attempt: number };
      const attempt = Number(row.attempt);
      const reproRunId = inImmediateTransaction(() => {
        if (revisedSteps) {
          db.prepare("UPDATE findings SET repro_steps = ? WHERE id = ?")
            .run(JSON.stringify(revisedSteps), finding.id);
        }
        return queueLocalValidationRun(finding.id, candidate.artifactId, attempt, "submission", "reproduced", 0);
      });
      res.status(202).json({
        id: finding.id,
        reproValidationStatus: "pending",
        reproRunId,
        validationAttempt: attempt
      });
    } catch (error) {
      removeStagedReproScript(candidate);
      throw error;
    }
  } catch (error) {
    next(error);
  }
});

app.post("/api/findings/:id/repro-script", (req, res, next) => {
  try {
    const finding = getFinding(req.params.id);
    if (!finding) return res.status(404).json({ error: "Finding not found." });
    if (!finding.activeReproScriptArtifactId ||
        !["passed", "not_required"].includes(finding.reproValidationStatus)) {
      throw new HttpError(409, "Only a published finding with an active repro script can replace it.");
    }
    if (["dismissed", "duplicate"].includes(finding.status)) {
      throw new HttpError(409, "Dismissed and duplicate findings cannot replace their repro script.");
    }
    if (db.prepare(`SELECT 1 FROM repro_runs
      WHERE finding_id = ? AND validation_purpose = 'replacement' AND finished_at IS NULL LIMIT 1`)
      .get(finding.id)) {
      throw new HttpError(409, "A repro script replacement is already being validated.");
    }
    if (!REPRO_EXECUTION_AVAILABLE) {
      throw new HttpError(409, "Repro script replacement is disabled for this deployment.");
    }
    validateAuthSelection(finding.requiresAuth, finding.authProfileId);
    const expectedOutcome = finding.status === "fixed" ? "not_reproduced" : "reproduced";
    const candidate = storeFindingReproScript(finding.id, req.body.reproScript, finding.reproSteps.length);
    try {
      const row = db.prepare(
        `SELECT COALESCE(MAX(validation_attempt), 0) + 1 AS attempt FROM repro_runs
         WHERE finding_id = ? AND validation_purpose = 'replacement'`
      ).get(finding.id) as { attempt: number };
      const attempt = Number(row.attempt);
      const reproRunId = queueLocalValidationRun(
        finding.id,
        candidate.artifactId,
        attempt,
        "replacement",
        expectedOutcome,
        0
      );
      res.status(202).json({
        id: finding.id,
        activeReproScriptArtifactId: finding.activeReproScriptArtifactId,
        candidateReproScriptArtifactId: candidate.artifactId,
        reproReplacementStatus: "pending",
        reproRunId,
        validationAttempt: attempt,
        expectedOutcome
      });
    } catch (error) {
      removeStagedReproScript(candidate);
      throw error;
    }
  } catch (error) {
    next(error);
  }
});

function storeFindingReproScript(findingId: string, value: unknown, expectedReproStepCount: number) {
  const script = parseInlineReproScript(value);
  enforceReproScriptPreflight(script.bytes.toString("utf8"), expectedReproStepCount);
  const targetDir = path.join(FINDING_ARTIFACT_DIR, findingId, "repro");
  fs.mkdirSync(targetDir, { recursive: true });
  const targetPath = uniquePath(targetDir, script.filename);
  fs.writeFileSync(targetPath, script.bytes, { flag: "wx" });
  try {
    return {
      artifactId: insertArtifact({
        findingId,
        kind: "repro_script",
        filename: path.basename(targetPath),
        mimeType: "text/plain",
        sizeBytes: script.bytes.length,
        storagePath: toStoragePath(targetPath)
      }),
      targetPath
    };
  } catch (error) {
    fs.rmSync(targetPath, { force: true });
    throw error;
  }
}

function removeStagedReproScript(candidate: { artifactId: string; targetPath: string }) {
  db.prepare("DELETE FROM artifacts WHERE id = ?").run(candidate.artifactId);
  fs.rmSync(candidate.targetPath, { force: true });
}

function parseInlineReproScript(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw badRequest("reproScript must be an object.");
  const input = value as Record<string, unknown>;
  const filename = typeof input.filename === "string" ? input.filename.trim() : "";
  if (!filename || /[\\/\u0000-\u001f\u007f]/.test(filename) || ![".ts", ".js", ".mjs"].includes(path.extname(filename).toLowerCase())) {
    throw badRequest("reproScript.filename must be a .ts, .js, or .mjs basename.");
  }
  if (typeof input.dataBase64 !== "string" || input.dataBase64.length % 4 !== 0 ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(input.dataBase64)) {
    throw badRequest("reproScript.dataBase64 must be valid padded base64.");
  }
  const bytes = Buffer.from(input.dataBase64, "base64");
  if (!bytes.length || bytes.length > 2 * 1024 * 1024) throw badRequest("reproScript must be between 1 byte and 2 MB.");
  return { filename, bytes };
}

function parseFixVerificationInput(value: unknown) {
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
  if (input.reproScript !== undefined && input.reproScript !== null && !targetUrl) {
    throw badRequest("targetUrl is required when reproScript is provided.");
  }
  return {
    pullRequestUrl: requiredHttpUrl(input.pullRequestUrl, "pullRequestUrl"),
    commitSha,
    targetUrl,
    reproScript: input.reproScript === undefined || input.reproScript === null
      ? null
      : parseInlineReproScript(input.reproScript)
  };
}

function queueLocalValidationRun(
  findingId: string,
  scriptArtifactId: string,
  validationAttempt: number,
  validationPurpose: "submission" | "replacement",
  validationExpectedOutcome: "reproduced" | "not_reproduced",
  platformRetry: 0 | 1
) {
  const reproRunId = makeId("repro");
  const timestamp = nowIso();
  db.prepare(`INSERT INTO repro_runs
    (id, finding_id, started_at, created_artifacts, repro_script_artifact_id, validation_attempt,
     validation_purpose, validation_expected_outcome, platform_retry)
    VALUES (?, ?, ?, '[]', ?, ?, ?, ?, ?)`).run(
    reproRunId,
    findingId,
    timestamp,
    scriptArtifactId,
    validationAttempt,
    validationPurpose,
    validationExpectedOutcome,
    platformRetry
  );
  if (validationPurpose === "submission") {
    db.prepare(`UPDATE findings SET repro_validation_status = 'pending', last_repro_run_id = ?, updated_at = ? WHERE id = ?`)
      .run(reproRunId, timestamp, findingId);
  } else {
    db.prepare("UPDATE findings SET updated_at = ? WHERE id = ?").run(timestamp, findingId);
  }
  setImmediate(() => void runRepro(reproRunId));
  return reproRunId;
}

app.delete("/api/repro-runs/:id", async (req, res, next) => {
  try {
    const row = db.prepare("SELECT * FROM repro_runs WHERE id = ?").get(req.params.id) as Record<string, unknown> | undefined;
    if (!row) return res.status(404).json({ error: "Repro run not found." });
    const run = asReproRun(row);
    if (run.finishedAt) {
      if (run.outcome === "cancelled") return res.json({ cancelled: true });
      throw new HttpError(409, "The repro run has already finished.");
    }
    await finishRepro(run.id, {
      outcome: "cancelled",
      summary: "Stopped by user.",
      exitCode: null,
      error: null,
      artifactIds: []
    });
    const child = reproProcesses.get(run.id);
    if (child) stopReproProcess(child);
    res.json({ cancelled: true });
  } catch (error) {
    next(error);
  }
});

app.get("/api/repro-runs/:id", (req, res) => {
  const row = db.prepare("SELECT * FROM repro_runs WHERE id = ?").get(req.params.id) as
    | Record<string, unknown>
    | undefined;
  if (!row) return res.status(404).json({ error: "Repro run not found." });
  const run = asReproRun(row);
  run.artifacts = listArtifacts("repro_run_id = ?", [run.id]);
  const timingArtifact = run.artifacts.find((artifact) => artifact.kind === "repro_step_timing");
  if (timingArtifact) {
    run.reproStepTimings = parseReproStepTimingArtifact(readJsonArtifact<unknown>(timingArtifact)[0]);
  }
  res.json(run);
});

registerFindingPrReviewRoutes(app, {
  store: createSqliteSuiteRegistryStore(db), origin: PUBLIC_URL || `http://localhost:${PORT}`, key: process.env.BUGSPRAY_DATA_KEY || "",
  perform: operation => githubUserReview({ clientId: process.env.BUGSPRAY_GITHUB_USER_CLIENT_ID || "", clientSecret: process.env.BUGSPRAY_GITHUB_USER_CLIENT_SECRET || "", apiUrl: GITHUB_CONFIG?.apiUrl || "https://api.github.com", app: GITHUB_CONFIG }, operation)
});

registerFindingPrMergeRoute(app, {
  store: createSqliteSuiteRegistryStore(db),
  state: async (installationId, url, sha, change) => {
    if (!GITHUB_CONFIG) throw new HttpError(409, "The GitHub App is not configured for this deployment.");
    return setLinkedPullRequestState(GITHUB_CONFIG, installationId, url, sha, change);
  },
  readiness: async (installationId, url, sha) => {
    if (!GITHUB_CONFIG) throw new HttpError(409, "The GitHub App is not configured for this deployment.");
    return linkedPullRequestReadiness(GITHUB_CONFIG, installationId, url, sha);
  },
  update: async (installationId, url, sha) => {
    if (!GITHUB_CONFIG) throw new HttpError(409, "The GitHub App is not configured for this deployment.");
    return updateLinkedPullRequestBranch(GITHUB_CONFIG, installationId, url, sha);
  },
  merge: async (installationId, url, sha) => {
    if (!GITHUB_CONFIG) throw new HttpError(409, "The GitHub App is not configured for this deployment.");
    return mergeLinkedPullRequest(GITHUB_CONFIG, installationId, url, sha);
  }
});

app.get("/api/repro-runs/:id/pull-request-status", async (req, res) => {
  const row = db.prepare(
    "SELECT verification_pull_request_url FROM repro_runs WHERE id = ?"
  ).get(req.params.id) as Record<string, unknown> | undefined;
  if (!row) return res.status(404).json({ error: "Repro run not found." });
  res.json({ status: await localGitHubPullRequestStatus(String(row.verification_pull_request_url || "")) });
});

async function localGitHubPullRequestStatus(pullRequestUrl: string) {
  const settings = db.prepare("SELECT github_installation_id FROM settings WHERE id = 1").get() as Record<string, unknown>;
  const installationId = Number(settings.github_installation_id);
  if (!pullRequestUrl || !GITHUB_CONFIG || !Number.isSafeInteger(installationId) || installationId < 1) {
    return null;
  }
  return getGitHubPullRequestStatus(GITHUB_CONFIG, installationId, pullRequestUrl).catch((error) => {
    console.warn("Could not read GitHub pull request status", error);
    return null;
  });
}

app.get("/api/artifacts/:id", sendArtifact);

function sendArtifact(req: express.Request<{ id: string }>, res: express.Response, next: express.NextFunction) {
  try {
    const row = db.prepare("SELECT * FROM artifacts WHERE id = ?").get(req.params.id) as
      | Record<string, unknown>
      | undefined;
    if (!row) return res.status(404).json({ error: "Artifact not found." });
    const artifact = asArtifact(row);
    const fullPath = resolveStoragePath(artifact.storagePath);
    res.setHeader("Cache-Control", "no-store");
    res.type(artifact.mimeType || "application/octet-stream");
    if (req.query.download === "1") {
      res.attachment(artifact.filename);
    }
    // The path was already constrained to this deployment's data directory above. Allow hidden
    // ancestor directories so artifact downloads also work from task worktrees such as `.worktrees/`.
    res.sendFile(fullPath, { dotfiles: "allow" });
  } catch (error) {
    next(error);
  }
}

app.use("/api", (_req, res) => {
  res.status(404).json({ error: "API route not found." });
});

function signalReproProcess(child: ChildProcess, signal: NodeJS.Signals) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    // ponytail: Windows signals only the direct child; add taskkill tree support if local Windows runners are supported.
    if (process.platform !== "win32" && child.pid) process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

function stopReproProcess(child: ChildProcess) {
  const beforeStop = reproProcessBeforeStop.get(child);
  if (beforeStop) {
    reproProcessBeforeStop.delete(child);
    try {
      beforeStop();
    } catch (error) {
      console.error("Could not prepare repro process to stop:", error);
    }
  }
  try {
    signalReproProcess(child, "SIGTERM");
  } catch (error) {
    console.error("Could not stop repro process:", error);
  }
  const forceKill = setTimeout(() => {
    try {
      signalReproProcess(child, "SIGKILL");
    } catch (error) {
      console.error("Could not force-stop repro process:", error);
    }
  }, 5_000);
  forceKill.unref();
  child.once("exit", () => clearTimeout(forceKill));
}

function runReproProcess(
  reproRunId: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  beforeForceStop?: () => void
) {
  return new Promise<{ stdout: string; stderr: string; exitCode: number | null }>((resolve, reject) => {
    const child = spawn("pnpm", args, {
      cwd: ROOT_DIR,
      detached: process.platform !== "win32",
      env,
      stdio: ["ignore", "pipe", "pipe"]
    });
    reproProcesses.set(reproRunId, child);
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    const maxBuffer = 25 * 1024 * 1024;
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let outputExceeded = false;
    let timedOut = false;
    let settled = false;
    let forceStopDiagnostic = "";
    if (beforeForceStop) {
      reproProcessBeforeStop.set(child, () => {
        try {
          beforeForceStop();
        } catch (error) {
          forceStopDiagnostic = `Could not prepare repro recording for forced shutdown: ${error instanceof Error ? error.message : String(error)}`;
          throw error;
        }
      });
    }
    const timeout = setTimeout(() => {
      timedOut = true;
      stopReproProcess(child);
    }, timeoutMs);
    timeout.unref();

    const collect = (chunks: Buffer[], chunk: Buffer, stream: "stdout" | "stderr") => {
      if (outputExceeded) return;
      if (stream === "stdout") stdoutBytes += chunk.length;
      else stderrBytes += chunk.length;
      if (stdoutBytes > maxBuffer || stderrBytes > maxBuffer) {
        outputExceeded = true;
        stopReproProcess(child);
        return;
      }
      chunks.push(chunk);
    };
    child.stdout?.on("data", (chunk: Buffer) => collect(stdout, chunk, "stdout"));
    child.stderr?.on("data", (chunk: Buffer) => collect(stderr, chunk, "stderr"));
    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      reproProcesses.delete(reproRunId);
      reproProcessBeforeStop.delete(child);
      reject(error);
    });
    child.once("close", (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      reproProcesses.delete(reproRunId);
      reproProcessBeforeStop.delete(child);
      const diagnostics = [
        outputExceeded ? "Playwright output exceeded 25 MiB." : "",
        timedOut ? "Playwright exceeded the repro timeout." : "",
        forceStopDiagnostic,
        signal ? `Signal: ${signal}` : ""
      ].filter(Boolean).join("\n");
      resolve({
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: [Buffer.concat(stderr).toString("utf8"), diagnostics].filter(Boolean).join("\n"),
        exitCode: code
      });
    });
  });
}

function reproProcessEnvironment(): NodeJS.ProcessEnv {
  const allowed = [
    "PATH",
    "HOME",
    "USER",
    "LOGNAME",
    "LANG",
    "LC_ALL",
    "TZ",
    "TMPDIR",
    "TEMP",
    "TMP",
    "CI",
    "PLAYWRIGHT_BROWSERS_PATH",
    "PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH",
    "XDG_CACHE_HOME"
  ];
  return Object.fromEntries(
    allowed.flatMap((name) => process.env[name] === undefined ? [] : [[name, process.env[name]]])
  );
}

function reproRunIsFinished(reproRunId: string) {
  const row = db.prepare("SELECT finished_at FROM repro_runs WHERE id = ?").get(reproRunId) as
    | { finished_at?: unknown }
    | undefined;
  return Boolean(row?.finished_at);
}

async function runRepro(reproRunId: string) {
  try {
    const runRow = db.prepare("SELECT * FROM repro_runs WHERE id = ?").get(reproRunId) as
      | Record<string, unknown>
      | undefined;
    if (!runRow) return;
    db.prepare(`UPDATE repro_runs SET runner_status = 'running', runner_started_at = COALESCE(runner_started_at, ?)
      WHERE id = ? AND runner_status IN ('queued', 'starting')`).run(nowIso(), reproRunId);
    const run = asReproRun(runRow);
    const finding = getFinding(run.findingId);
    const settings = getSettings();
    if (!finding) {
      await finishRepro(reproRunId, {
        outcome: "failed_to_run",
        summary: "Finding no longer exists.",
        exitCode: null,
        error: "Finding no longer exists.",
        artifactIds: []
      });
      return;
    }
    if (!REPRO_EXECUTION_AVAILABLE) {
      await finishRepro(reproRunId, {
        outcome: "failed_to_run",
        summary: "Repro execution is disabled.",
        exitCode: null,
        error: "Enable repro execution in the deployment environment before running uploaded scripts.",
        artifactIds: []
      });
      return;
    }
    const selectedScriptArtifactId = run.reproScriptArtifactId || finding.activeReproScriptArtifactId;
    const script = selectedScriptArtifactId
      ? db.prepare("SELECT * FROM artifacts WHERE id = ? AND kind = 'repro_script'")
        .get(selectedScriptArtifactId) as Record<string, unknown> | undefined
      : undefined;
    if (!script) {
      await finishRepro(reproRunId, {
        outcome: "failed_to_run",
        summary: "No repro script is attached to this finding.",
        exitCode: null,
        error: "Missing repro script.",
        artifactIds: []
      });
      return;
    }

    let storageState = "";
    if (finding.requiresAuth) {
      if (!finding.authProfileId) {
        await finishRepro(reproRunId, {
          outcome: "failed_to_run",
          summary: "Authentication is required but no profile is assigned.",
          exitCode: null,
          error: "Assign a ready authentication profile to this finding.",
          artifactIds: []
        });
        return;
      }
      const profile = getAuthProfile(finding.authProfileId);
      if (!profile) {
        await finishRepro(reproRunId, {
          outcome: "failed_to_run",
          summary: "The assigned authentication profile no longer exists.",
          exitCode: null,
          error: "Assign another authentication profile to this finding.",
          artifactIds: []
        });
        return;
      }
      if (authProcesses.has(profile.id)) {
        await finishRepro(reproRunId, {
          outcome: "failed_to_run",
          summary: "Authentication is still in progress.",
          exitCode: null,
          error: "Close the authentication browser and wait for validation before running this repro.",
          artifactIds: []
        });
        return;
      }
      const validatedProfile = await validateAuthProfile(profile);
      if (validatedProfile.status !== "ready") {
        await finishRepro(reproRunId, {
          outcome: "failed_to_run",
          summary: validatedProfile.status === "expired" ? "Authentication has expired." : "Authentication is not ready.",
          exitCode: null,
          error: validatedProfile.error || "Reauthenticate the assigned profile.",
          artifactIds: []
        });
        return;
      }
      storageState = authStatePath(profile.id);
    }

    if (reproRunIsFinished(reproRunId)) return;

    const scriptArtifact = asArtifact(script);
    const timeoutSeconds = Math.min(settings.reproTimeoutSeconds, MAX_REPRO_TIMEOUT_SECONDS);
    const runDir = path.join(RUN_ARTIFACT_DIR, reproRunId);
    const outputDir = path.join(runDir, "playwright-output");
    const resultPath = path.join(runDir, "result.json");
    const videoStartPath = path.join(runDir, "video-start.txt");
    const stdoutPath = path.join(runDir, "stdout.log");
    const stderrPath = path.join(runDir, "stderr.log");
    fs.mkdirSync(runDir, { recursive: true });
    const scriptContent = fs.readFileSync(resolveStoragePath(scriptArtifact.storagePath));
    const expectedReproStepCount = reproStepNumbers(scriptContent.toString("utf8")).length
      ? finding.reproSteps.length
      : 0;
    const scriptPath = prepareReproScript(scriptContent, scriptArtifact.filename, runDir);

    let stdout = "";
    let stderr = "";
    let exitCode: number | null = 0;
    let recording: Awaited<ReturnType<typeof startReproRecording>> | undefined;
    let useNativeVideo = FORCE_NATIVE_REPRO_VIDEO;
    try {
      if (!useNativeVideo) {
        try {
          recording = await startReproRecording(runDir);
        } catch (error) {
          if (!isMissingCaptureExecutableError(error)) throw error;
          useNativeVideo = true;
        }
      }
      if (reproRunIsFinished(reproRunId)) return;
      const result = await runReproProcess(reproRunId, [
        "exec",
        "playwright",
        "test",
        scriptPath,
        "--config",
        path.join(ROOT_DIR, "playwright.repro.config.ts")
      ], {
        ...reproProcessEnvironment(),
        QA_FINDING_ID: finding.id,
        QA_REPRO_RUN_ID: reproRunId,
        QA_REPRO_RESULT_PATH: resultPath,
        QA_REPRO_VIDEO_START_PATH: videoStartPath,
        QA_REPRO_OUTPUT_DIR: outputDir,
        QA_REPRO_TEST_DIR: runDir,
        QA_REPRO_TIMEOUT_SECONDS: String(timeoutSeconds),
        QA_REPRO_VIDEO_WIDTH: String(REPRO_VIDEO_CONFIG.width),
        QA_REPRO_VIDEO_HEIGHT: String(REPRO_VIDEO_CONFIG.height),
        APP_BASE_URL: run.verificationTargetUrl || finding.appBaseUrl || settings.appBaseUrl || originFromUrl(finding.url) || "",
        ...(recording ? { DISPLAY: recording.display } : {}),
        ...(useNativeVideo ? { QA_REPRO_USE_NATIVE_VIDEO: "1" } : {}),
        PLAYWRIGHT_STORAGE_STATE: storageState
      }, (timeoutSeconds + REPRO_SHUTDOWN_GRACE_SECONDS) * 1000, () => recordVideoEnd(videoStartPath));
      stdout = result.stdout;
      stderr = result.stderr;
      exitCode = result.exitCode;
    } catch (error) {
      const execError = error as Error & { stdout?: string; stderr?: string; code?: number | string; signal?: string };
      stdout = execError.stdout || "";
      stderr = execError.stderr || execError.message;
      exitCode = typeof execError.code === "number" ? execError.code : null;
      if (execError.signal && !stderr.includes(execError.signal)) stderr += `\nSignal: ${execError.signal}`;
    } finally {
      if (recording) {
        try {
          await recording.stop(outputDir);
        } catch (error) {
          stderr = [stderr, `Video recording failed: ${error instanceof Error ? error.message : String(error)}`]
            .filter(Boolean).join("\n");
          exitCode = null;
        }
      }
    }

    if (recording) {
      const trimDiagnostics = await trimRecordedVideos(outputDir, videoStartPath, recording.readyAt);
      stderr = [stderr, ...trimDiagnostics].filter(Boolean).join("\n");
    }
    let stepTimingError = "";
    try {
      writeReproStepTimingArtifact(outputDir, videoStartPath, expectedReproStepCount, Boolean(recording));
    } catch (error) {
      stepTimingError = error instanceof Error ? error.message : String(error);
      stderr = [stderr, `Repro step timing failed: ${stepTimingError}`].filter(Boolean).join("\n");
    }

    let result = readReproResult(resultPath, stdout, stderr);
    result = withReproStepTimingError(result, stepTimingError);
    const previousVideoRunRow = db.prepare(`SELECT previous.* FROM repro_runs previous
      WHERE previous.finding_id = ? AND previous.id != ? AND previous.finished_at IS NOT NULL
        AND EXISTS (SELECT 1 FROM artifacts
          WHERE repro_run_id = previous.id AND kind = 'video' AND size_bytes > 0)
      ORDER BY previous.finished_at DESC, previous.started_at DESC
      LIMIT 1`).get(finding.id, reproRunId) as Record<string, unknown> | undefined;
    const retainMedia = shouldRetainReproVideo(
      { ...run, outcome: result.outcome, summary: result.summary, error: result.error },
      previousVideoRunRow ? asReproRun(previousVideoRunRow) : null
    );
    const validationVideoProduced = run.validationPurpose
      ? fs.existsSync(outputDir) && walkFiles(outputDir).some((fullPath) =>
          [".webm", ".mp4"].includes(path.extname(fullPath).toLowerCase()) && fs.statSync(fullPath).size > 0)
      : undefined;
    const artifactIds: string[] = [];
    if (stdout.trim()) {
      fs.writeFileSync(stdoutPath, stdout);
      artifactIds.push(insertFileArtifact(reproRunId, "stdout", stdoutPath, "text/plain"));
    }
    if (stderr.trim()) {
      fs.writeFileSync(stderrPath, stderr);
      artifactIds.push(insertFileArtifact(reproRunId, "stderr", stderrPath, "text/plain"));
    }
    artifactIds.push(...collectRunArtifacts(reproRunId, outputDir, retainMedia));
    if (
      run.verificationPullRequestUrl &&
      (result.outcome === "reproduced" || result.outcome === "not_reproduced") &&
      !db.prepare(`SELECT id FROM artifacts
        WHERE repro_run_id = ? AND kind = 'video' AND size_bytes > 0 LIMIT 1`).get(reproRunId)
    ) {
      result = {
        outcome: "inconclusive",
        summary: "Fix verification did not produce a video.",
        error: "A conclusive fix verification must include a non-empty runner video."
      };
    }
    const finished = await finishRepro(reproRunId, {
      outcome: result.outcome,
      summary: result.summary,
      exitCode,
      error: result.error,
      artifactIds,
      videoProduced: validationVideoProduced
    });
    if (!finished && artifactIds.length) {
      db.prepare("UPDATE repro_runs SET created_artifacts = ? WHERE id = ? AND outcome = 'cancelled'").run(JSON.stringify(artifactIds), reproRunId);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await finishRepro(reproRunId, {
      outcome: "failed_to_run",
      summary: "The repro runner crashed.",
      exitCode: null,
      error: message,
      artifactIds: []
    });
  }
}

function missingReproResultError(stdout: string, stderr: string) {
  const diagnostics = [stdout, stderr].map((value) => value.trim()).filter(Boolean).join("\n\n");
  return diagnostics
    ? `Missing structured result file. Runner diagnostics:\n${diagnostics.slice(-8_000)}`
    : "Missing structured result file.";
}

function readReproResult(resultPath: string, stdout = "", stderr = ""): { outcome: ExecutedReproOutcome; summary: string; error: string | null } {
  if (!fs.existsSync(resultPath)) {
    return {
      outcome: "failed_to_run",
      summary: "Repro script did not write QA_REPRO_RESULT_PATH.",
      error: missingReproResultError(stdout, stderr)
    };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(resultPath, "utf8")) as {
      outcome?: string;
      summary?: string;
      error?: string | null;
    };
    if (parsed.outcome === "failed_to_run") {
      return {
        outcome: "inconclusive",
        summary: parsed.summary || "Repro script reported a runner-owned outcome.",
        error: [
          "Repro scripts cannot report failed_to_run; use inconclusive for script-level setup, result, or cleanup failures.",
          parsed.error || ""
        ].filter(Boolean).join("\n")
      };
    }
    if (!parsed.outcome || !scriptOutcomes.has(parsed.outcome as ExecutedReproOutcome)) {
      return {
        outcome: "failed_to_run",
        summary: "Repro result used an unsupported outcome.",
        error: parsed.outcome || "Missing outcome."
      };
    }
    return {
      outcome: parsed.outcome as ExecutedReproOutcome,
      summary: parsed.summary || "Repro run finished.",
      error: parsed.error || null
    };
  } catch (error) {
    return {
      outcome: "failed_to_run",
      summary: "Repro result file was not valid JSON.",
      error: error instanceof Error ? error.message : String(error)
    };
  }
}

function originFromUrl(url: string | null) {
  if (!url) return null;
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

function insertFileArtifact(reproRunId: string, kind: ArtifactKind, fullPath: string, mimeType: string | null) {
  const stat = fs.statSync(fullPath);
  return insertArtifact({
    reproRunId,
    kind,
    filename: path.basename(fullPath),
    mimeType,
    sizeBytes: stat.size,
    storagePath: toStoragePath(fullPath)
  });
}

function collectRunArtifacts(reproRunId: string, dir: string, retainMedia = true) {
  const artifactIds: string[] = [];
  if (!fs.existsSync(dir)) return artifactIds;
  for (const fullPath of walkFiles(dir)) {
    if (/^page_[0-9a-f]{32}-\d+\.jpeg$/i.test(path.basename(fullPath))) continue;
    const ext = path.extname(fullPath).toLowerCase();
    if (ext === ".webm" || ext === ".mp4") {
      if (retainMedia) {
        artifactIds.push(insertFileArtifact(reproRunId, "video", fullPath, ext === ".mp4" ? "video/mp4" : "video/webm"));
      } else {
        fs.rmSync(fullPath, { force: true });
      }
    } else if (ext === ".zip") {
      artifactIds.push(insertFileArtifact(reproRunId, "trace", fullPath, "application/zip"));
    } else if ([".png", ".jpg", ".jpeg", ".webp"].includes(ext)) {
      if (retainMedia) {
        artifactIds.push(insertFileArtifact(reproRunId, "screenshot", fullPath, `image/${ext.slice(1).replace("jpg", "jpeg")}`));
      } else {
        fs.rmSync(fullPath, { force: true });
      }
    } else if (path.basename(fullPath) === "repro-step-timings.json") {
      artifactIds.push(insertFileArtifact(reproRunId, "repro_step_timing", fullPath, "application/json"));
    }
  }
  return artifactIds;
}

function walkFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...walkFiles(fullPath));
    if (entry.isFile()) files.push(fullPath);
  }
  return files;
}

async function finishRepro(
  reproRunId: string,
  input: {
    outcome: ReproOutcome;
    summary: string;
    exitCode: number | null;
    error: string | null;
    artifactIds: string[];
    videoProduced?: boolean;
  }
) {
  const conclusiveOutcome = input.outcome === "reproduced" || input.outcome === "not_reproduced"
    ? input.outcome
    : null;
  const lifecycle = conclusiveOutcome ? db.prepare(`SELECT findings.id, findings.status,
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
    FROM findings JOIN repro_runs ON repro_runs.finding_id = findings.id
    WHERE repro_runs.id = ? AND repro_runs.validation_purpose IS NULL
      AND findings.last_repro_run_id = ?`).get(reproRunId, reproRunId) as {
        id: string;
        status: FindingStatus;
        verified_remediation_pull_request_url: string | null;
      } | undefined : undefined;
  const remediationPullRequestUrl = String(lifecycle?.verified_remediation_pull_request_url || "");
  const remediationMergeState = !remediationPullRequestUrl
    ? "none"
    : lifecycle?.status === "fixed" && conclusiveOutcome === "reproduced" &&
        await localGitHubPullRequestStatus(remediationPullRequestUrl) === "merged"
      ? "merged"
      : "unconfirmed";
  const result = db.prepare(
    `UPDATE repro_runs
     SET finished_at = ?, outcome = ?, summary = ?, exit_code = ?, error = ?, created_artifacts = ?, runner_status = 'finished'
     WHERE id = ? AND finished_at IS NULL`
  ).run(
    nowIso(),
    input.outcome,
    input.summary,
    input.exitCode,
    input.error,
    JSON.stringify(input.artifactIds),
    reproRunId
  );
  const finished = Number(result.changes) > 0;
  if (finished) {
    if (lifecycle && conclusiveOutcome) {
      const nextStatus = findingStatusAfterCanonicalRepro(
        lifecycle.status,
        conclusiveOutcome,
        remediationMergeState
      );
      if (nextStatus !== lifecycle.status) {
        const timestamp = nowIso();
        const statusChanged = inImmediateTransaction(() => {
          const update = db.prepare(
            "UPDATE findings SET status = ?, updated_at = ? WHERE id = ? AND status = ? AND last_repro_run_id = ?"
          ).run(nextStatus, timestamp, lifecycle.id, lifecycle.status, reproRunId);
          if (Number(update.changes)) {
            insertFindingActivity({
              findingId: lifecycle.id,
              kind: "status_changed",
              actor: reproActivityActor,
              fromValue: lifecycle.status,
              toValue: nextStatus,
              dedupeKey: `repro-status:${reproRunId}:${nextStatus}`,
              createdAt: timestamp
            });
            enqueueLinearIssueStatus(lifecycle.id, timestamp);
            enqueueGitHubIssueSync(lifecycle.id, timestamp);
          }
          return Number(update.changes) > 0;
        });
        if (statusChanged) {
          scheduleLinearIssueStatusDrain();
          scheduleGitHubIssueSyncDrain();
        }
        if (statusChanged && lifecycle.status === "fixed" && conclusiveOutcome === "reproduced") {
          const finding = getFinding(lifecycle.id);
          if (finding) {
            const bugsprayUrl = `${PUBLIC_URL || `http://127.0.0.1:${PORT}`}${findingPath(finding.publicNumber)}`;
            void tryNotifySlackFinding(lifecycle.id, finding, bugsprayUrl, "regression");
          }
        }
      }
    }
    completeLocalReproValidation(reproRunId, input.outcome, input.videoProduced);
    // Result persistence is critical; failed notification enqueueing is recovered by the logged reconciliation loop.
    void slackRetests.wake(reproRunId).catch(error => console.error("Slack retest completion enqueue failed", error));
  }
  return finished;
}

function completeLocalReproValidation(reproRunId: string, outcome: ReproOutcome, videoProduced?: boolean) {
  const run = db.prepare("SELECT * FROM repro_runs WHERE id = ?").get(reproRunId) as Record<string, unknown> | undefined;
  if (!run || !["submission", "replacement"].includes(String(run.validation_purpose || ""))) return;
  const findingId = String(run.finding_id);
  const validationPurpose = String(run.validation_purpose) as "submission" | "replacement";
  const expectedOutcome = String(run.validation_expected_outcome) as "reproduced" | "not_reproduced";
  const queueFollowUpValidation = (platformRetry: 0 | 1) => queueLocalValidationRun(
    findingId, String(run.repro_script_artifact_id), Number(run.validation_attempt),
    validationPurpose, expectedOutcome, platformRetry
  );
  const acceptedOutcome = validationPurpose === "replacement"
    ? outcome === "reproduced" || outcome === "not_reproduced"
    : outcome === expectedOutcome;
  if (acceptedOutcome) {
    const video = videoProduced ?? Boolean(db.prepare(`SELECT id FROM artifacts
      WHERE repro_run_id = ? AND kind = 'video' AND size_bytes > 0 LIMIT 1`).get(reproRunId));
    if (!video) {
      db.prepare(`UPDATE repro_runs SET outcome = 'inconclusive', summary = ?, error = ? WHERE id = ?`).run(
        validationPurpose === "submission"
          ? "Validation did not produce a video."
          : "Updated repro script validation did not produce a video.",
        "A passing repro script validation must include a non-empty video artifact.",
        reproRunId
      );
      if (validationPurpose === "submission") {
        db.prepare(`UPDATE findings SET repro_validation_status = 'action_required', updated_at = ?
          WHERE id = ? AND repro_validation_status = 'pending'`).run(nowIso(), findingId);
      }
      return;
    }
    const prior = db.prepare(`SELECT outcome FROM repro_runs
      WHERE id != ? AND finding_id = ? AND repro_script_artifact_id = ?
        AND validation_attempt = ? AND validation_purpose = ?
        AND validation_expected_outcome = ?
        AND outcome IN ('reproduced', 'not_reproduced')
        AND EXISTS (SELECT 1 FROM artifacts
          WHERE repro_run_id = repro_runs.id AND kind = 'video' AND size_bytes > 0)
      LIMIT 1`).get(
        reproRunId,
        findingId,
        String(run.repro_script_artifact_id),
        Number(run.validation_attempt),
        validationPurpose,
        expectedOutcome
      ) as { outcome: ReproOutcome } | undefined;
    if (!prior) {
      queueFollowUpValidation(0);
      return;
    }
    if (prior.outcome !== outcome) return;
    if (validationPurpose === "replacement") {
      db.prepare(`UPDATE findings
        SET active_repro_script_artifact_id = ?, last_repro_run_id = ?, updated_at = ?
        WHERE id = ? AND status NOT IN ('dismissed', 'duplicate')`)
        .run(String(run.repro_script_artifact_id), reproRunId, nowIso(), findingId);
      return;
    }
    const previousStatus = getFinding(findingId)?.status;
    const publishedAt = nowIso();
    const published = inImmediateTransaction(() => {
      const result = db.prepare(`UPDATE findings
        SET repro_validation_status = 'passed', status = 'open', active_repro_script_artifact_id = ?, updated_at = ?
        WHERE id = ? AND repro_validation_status = 'pending'`).run(
          String(run.repro_script_artifact_id),
          publishedAt,
          findingId
        );
      if (Number(result.changes) && previousStatus && previousStatus !== "open") {
        insertFindingActivity({
          findingId,
          kind: "status_changed",
          actor: reproActivityActor,
          fromValue: previousStatus,
          toValue: "open",
          dedupeKey: `repro-status:${reproRunId}:open`,
          createdAt: publishedAt
        });
      }
      if (Number(result.changes)) enqueueLinearIssueStatus(findingId, publishedAt);
      if (Number(result.changes)) enqueueGitHubIssueSync(findingId, publishedAt);
      return result;
    });
    if (Number(published.changes)) {
      scheduleLinearIssueStatusDrain();
      scheduleGitHubIssueSyncDrain();
      const finding = getFinding(findingId);
      if (finding) {
        const bugsprayUrl = `${PUBLIC_URL || `http://127.0.0.1:${PORT}`}${findingPath(finding.publicNumber)}`;
        void tryCreateAutomaticIssues(finding, bugsprayUrl).then(() =>
          tryNotifySlackFinding(findingId, finding, bugsprayUrl)
        );
      }
    }
    return;
  }
  if (outcome === "failed_to_run" && Number(run.platform_retry || 0) === 0) {
    queueFollowUpValidation(1);
    return;
  }
  if (validationPurpose === "replacement") return;
  db.prepare(`UPDATE findings SET repro_validation_status = ?, updated_at = ?
    WHERE id = ? AND repro_validation_status = 'pending'`).run(
    outcome === "failed_to_run" ? "platform_error" : "action_required",
    nowIso(),
    findingId
  );
}

app.use((error: unknown, req: express.Request, res: express.Response, _next: express.NextFunction) => {
  const status = (error as Error & { status?: number }).status || 500;
  res.status(status).json(apiErrorResponse(error, status, req, ingestionGuide));
});

if (process.env.QA_SUITE_API_ONLY === "1") {
  // API self-checks do not need Vite or static assets.
} else if (IS_PRODUCTION) {
  const webRoot = path.join(ROOT_DIR, "dist", "web");
  if (!fs.existsSync(path.join(webRoot, "index.html"))) {
    throw new Error("Production web assets are missing. Run pnpm build before starting bugspray.");
  }
  app.use(express.static(webRoot));
  app.get("/{*splat}", (_req, res) => res.sendFile(path.join(webRoot, "index.html")));
} else {
  const vite = await createViteServer({
    configFile: path.join(ROOT_DIR, "vite.config.ts"),
    server: {
      middlewareMode: true,
      fs: {
        allow: [path.join(ROOT_DIR, "apps"), path.join(ROOT_DIR, "node_modules")],
        // Setting deny replaces Vite's defaults, so preserve them before adding SQLite.
        deny: [".env", ".env.*", "*.{crt,pem}", "**/.git/**", "**/qa.sqlite*", "**/auth-profiles/**"]
      }
    },
    appType: "spa"
  });
  app.use(vite.middlewares);
}

scheduleLinearIssueStatusDrain();
const linearStatusSyncInterval = setInterval(scheduleLinearIssueStatusDrain, 30_000);
linearStatusSyncInterval.unref();
scheduleGitHubIssueSyncDrain();
const githubIssueSyncInterval = setInterval(scheduleGitHubIssueSyncDrain, 30_000);
githubIssueSyncInterval.unref();

const httpServer = app.listen(PORT, HOST, () => {
  console.log(`Agent QA listening at http://${HOST}:${PORT}`);
  console.log(`Ingestion API: http://${HOST}:${PORT}/api`);
});

function shutdown(signal: string) {
  console.log(`Received ${signal}; shutting down.`);
  clearInterval(linearStatusSyncInterval);
  for (const child of authProcesses.values()) child.kill("SIGTERM");
  for (const child of reproProcesses.values()) stopReproProcess(child);
  const deadline = setTimeout(() => process.exit(1), 10_000);
  deadline.unref();
  httpServer.close(() => {
    clearTimeout(deadline);
    db.close();
    process.exit(0);
  });
}

process.once("SIGINT", () => shutdown("SIGINT"));
process.once("SIGTERM", () => shutdown("SIGTERM"));
