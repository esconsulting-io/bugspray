export const RUNNER_TOKEN_TTL_SECONDS = 15 * 60;
// Keep one of the five container slots free for teardown and deployment overlap.
export const RUNNER_ACTIVE_LIMIT = 4;
export const DISCOVERY_ACTIVE_LIMIT = 3;
export const MCP_ACTIVITY_RECENT_LIMIT = 100;
export const AGENT_FEEDBACK_RECENT_LIMIT = 100;
export const MCP_SETTABLE_FINDING_STATUSES = ["open", "in_progress", "fixed", "dismissed", "duplicate"] as const;
export const FINDING_ANALYSIS_CONFIDENCES = ["low", "medium", "high"] as const;

export type FindingStatus = "open" | "in_progress" | "fixed" | "dismissed" | "duplicate" | "needs_review";

export type FindingAnalysisConfidence = (typeof FINDING_ANALYSIS_CONFIDENCES)[number];

export type ReproValidationStatus = "not_required" | "pending" | "passed" | "action_required" | "platform_error";

export type ReproValidationPurpose = "submission" | "replacement";

export type ReproScriptReplacementStatus = "not_requested" | "pending" | "passed" | "rejected" | "action_required" | "platform_error";

export type ReproOutcome = "reproduced" | "not_reproduced" | "inconclusive" | "failed_to_run" | "cancelled" | "not_run";

export type ReproRunStatus = "queued" | "starting" | "running" | "finished";

export type AuthProfileStatus = "not_authenticated" | "authenticating" | "ready" | "expired" | "invalid";

export type AuthProfile = {
  id: string;
  name: string;
  loginUrl: string;
  verifyUrl: string;
  status: AuthProfileStatus;
  automaticReauthConfigured: boolean;
  automaticReauthOrigins: string[];
  automaticReauthBlockedUntil: string | null;
  /** Origin patterns a discovery session may override the application origin to. Empty forbids overrides. */
  previewOriginPatterns: string[];
  activeFindingCount: number;
  lastValidatedAt: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
};

export type ArtifactKind =
  | "video"
  | "download_video"
  | "screenshot"
  | "trace"
  | "console_log"
  | "network_log"
  | "repro_script"
  | "repro_step_timing"
  | "stdout"
  | "stderr"
  | "other";

export type Finding = {
  id: string;
  publicNumber: number;
  title: string;
  description: string;
  analysis: string | null;
  analysisConfidence: FindingAnalysisConfidence | null;
  url: string | null;
  severity: number;
  status: FindingStatus;
  assigneeEmail: string | null;
  reproValidationStatus: ReproValidationStatus;
  activeReproScriptArtifactId: string | null;
  falsePositiveFeedback: string | null;
  reproSteps: string[];
  tags: string[];
  agentName: string | null;
  sourceRunId: string | null;
  appBaseUrl: string | null;
  requiresAuth: boolean;
  authProfileId: string | null;
  notifySlack: boolean | null;
  createdAt: string;
  updatedAt: string;
  archivedAt?: string | null;
  lastReproRunId: string | null;
  linearIssueId: string | null;
  linearIssueIdentifier: string | null;
  linearIssueUrl: string | null;
  githubIssueNumber: number | null;
  githubIssueUrl: string | null;
  latestOutcome?: ReproOutcome | null;
  latestRunnerStatus?: ReproRunStatus | null;
  latestReproAt?: string | null;
  artifactCount?: number;
  hasReproScript?: boolean;
};

export type FindingListResponse = {
  findings: Finding[];
  pagination?: {
    page: number;
    pageSize: number;
    total: number;
    totalPages: number;
  };
  tags?: string[];
};

export type LinearIssueLink = {
  id: string;
  identifier: string;
  url: string;
};

export type LinearTeam = {
  id: string;
  key: string;
  name: string;
};

export type GitHubIssueLink = {
  number: number;
  url: string;
};

export type GitHubPullRequestStatus = "draft" | "open" | "closed" | "merged";

export type PullRequestDiffFile = { path: string; additions: number; deletions: number; diffUrl: string };
export type PullRequestDiffStat = { files: number; additions: number; deletions: number; entries: PullRequestDiffFile[] };
export type PullRequestDiff = Record<"implementation" | "tests" | "documentation", PullRequestDiffStat>;
export type PullRequestChecks = { passed: number; failed: number; pending: number; skipped: number; cancelled: number; unknown: number };

export type PullRequestCheck = {
  id: string; name: string; status: string; category: keyof PullRequestChecks;
  url: string | null; app: string | null; required: boolean; description: string | null;
};
export type PullRequestCheckDetails = { items: PullRequestCheck[]; total: number; truncated: boolean };

/** GitHub owns eligibility; linked verification remains bound to its original commit after branch updates. */
export interface LinkedPullRequestReadiness {
  pullRequestState: GitHubPullRequestStatus;
  diff: PullRequestDiff | null;
  checks: PullRequestChecks | null;
  checkDetails: PullRequestCheckDetails | null;
  state: "ready" | "behind" | "conflicts" | "blocked" | "checks_not_passing" | "checking" | "draft" | "closed" | "merged" | "unprotected";
  reviewDecision: "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED" | null;
  headSha: string;
  baseBranch: string;
  linkedHeadMatches: boolean;
  canMerge: boolean;
  canUpdate: boolean;
}

export type GitHubRepository = {
  id: number;
  fullName: string;
  private: boolean;
};

export type GitHubCheckRunStatus = "queued" | "in_progress" | "completed";

export type GitHubCheckRunConclusion =
  | "success"
  | "failure"
  | "neutral"
  | "cancelled"
  | "timed_out"
  | "action_required";

export type GitHubCheckRun = {
  id: number;
  url: string;
};

export type PrRunTriggerSource = "label" | "comment";

export type PrRunStatus = "queued" | "running" | "completed" | "cancelled";

export type PrRunRouteCoverage = "covered" | "partial" | "not_covered";

/** Why a changed file reaches a route: the import chain that connects the two. */
export type PrRunImpactReason = {
  changedFile: string;
  componentFile: string | null;
  via: string;
  distance: number;
  chain: string[];
};

export type PrRunImpactedRoute = {
  path: string;
  name: string | null;
  changedFiles: string[];
  reasons: PrRunImpactReason[];
  weight: number;
  budgetShare: number;
};

export type PrRunUncoveredChange = {
  file: string;
  classification: string;
  reason: string;
};

/**
 * Impact analysis output as the gate stores it. The analysis itself runs where a checkout
 * exists, so this is the contract that crosses that boundary; the gate reads `coverage` to
 * decide whether a pass is even available, and `routePaths` to resolve a finding URL the way
 * the router would.
 */
export type PrRunImpact = {
  coverage: PrRunRouteCoverage;
  routePaths: string[];
  impactedRoutes: PrRunImpactedRoute[];
  uncoveredChanges: PrRunUncoveredChange[];
  changedFiles: string[];
  warnings: string[];
};

export type PrRunFindingRelationship = "replayed" | "discovered";

export type PrRunFindingLink = {
  findingId: string;
  relationship: PrRunFindingRelationship;
};

/**
 * How the gate acted on one selected finding. `pending` is the state every selected finding is
 * written in before any replay starts, so a run is never settled on a half-written selection.
 */
export type PrRunReplaySelection = "pending" | "replayed" | "uncovered" | "blocked" | "skipped";

/**
 * What one selected finding did on the preview. `regressed` is the only blocking outcome:
 * the finding was fixed when the gate selected it and the pull request brought it back.
 * `uncovered` and `blocked` are reported rather than counted as passes.
 *
 * `skipped` is a finding the gate chose not to replay because the run reached its replay cap. It
 * is not a failure to get a verdict but a decision not to ask for one, so it does not on its own
 * keep the run from a pass -- unless the finding was `fixed`, which is the one status that could
 * have regressed, and which the conclusion rules turn into a terminal neutral.
 */
export type PrRunReplayOutcome =
  | "regressed"
  | "reproduced"
  | "not_reproduced"
  | "inconclusive"
  | "uncovered"
  | "blocked"
  | "skipped"
  | "pending";

export type PrRunReplay = {
  findingId: string;
  findingNumber: number;
  findingTitle: string;
  findingUrl: string | null;
  routePath: string;
  selectedStatus: FindingStatus;
  selection: PrRunReplaySelection;
  reproRunId: string | null;
  reason: string | null;
  outcome: PrRunReplayOutcome;
  createdAt: string;
};

export type PrRun = {
  id: string;
  repositoryId: number;
  repository: string;
  pullRequestNumber: number;
  pullRequestUrl: string;
  headSha: string;
  triggerSource: PrRunTriggerSource;
  triggeredBy: string | null;
  status: PrRunStatus;
  conclusion: GitHubCheckRunConclusion | null;
  previewUrl: string | null;
  checkRunId: number | null;
  checkRunUrl: string | null;
  impact: PrRunImpact | null;
  summary: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  reproRunIds: string[];
  findings: PrRunFindingLink[];
};

export type PrRunDetail = PrRun & {
  replays: PrRunReplay[];
};

export type SlackChannel = {
  id: string;
  name: string;
};

export const TENANT_ROLES = ["owner", "admin", "reviewer", "read_only"] as const;
export type TenantRole = (typeof TENANT_ROLES)[number];

export function isTenantRole(value: unknown): value is TenantRole {
  return typeof value === "string" && TENANT_ROLES.some((role) => role === value);
}

export type TenantMember = {
  email: string;
  role: TenantRole;
  createdAt: string;
  updatedAt: string;
};

export type FindingActivityActorType = "user" | "service" | "system";
export type FindingActivityKind = "comment" | "status_changed" | "severity_changed" | "assignee_changed";

export type FindingActivityActor = {
  type: FindingActivityActorType;
  id: string;
  name: string;
};

export type FindingActivity = {
  id: string;
  findingId: string;
  kind: FindingActivityKind;
  actorType: FindingActivityActorType;
  actorId: string;
  actorName: string;
  fromValue: string | null;
  toValue: string | null;
  body: string | null;
  createdAt: string;
};

export type ServiceTokenScope = "read" | "submit" | "auth_state" | "mcp";

export type ServiceToken = {
  id: string;
  name: string;
  scopes: ServiceTokenScope[];
  expiresAt: string | null;
  revokedAt: string | null;
  lastUsedAt: string | null;
  createdBy: string;
  createdAt: string;
};

export type Artifact = {
  id: string;
  findingId: string | null;
  reproRunId: string | null;
  kind: ArtifactKind;
  filename: string;
  mimeType: string | null;
  sizeBytes: number;
  storagePath: string;
  createdAt: string;
  url: string;
};

export type ReproRun = {
  id: string;
  findingId: string;
  queuedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  outcome: ReproOutcome | null;
  runnerStatus?: ReproRunStatus;
  retryAt?: string | null;
  queuePosition: number | null;
  activeWorkers: number | null;
  workerCapacity: number | null;
  summary: string | null;
  exitCode: number | null;
  error: string | null;
  createdArtifacts: string[];
  reproScriptArtifactId: string | null;
  validationAttempt: number | null;
  validationPurpose: ReproValidationPurpose | null;
  validationExpectedOutcome: "reproduced" | "not_reproduced" | null;
  platformRetry: number;
  verificationPullRequestUrl: string | null;
  verificationCommitSha: string | null;
  verificationTargetUrl: string | null;
  reproStepTimings?: ReproStepTiming[];
  artifacts?: Artifact[];
};

export type ReproStepTiming = {
  index: number;
  startMs: number;
};

export type ConsoleLogEntry = {
  timestamp?: string;
  level: "log" | "info" | "warning" | "error";
  text: string;
  location?: {
    url?: string;
    lineNumber?: number;
    columnNumber?: number;
  };
};

export type NetworkLogEntry = {
  timestamp?: string;
  method: string;
  url: string;
  status?: number;
  statusText?: string;
  requestHeaders?: Record<string, string>;
  responseHeaders?: Record<string, string>;
  requestBody?: string;
  responseBodyPreview?: string;
  failed?: boolean;
  failureText?: string;
  durationMs?: number;
};

export type FindingDetail = Finding & {
  /** Closest strictly older published finding with status open, or null at the end. */
  nextOpenFinding: Pick<Finding, "publicNumber" | "title"> | null;
  activity: FindingActivity[];
  artifacts: Artifact[];
  reproRuns: ReproRun[];
  latestReproRun: ReproRun | null;
  reproReplacementStatus: ReproScriptReplacementStatus;
  latestReproReplacementRun: ReproRun | null;
  consoleEntries: ConsoleLogEntry[];
  networkEntries: NetworkLogEntry[];
};

export type FindingStatusDetail = Pick<Finding,
  | "id"
  | "publicNumber"
  | "status"
  | "reproValidationStatus"
  | "activeReproScriptArtifactId"
  | "lastReproRunId"
  | "archivedAt"
  | "updatedAt"
> & {
  latestReproRun: ReproRun | null;
  reproReplacementStatus: ReproScriptReplacementStatus;
  latestReproReplacementRun: ReproRun | null;
};

export type Settings = {
  appBaseUrl: string;
  reportMissingFeatures: boolean;
  mcpActivityAvailable: boolean;
  mcpOauthAvailable: boolean;
  reproExecutionAvailable: boolean;
  localAuthBrowserAvailable: boolean;
  automaticReauthAvailable: boolean;
  reproTimeoutSeconds: number;
  linearAppAvailable: boolean;
  linearConnected: boolean;
  linearWorkspaceName: string;
  linearTeamId: string;
  linearTeamName: string;
  autoCreateLinearIssues: boolean;
  githubAppAvailable: boolean;
  githubReconnectAvailable?: boolean;
  githubConnected: boolean;
  githubAccount: string;
  githubRepositoryId: number | null;
  githubRepository: string;
  autoCreateGitHubIssues: boolean;
  /** `{number}` is substituted with the pull request number. Empty when no template is configured. */
  prPreviewUrlTemplate: string;
  slackAppAvailable: boolean;
  slackConnected: boolean;
  slackTeamName: string;
  slackChannelId: string | null;
  slackChannelName: string;
};

export type McpOAuthAuthorizationRequest = {
  requestId: string;
  clientName: string;
  redirectOrigin: string;
  actorName: string;
  actorRole: TenantRole;
  tenantName: string;
};

export type IngestionOutcome = "success" | "schema_error" | "upload_error" | "server_error";

export type IngestionEvent = {
  id: string;
  createdAt: string;
  outcome: IngestionOutcome;
  agentName: string | null;
  sourceRunId: string | null;
  findingId: string | null;
  error: string | null;
  details: string[];
  metadataTitle: string | null;
  metadataFields: string[];
  artifactCount: number;
};

export type IngestionStats = {
  total: number;
  successes: number;
  errors: number;
  successRate: number;
  errorRate: number;
  byOutcome: Record<IngestionOutcome, number>;
  reproValidation: {
    findings: number;
    firstAttemptReproduced: number;
    firstAttemptActionRequired: number;
    agentRetries: number;
    secondAttemptReproduced: number;
    platformRetries: number;
    platformErrors: number;
  };
  recentEvents: IngestionEvent[];
};

export type IngestionMetrics = Omit<IngestionStats, "recentEvents">;

export type OperationalHealthReason =
  | "ingestion_server_errors"
  | "stuck_repro_runs"
  | "stuck_runner_jobs"
  | "expired_discovery_sessions"
  | "discovery_recovery_failures"
  | "stuck_pr_runs";

export type OperationalHealth = {
  ok: boolean;
  status: "healthy" | "degraded";
  checkedAt: string;
  reasons: OperationalHealthReason[];
  windows: {
    recentMinutes: number;
    stuckJobMinutes: number;
    stuckPrRunMinutes: number;
  };
  dependencies: {
    d1: "ok";
    r2?: "ok";
  };
  signals: {
    recentIngestions: number;
    recentIngestionErrors: number;
    recentIngestionServerErrors: number;
    recentFailedReproRuns: number;
    recentInconclusiveReproRuns: number;
    recentPlatformRetries: number;
    stuckReproRuns: number;
    stuckRunnerJobs: number;
    expiredDiscoverySessions: number;
    recentDiscoveryTransportErrors: number;
    recentDiscoveryRecoveryFailures: number;
    stuckPrRuns: number;
  };
};

export type AdminMetrics = {
  generatedAt: string;
  health: OperationalHealth;
  inventory: {
    findings: number;
    activeFindings: number;
    artifacts: number;
    artifactBytes: number;
    authProfiles: number;
    members: number;
    activeServiceTokens: number;
  };
  findingStatuses: {
    needsReview: number;
    open: number;
    inProgress: number;
    fixed: number;
    dismissed: number;
    duplicate: number;
    archived: number;
  };
  activity: {
    reproRuns: number;
    activeReproRuns: number;
    runnerJobs: number;
    activeRunnerJobs: number;
    discoverySessions: number;
    activeDiscoverySessions: number;
    prRuns: number;
    activePrRuns: number;
    mcpCalls: number;
    agentFeedback: number;
    openAgentFeedback: number;
  };
  reproOutcomes: {
    reproduced: number;
    notReproduced: number;
    inconclusive: number;
    failedToRun: number;
    cancelled: number;
    notRun: number;
  };
  ingestion: IngestionMetrics;
};

export type AgentFeedbackStatus = "open" | "addressed" | "verified";

export type AgentFeedback = {
  id: string;
  feedback: string;
  agentName: string | null;
  sourceRunId: string | null;
  status: AgentFeedbackStatus;
  resolution: string | null;
  pullRequestUrl: string | null;
  createdAt: string;
  updatedAt: string;
};

export type McpActivityStatus = "success" | "error";

export type McpValidationIssue = {
  ruleId: string;
  line: number;
  message: string;
};

export type McpActivity = {
  id: string;
  toolName: string;
  status: McpActivityStatus;
  durationMs: number;
  serviceTokenId: string | null;
  serviceTokenName: string | null;
  clientName: string | null;
  clientVersion: string | null;
  agentName: string | null;
  sourceRunId: string | null;
  findingId: string | null;
  findingPublicNumber: number | null;
  reproRunId: string | null;
  discoverySessionId: string | null;
  scriptSha256: string | null;
  validationErrors: McpValidationIssue[];
  validationWarnings: McpValidationIssue[];
  createdAt: string;
};

export type McpActivityResponse = {
  activity: McpActivity[];
};
