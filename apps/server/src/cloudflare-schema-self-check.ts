import { strict as assert } from "node:assert";
import { DatabaseSync } from "node:sqlite";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { FINDING_ANALYSIS_CONFIDENCES } from "../../shared/types.js";

const rootDir = path.resolve(import.meta.dirname, "../../..");
const initialMigration = await readFile(path.join(rootDir, "migrations/0001_initial.sql"), "utf8");
const githubMigration = await readFile(path.join(rootDir, "migrations/0002_github_app.sql"), "utf8");
const slackMigration = await readFile(path.join(rootDir, "migrations/0003_slack_notifications.sql"), "utf8");
const agentFeedbackMigration = await readFile(path.join(rootDir, "migrations/0004_agent_feedback.sql"), "utf8");
const reproValidationMigration = await readFile(path.join(rootDir, "migrations/0005_repro_validation.sql"), "utf8");
const discoveryMigration = await readFile(path.join(rootDir, "migrations/0006_authenticated_discovery.sql"), "utf8");
const tenantMembershipMigration = await readFile(path.join(rootDir, "migrations/0007_tenant_memberships.sql"), "utf8");
const serviceTokenMigration = await readFile(path.join(rootDir, "migrations/0008_service_tokens.sql"), "utf8");
const automaticReauthMigration = await readFile(
  path.join(rootDir, "migrations/0009_automatic_profile_reauthentication.sql"),
  "utf8"
);
const fixedStatusMigration = await readFile(path.join(rootDir, "migrations/0010_rename_addressed_status.sql"), "utf8");
const fixVerificationMigration = await readFile(path.join(rootDir, "migrations/0011_fix_verification.sql"), "utf8");
const mcpActivityMigration = await readFile(path.join(rootDir, "migrations/0012_mcp_activity.sql"), "utf8");
const reproScriptReplacementMigration = await readFile(
  path.join(rootDir, "migrations/0013_repro_script_replacement.sql"),
  "utf8"
);
const agentFeedbackResolutionMigration = await readFile(
  path.join(rootDir, "migrations/0014_agent_feedback_resolution.sql"),
  "utf8"
);
const reproQueueObservabilityMigration = await readFile(
  path.join(rootDir, "migrations/0015_repro_queue_observability.sql"),
  "utf8"
);
const historicalReproMediaMigration = await readFile(
  path.join(rootDir, "migrations/0016_historical_repro_media_dedupe.sql"),
  "utf8"
);
const discoveryContainerRecoveryMigration = await readFile(
  path.join(rootDir, "migrations/0017_discovery_container_recovery.sql"),
  "utf8"
);
const linearOauthMigration = await readFile(path.join(rootDir, "migrations/0018_linear_oauth.sql"), "utf8");
const prRunsMigration = await readFile(path.join(rootDir, "migrations/0019_pr_runs.sql"), "utf8");
const githubWebhookMigration = await readFile(path.join(rootDir, "migrations/0020_github_webhook_events.sql"), "utf8");
const prRunReplaysMigration = await readFile(path.join(rootDir, "migrations/0021_pr_run_replays.sql"), "utf8");
const prRunCommentsMigration = await readFile(path.join(rootDir, "migrations/0022_pr_run_comments.sql"), "utf8");

const previewOriginMigration = await readFile(
  path.join(rootDir, "migrations/0023_preview_origin_override.sql"),
  "utf8"
);
const automaticIssueCreationMigration = await readFile(
  path.join(rootDir, "migrations/0024_automatic_issue_creation.sql"),
  "utf8"
);
const prPreviewUrlTemplateMigration = await readFile(
  path.join(rootDir, "migrations/0026_pr_preview_url_template.sql"),
  "utf8"
);
const findingSlackOverrideMigration = await readFile(
  path.join(rootDir, "migrations/0028_finding_slack_override.sql"),
  "utf8"
);
const reproReplacementPreflightMigration = await readFile(
  path.join(rootDir, "migrations/0029_repro_replacement_preflight.sql"),
  "utf8"
);
const falsePositiveFeedbackSoftDeleteMigration = await readFile(
  path.join(rootDir, "migrations/0030_false_positive_feedback_soft_delete.sql"),
  "utf8"
);
const reproRetryScheduleMigration = await readFile(
  path.join(rootDir, "migrations/0031_repro_retry_schedule.sql"),
  "utf8"
);
const missingFeatureReportingMigration = await readFile(
  path.join(rootDir, "migrations/0032_missing_feature_reporting.sql"),
  "utf8"
);
const findingAnalysisMigration = await readFile(
  path.join(rootDir, "migrations/0033_finding_analysis.sql"),
  "utf8"
);
const findingPublicNumbersMigration = await readFile(
  path.join(rootDir, "migrations/0037_finding_public_numbers.sql"),
  "utf8"
);
const findingCollaborationMigration = await readFile(
  path.join(rootDir, "migrations/0038_finding_collaboration.sql"),
  "utf8"
);
const findingActivitySeverityMigration = await readFile(
  path.join(rootDir, "migrations/0039_finding_activity_severity.sql"),
  "utf8"
);
const surfaceCoverageStateMigration = await readFile(
  path.join(rootDir, "migrations/0042_surface_coverage_state.sql"), "utf8"
);
const designRuleSetsMigration = await readFile(path.join(rootDir, "migrations/0062_design_rule_sets.sql"), "utf8");
const ruleReferencesMigration = await readFile(path.join(rootDir, "migrations/0077_design_rule_references.sql"), "utf8");
const projectRepositoriesMigration = await readFile(path.join(rootDir, "migrations/0063_ui_review_project_repositories.sql"), "utf8");
const ruleTracesMigration = await readFile(path.join(rootDir, "migrations/0064_ui_rule_traces.sql"), "utf8");
const changeDetectionMigration = await readFile(path.join(rootDir, "migrations/0065_ui_review_change_detection.sql"), "utf8");
const traceRuleExplanationMigration = await readFile(path.join(rootDir, "migrations/0066_ui_rule_trace_rule_explanation.sql"), "utf8");
const blueprintsMigration = await readFile(path.join(rootDir, "migrations/0067_blueprints.sql"), "utf8");
const blueprintCheckActionsMigration = await readFile(path.join(rootDir, "migrations/0068_blueprint_check_actions.sql"), "utf8");
const blueprintCheckPassesMigration = await readFile(path.join(rootDir, "migrations/0078_blueprint_check_passes.sql"), "utf8");
const traceCheckPassesMigration = await readFile(path.join(rootDir, "migrations/0079_ui_rule_trace_passes.sql"), "utf8");
const mcpOauthMigration = await readFile(path.join(rootDir, "migrations/0034_mcp_oauth.sql"), "utf8");
const prRunReplaySkippedMigration = await readFile(
  path.join(rootDir, "migrations/0035_pr_run_replay_skipped.sql"),
  "utf8"
);
const runnerClaimLeaseMigration = await readFile(
  path.join(rootDir, "migrations/0036_runner_claim_lease.sql"),
  "utf8"
);
const database = new DatabaseSync(":memory:");
database.exec("PRAGMA foreign_keys = ON");
database.exec(initialMigration);
database.prepare("UPDATE settings SET github_token = ? WHERE id = 1").run("legacy-token");
database.prepare("UPDATE settings SET linear_api_key = ? WHERE id = 1").run("legacy-linear-key");
database.exec(githubMigration);
database.exec(slackMigration);
database.exec(agentFeedbackMigration);
for (const id of [
  "feedback_73c5859143c445b2",
  "feedback_ab250751f3044d0a",
  "feedback_b9fc1f8175314811",
  "feedback_19f7cb2552a64431",
  "feedback_0cb4cdd7659f4ac0",
  "feedback_868e127b554e4be8",
  "feedback_b79c00e9628f4bdf"
]) {
  database.prepare("INSERT INTO agent_feedback (id, feedback, created_at) VALUES (?, ?, ?)")
    .run(id, "Legacy feedback.", "2026-01-01");
}
database.exec(reproValidationMigration);
database.exec(discoveryMigration);
database.exec(tenantMembershipMigration);
database.exec(serviceTokenMigration);
database.exec(automaticReauthMigration);
database.prepare(`INSERT INTO findings
  (id, title, description, severity, status, repro_steps, created_at, updated_at)
  VALUES ('finding_addressed', 'Legacy addressed finding', '', 5, 'addressed', '[]', '2026-01-01', '2026-01-01')`).run();
database.exec(fixedStatusMigration);
database.exec(fixVerificationMigration);
database.exec(mcpActivityMigration);
database.prepare(`INSERT INTO artifacts
  (id, finding_id, kind, filename, size_bytes, object_key, created_at)
  VALUES ('artifact_legacy_repro', 'finding_addressed', 'repro_script', 'repro.spec.ts', 1,
          'findings/legacy/repro.spec.ts', '2026-01-01')`).run();
database.prepare(`INSERT INTO repro_runs
  (id, finding_id, started_at, outcome, created_artifacts, repro_script_artifact_id, validation_attempt)
  VALUES ('run_legacy_validation', 'finding_addressed', '2026-01-01', 'reproduced', '[]',
          'artifact_legacy_repro', 1)`).run();
database.exec(reproScriptReplacementMigration);
database.exec(agentFeedbackResolutionMigration);
database.exec(reproQueueObservabilityMigration);
database.exec(historicalReproMediaMigration);
database.exec(discoveryContainerRecoveryMigration);
database.exec(linearOauthMigration);
database.exec(prRunsMigration);
database.exec(githubWebhookMigration);
database.exec(prRunReplaysMigration);
database.exec(prRunCommentsMigration);

database.prepare(`INSERT INTO auth_profiles (id, name, login_url, verify_url, status, created_at, updated_at)
  VALUES ('auth_legacy', 'Legacy profile', 'https://app.example.com/login', 'https://app.example.com/home',
          'ready', '2026-01-01', '2026-01-01')`).run();
database.prepare(`INSERT INTO discovery_sessions
  (id, auth_profile_id, token_hash, token_expires_at, created_at, last_active_at, idle_expires_at, hard_expires_at)
  VALUES ('discovery_legacy', 'auth_legacy', 'hash', '2026-01-02', '2026-01-01', '2026-01-01', '2026-01-02', '2026-01-02')`).run();
database.exec(previewOriginMigration);
database.exec(automaticIssueCreationMigration);
database.exec(prPreviewUrlTemplateMigration);
database.exec(findingSlackOverrideMigration);
database.prepare("UPDATE findings SET last_repro_run_id = 'run_legacy_validation' WHERE id = 'finding_addressed'").run();
database.prepare(`INSERT INTO repro_runs
  (id, finding_id, started_at, finished_at, outcome, created_artifacts, repro_script_artifact_id,
   validation_attempt, validation_purpose, validation_expected_outcome)
  VALUES ('run_rejected_replacement', 'finding_addressed', '2026-01-02', '2026-01-02',
          'inconclusive', '[]', 'artifact_legacy_repro', 1, 'replacement', 'reproduced')`).run();
database.prepare("UPDATE findings SET last_repro_run_id = 'run_rejected_replacement' WHERE id = 'finding_addressed'").run();
database.exec(reproReplacementPreflightMigration);
database.prepare("UPDATE findings SET false_positive_feedback = 'Legacy feedback.' WHERE id = 'finding_addressed'").run();
database.exec(falsePositiveFeedbackSoftDeleteMigration);
database.exec(reproRetryScheduleMigration);
database.exec(missingFeatureReportingMigration);
database.exec(findingAnalysisMigration);
database.exec(mcpOauthMigration);
database.exec(prRunReplaySkippedMigration);
database.prepare(`INSERT INTO runner_jobs
  (id, kind, auth_profile_id, status, token_hash, token_expires_at, created_at)
  VALUES ('job_claim_legacy', 'validate_auth', 'auth_legacy', 'starting', 'hash',
          '2026-01-02T00:15:00.000Z', '2026-01-02T00:00:00.000Z')`).run();
database.prepare("UPDATE discovery_sessions SET status = 'starting' WHERE id = 'discovery_legacy'").run();
database.exec(runnerClaimLeaseMigration);
assert.equal(
  database.prepare("SELECT claim_expires_at FROM runner_jobs WHERE id = 'job_claim_legacy'")
    .get()?.claim_expires_at,
  "2026-01-02T00:15:00.000Z",
  "an in-flight runner keeps its existing token deadline as the migration claim lease"
);
assert.equal(
  database.prepare("SELECT claim_expires_at FROM discovery_sessions WHERE id = 'discovery_legacy'")
    .get()?.claim_expires_at,
  "2026-01-02",
  "an in-flight discovery session keeps its existing token deadline as the migration claim lease"
);
for (const [id, createdAt] of [
  ["finding_legacy_late", "2026-01-03"],
  ["finding_legacy_same_timestamp_z", "2026-01-02"],
  ["finding_legacy_same_timestamp_a", "2026-01-02"]
] as const) {
  database.prepare(`INSERT INTO findings
    (id, title, description, severity, status, repro_steps, created_at, updated_at)
    VALUES (?, 'Legacy finding', '', 5, 'open', '[]', ?, ?)`).run(id, createdAt, createdAt);
}
database.exec(findingPublicNumbersMigration);
database.exec(findingCollaborationMigration);
database.prepare(`INSERT INTO finding_activity
  (id, finding_id, kind, actor_type, actor_id, actor_name, body, created_at)
  VALUES ('activity_before_severity_migration', 'finding_addressed', 'comment', 'user', 'owner@example.com',
          'Tenant Owner', 'Preserve this activity.', '2026-01-03')`).run();
database.exec(findingActivitySeverityMigration);
database.exec(surfaceCoverageStateMigration);
assert.equal(
  database.prepare("SELECT body FROM finding_activity WHERE id = 'activity_before_severity_migration'").get()?.body,
  "Preserve this activity.",
  "the severity activity migration preserves existing history"
);
assert.deepEqual(
  database.prepare("SELECT id, public_number FROM findings ORDER BY created_at, id").all()
    .map((row) => ({ ...row })),
  [
    { id: "finding_addressed", public_number: 1 },
    { id: "finding_legacy_same_timestamp_a", public_number: 2 },
    { id: "finding_legacy_same_timestamp_z", public_number: 3 },
    { id: "finding_legacy_late", public_number: 4 }
  ],
  "the migration backfills existing findings deterministically by created_at and id"
);
database.prepare(`INSERT INTO findings
  (id, title, description, severity, status, repro_steps, created_at, updated_at)
  VALUES ('finding_numbered_first', 'First numbered finding', '', 5, 'open', '[]', '2026-01-04', '2026-01-04')`).run();
assert.equal(
  database.prepare("SELECT public_number FROM findings WHERE id = 'finding_numbered_first'").get()?.public_number,
  5
);
database.prepare("DELETE FROM findings WHERE id = 'finding_numbered_first'").run();
database.prepare(`INSERT INTO findings
  (id, title, description, severity, status, repro_steps, created_at, updated_at)
  VALUES ('finding_numbered_second', 'Second numbered finding', '', 5, 'open', '[]', '2026-01-05', '2026-01-05')`).run();
assert.equal(
  database.prepare("SELECT public_number FROM findings WHERE id = 'finding_numbered_second'").get()?.public_number,
  6,
  "public numbers are never reused after deletion"
);
database.prepare("DELETE FROM findings WHERE id = 'finding_numbered_second'").run();
assert.equal(
  database.prepare("SELECT preview_origin_patterns FROM auth_profiles WHERE id = 'auth_legacy'")
    .get()?.preview_origin_patterns,
  "[]",
  "existing profiles must default to no permitted preview origin override"
);
assert.equal(
  database.prepare("SELECT application_origin FROM discovery_sessions WHERE id = 'discovery_legacy'")
    .get()?.application_origin,
  null
);
assert.equal(database.prepare("SELECT status FROM findings WHERE id = 'finding_addressed'").get()?.status, "fixed");
assert.equal(database.prepare("SELECT notify_slack FROM findings WHERE id = 'finding_addressed'").get()?.notify_slack, null);
assert.deepEqual({ ...database.prepare(
  "SELECT analysis, analysis_confidence FROM findings WHERE id = 'finding_addressed'"
).get() }, { analysis: null, analysis_confidence: null });
for (const analysisConfidence of FINDING_ANALYSIS_CONFIDENCES) {
  database.prepare(
    "UPDATE findings SET analysis_confidence = ? WHERE id = 'finding_addressed'"
  ).run(analysisConfidence);
  assert.equal(
    database.prepare("SELECT analysis_confidence FROM findings WHERE id = 'finding_addressed'")
      .get()?.analysis_confidence,
    analysisConfidence
  );
}
assert.throws(() => database.prepare(
  "UPDATE findings SET analysis_confidence = 'certain' WHERE id = 'finding_addressed'"
).run());
assert.deepEqual({ ...database.prepare(
  "SELECT false_positive_feedback, false_positive_feedback_deleted_at FROM findings WHERE id = 'finding_addressed'"
).get() }, { false_positive_feedback: "Legacy feedback.", false_positive_feedback_deleted_at: null });
assert.equal(database.prepare("SELECT last_repro_run_id FROM findings WHERE id = 'finding_addressed'").get()?.last_repro_run_id,
  "run_legacy_validation");
database.prepare(`INSERT INTO repro_runs
  (id, finding_id, started_at, finished_at, outcome, created_artifacts, repro_script_artifact_id,
   validation_attempt, validation_purpose, validation_expected_outcome)
  VALUES ('run_activated_replacement', 'finding_addressed', '2026-01-03', '2026-01-03',
          'not_reproduced', '[]', 'artifact_legacy_repro', 2, 'replacement', 'not_reproduced')`).run();
database.prepare("UPDATE findings SET last_repro_run_id = 'run_activated_replacement' WHERE id = 'finding_addressed'").run();
database.exec(reproReplacementPreflightMigration);
assert.equal(database.prepare("SELECT last_repro_run_id FROM findings WHERE id = 'finding_addressed'").get()?.last_repro_run_id,
  "run_activated_replacement");
assert.throws(() => database.prepare("UPDATE findings SET notify_slack = 2 WHERE id = 'finding_addressed'").run());
assert.equal(database.prepare(
  "SELECT active_repro_script_artifact_id FROM findings WHERE id = 'finding_addressed'"
).get()?.active_repro_script_artifact_id, "artifact_legacy_repro");
assert.deepEqual({ ...database.prepare(
  "SELECT validation_purpose, validation_expected_outcome FROM repro_runs WHERE id = 'run_legacy_validation'"
).get() }, { validation_purpose: "submission", validation_expected_outcome: "reproduced" });
assert.deepEqual({ ...database.prepare(
  "SELECT status, pull_request_url FROM agent_feedback WHERE id = 'feedback_b79c00e9628f4bdf'"
).get() }, {
  status: "addressed",
  pull_request_url: "https://github.com/SynclyUS/bugspray/pull/127"
});
assert.deepEqual(database.prepare(
  "SELECT pull_request_url, COUNT(*) AS count FROM agent_feedback GROUP BY pull_request_url ORDER BY pull_request_url"
).all().map((row) => ({ ...row })), [
  { pull_request_url: "https://github.com/SynclyUS/bugspray/pull/118", count: 5 },
  { pull_request_url: "https://github.com/SynclyUS/bugspray/pull/127", count: 1 },
  { pull_request_url: "https://github.com/SynclyUS/bugspray/pull/59", count: 1 }
]);
assert.equal(database.prepare("SELECT COUNT(*) AS count FROM agent_feedback WHERE status != 'addressed'").get()?.count, 0);
assert.equal(database.prepare("SELECT COUNT(*) AS count FROM agent_feedback WHERE updated_at = ''").get()?.count, 0);

const tables = database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all()
  .map((row) => String(row.name));
for (const table of [
  "agent_feedback",
  "artifacts",
  "audit_events",
  "auth_profiles",
  "discovery_container_events",
  "discovery_sessions",
  "findings",
  "finding_activity",
  "github_webhook_events",
  "ingestion_events",
  "login_failures",
  "mcp_activity",
  "mcp_oauth_access_tokens",
  "mcp_oauth_authorization_codes",
  "mcp_oauth_authorization_requests",
  "mcp_oauth_clients",
  "mcp_oauth_registration_attempts",
  "mcp_oauth_refresh_tokens",
  "pr_run_findings",
  "pr_run_repro_runs",
  "pr_runs",
  "repro_runs",
  "runner_jobs",
  "service_tokens",
  "settings",
  "staged_upload_parts",
  "staged_uploads",
  "tenant_memberships"
]) assert.ok(tables.includes(table), `${table} table is missing`);

assert.equal(database.prepare("SELECT COUNT(*) AS count FROM settings WHERE id = 1").get()?.count, 1);
const settings = database.prepare(
  `SELECT github_token, github_installation_id, github_account, github_repository_id,
          slack_access_token, slack_team_id, slack_team_name, slack_channel_id, slack_channel_name, linear_api_key,
          linear_oauth_tokens, linear_workspace_id, linear_workspace_name, linear_app_user_id, linear_team_name,
          repro_media_backfilled_at, auto_create_linear_issues, auto_create_github_issues,
          pr_preview_url_template, report_missing_features
   FROM settings WHERE id = 1`
).get();
assert.equal(settings?.github_token, null);
assert.equal(settings?.github_installation_id, null);
assert.equal(settings?.github_account, "");
assert.equal(settings?.github_repository_id, null);
assert.equal(settings?.slack_access_token, null);
assert.equal(settings?.slack_team_id, "");
assert.equal(settings?.slack_team_name, "");
assert.equal(settings?.slack_channel_id, null);
assert.equal(settings?.slack_channel_name, "");
assert.equal(settings?.linear_api_key, null);
assert.equal(settings?.linear_oauth_tokens, null);
assert.equal(settings?.linear_workspace_id, "");
assert.equal(settings?.linear_workspace_name, "");
assert.equal(settings?.linear_app_user_id, "");
assert.equal(settings?.linear_team_name, "");
assert.equal(settings?.repro_media_backfilled_at, null);
assert.equal(settings?.auto_create_linear_issues, 0);
assert.equal(settings?.auto_create_github_issues, 0);
assert.equal(settings?.report_missing_features, 0);
// Null rather than an empty string: a deployment that has configured no preview URL template has
// no preview to replay against, and the gate must be able to tell that apart from a blank one.
assert.equal(settings?.pr_preview_url_template, null);
const findingColumns = database.prepare("PRAGMA table_info(findings)").all().map((row) => String(row.name));
const reproColumns = database.prepare("PRAGMA table_info(repro_runs)").all().map((row) => String(row.name));
const authProfileColumns = database.prepare("PRAGMA table_info(auth_profiles)").all().map((row) => String(row.name));
const agentFeedbackColumns = database.prepare("PRAGMA table_info(agent_feedback)").all().map((row) => String(row.name));
assert.ok(findingColumns.includes("repro_validation_status"));
assert.ok(findingColumns.includes("active_repro_script_artifact_id"));
assert.ok(findingColumns.includes("notify_slack"));
assert.ok(findingColumns.includes("assignee_email"));

database.prepare(`INSERT INTO finding_activity
  (id, finding_id, kind, actor_type, actor_id, actor_name, body, created_at)
  VALUES ('activity_comment', 'finding_addressed', 'comment', 'user', 'owner@example.com',
          'Tenant Owner', 'I am investigating this.', '2026-01-06')`).run();
database.prepare(`INSERT INTO finding_activity
  (id, finding_id, kind, actor_type, actor_id, actor_name, from_value, to_value, created_at)
  VALUES ('activity_severity', 'finding_addressed', 'severity_changed', 'user', 'owner@example.com',
          'Tenant Owner', '6', '8', '2026-01-06')`).run();
assert.throws(() => database.prepare(`INSERT INTO finding_activity
  (id, finding_id, kind, actor_type, actor_id, actor_name, created_at)
  VALUES ('activity_invalid_comment', 'finding_addressed', 'comment', 'user', 'owner@example.com',
          'Tenant Owner', '2026-01-06')`).run(), /CHECK constraint failed/);
database.prepare("DELETE FROM findings WHERE id = 'finding_addressed'").run();
assert.equal(
  database.prepare("SELECT COUNT(*) AS count FROM finding_activity WHERE finding_id = 'finding_addressed'").get()?.count,
  0,
  "finding activity is removed with its finding"
);
assert.ok(reproColumns.includes("repro_script_artifact_id"));
assert.ok(reproColumns.includes("validation_attempt"));
assert.ok(reproColumns.includes("platform_retry"));
assert.ok(reproColumns.includes("verification_pull_request_url"));
assert.ok(reproColumns.includes("verification_commit_sha"));
assert.ok(reproColumns.includes("verification_target_url"));
assert.ok(reproColumns.includes("validation_purpose"));
assert.ok(reproColumns.includes("validation_expected_outcome"));
assert.ok(reproColumns.includes("queued_at"));
assert.ok(reproColumns.includes("runner_started_at"));
assert.ok(reproColumns.includes("retry_at"));
for (const column of ["status", "resolution", "pull_request_url", "updated_at"]) {
  assert.ok(agentFeedbackColumns.includes(column), `${column} column is missing`);
}
for (const column of [
  "automatic_reauth_credentials",
  "automatic_reauth_origins",
  "reauth_failure_count",
  "reauth_blocked_until",
  "preview_origin_patterns"
]) assert.ok(authProfileColumns.includes(column), `${column} column is missing`);
assert.ok(
  database.prepare("PRAGMA table_info(discovery_sessions)").all()
    .map((row) => String(row.name)).includes("application_origin")
);
database.prepare(`INSERT INTO findings
  (id, title, description, severity, status, repro_steps, created_at, updated_at)
  VALUES ('finding_default', 'Default validation state', '', 5, 'needs_review', '[]', '2026-01-01', '2026-01-01')`).run();
assert.equal(database.prepare(
  "SELECT repro_validation_status FROM findings WHERE id = 'finding_default'"
).get()?.repro_validation_status, "not_required");
database.prepare(`INSERT INTO repro_runs
  (id, finding_id, started_at, created_artifacts, validation_purpose, validation_expected_outcome)
  VALUES ('replacement_pending', 'finding_default', '2026-01-01', '[]', 'replacement', 'reproduced')`).run();
assert.equal(database.prepare("SELECT queued_at FROM repro_runs WHERE id = 'replacement_pending'").get()?.queued_at, "2026-01-01");
assert.equal(database.prepare("SELECT runner_started_at FROM repro_runs WHERE id = 'replacement_pending'").get()?.runner_started_at, null);
assert.throws(() => database.prepare(`INSERT INTO repro_runs
  (id, finding_id, started_at, created_artifacts, validation_purpose, validation_expected_outcome)
  VALUES ('replacement_concurrent', 'finding_default', '2026-01-02', '[]', 'replacement', 'reproduced')`).run(), /UNIQUE constraint failed/);
assert.throws(() => database.prepare(
  "INSERT INTO artifacts (id, kind, filename, size_bytes, created_at) VALUES (?, ?, ?, ?, ?)"
).run("artifact_invalid", "video", "video.webm", 1, new Date().toISOString()), /CHECK constraint failed/);
assert.throws(() => database.prepare(
  `INSERT INTO runner_jobs
    (id, kind, status, token_hash, token_expires_at, created_at)
   VALUES (?, 'repro', 'queued', ?, ?, ?)`
).run("job_invalid", "hash", new Date().toISOString(), new Date().toISOString()), /CHECK constraint failed/);
const timestamp = new Date().toISOString();
database.prepare("INSERT INTO tenant_memberships (email, role, created_at, updated_at) VALUES (?, 'owner', ?, ?)")
  .run("owner@example.com", timestamp, timestamp);
assert.throws(() => database.prepare("DELETE FROM tenant_memberships WHERE email = ?").run("owner@example.com"), /retain at least one owner/);
assert.throws(() => database.prepare("UPDATE tenant_memberships SET role = 'admin' WHERE email = ?").run("owner@example.com"), /retain at least one owner/);
database.prepare(
  `INSERT INTO service_tokens (id, name, token_hash, scopes, expires_at, created_by, created_at)
   VALUES (?, ?, ?, ?, ?, ?, ?)`
).run("token_1", "CI agent", "hashed-value", '["read"]', new Date(Date.now() + 60_000).toISOString(), "owner@example.com", timestamp);
assert.equal(database.prepare("SELECT token_hash FROM service_tokens WHERE id = ?").get("token_1")?.token_hash, "hashed-value");

const insertPrRun = database.prepare(
  `INSERT INTO pr_runs
    (id, repository_id, repository, pull_request_number, pull_request_url, head_sha, trigger_source,
     triggered_by, status, conclusion, check_run_id, completed_at, created_at, updated_at)
   VALUES (?, 456, 'acme/widgets', 1234, 'https://github.com/acme/widgets/pull/1234',
           '0123456789abcdef0123456789abcdef01234567', ?, 'octocat', ?, ?, ?, ?, ?, ?)`
);
insertPrRun.run("pr_run_queued", "label", "queued", null, null, null, timestamp, timestamp);
assert.equal(
  database.prepare("SELECT impacted_routes FROM pr_runs WHERE id = 'pr_run_queued'").get()?.impacted_routes,
  null
);
assert.throws(
  () => insertPrRun.run("pr_run_invalid_trigger", "push", "queued", null, null, null, timestamp, timestamp),
  /CHECK constraint failed/
);
assert.throws(
  () => insertPrRun.run("pr_run_no_conclusion", "label", "completed", null, 99, timestamp, timestamp, timestamp),
  /CHECK constraint failed/
);
assert.throws(
  () => insertPrRun.run("pr_run_no_completed_at", "label", "completed", "success", 99, null, timestamp, timestamp),
  /CHECK constraint failed/
);
insertPrRun.run("pr_run_completed", "comment", "completed", "failure", 99, timestamp, timestamp, timestamp);
assert.throws(
  () => insertPrRun.run("pr_run_duplicate_check", "label", "completed", "success", 99, timestamp, timestamp, timestamp),
  /UNIQUE constraint failed/
);
// Only one gate may be open per head commit. startPrGateRun selects then inserts, and on D1 that
// select is a network round trip, so two concurrent deliveries can both miss it.
assert.throws(
  () => insertPrRun.run("pr_run_second_active", "comment", "running", null, null, null, timestamp, timestamp),
  /UNIQUE constraint failed/
);
// The constraint is limited to open runs, so finishing one still allows a fresh trigger for the
// same commit: re-running the gate on an unchanged head is deliberate behaviour.
database.prepare(
  "UPDATE pr_runs SET status = 'cancelled', completed_at = ? WHERE id = 'pr_run_queued'"
).run(timestamp);
insertPrRun.run("pr_run_rerun", "label", "queued", null, null, null, timestamp, timestamp);
database.prepare("DELETE FROM pr_runs WHERE id IN ('pr_run_rerun', 'pr_run_queued')").run();
database.prepare(
  "INSERT INTO pr_run_repro_runs (pr_run_id, repro_run_id, created_at) VALUES (?, ?, ?)"
).run("pr_run_completed", "replacement_pending", timestamp);
database.prepare(
  "INSERT INTO pr_run_findings (pr_run_id, finding_id, relationship, created_at) VALUES (?, ?, ?, ?)"
).run("pr_run_completed", "finding_default", "replayed", timestamp);
assert.throws(
  () => database.prepare(
    "INSERT INTO pr_run_findings (pr_run_id, finding_id, relationship, created_at) VALUES (?, ?, ?, ?)"
  ).run("pr_run_completed", "finding_addressed", "ignored", timestamp),
  /CHECK constraint failed/
);
const insertWebhookEvent = database.prepare(
  `INSERT INTO github_webhook_events
    (id, created_at, outcome, delivery_id, event, action, repository, pull_request_number, sender, pr_run_id, error, reason)
   VALUES (?, ?, ?, 'delivery-1', 'pull_request', 'labeled', 'acme/widgets', 1234, 'octocat', ?, ?, ?)`
);
insertWebhookEvent.run("gh_hook_accepted", timestamp, "accepted", "pr_run_completed", null, null);
insertWebhookEvent.run("gh_hook_unverified", timestamp, "unverified", null, "Signature mismatch.", null);
assert.throws(
  () => insertWebhookEvent.run("gh_hook_invalid_outcome", timestamp, "processed", null, null, null),
  /CHECK constraint failed/
);
assert.equal(
  database.prepare("SELECT details FROM github_webhook_events WHERE id = 'gh_hook_accepted'").get()?.details,
  "[]"
);
// A logged attempt is unverified and counts one delivery until it says otherwise.
assert.equal(database.prepare("SELECT verified FROM github_webhook_events WHERE id = 'gh_hook_unverified'").get()?.verified, 0);
assert.equal(database.prepare("SELECT attempts FROM github_webhook_events WHERE id = 'gh_hook_unverified'").get()?.attempts, 1);
assert.throws(
  () => database.prepare("UPDATE github_webhook_events SET verified = 2 WHERE id = 'gh_hook_unverified'").run(),
  /CHECK constraint failed/
);
assert.throws(
  () => database.prepare("UPDATE github_webhook_events SET attempts = 0 WHERE id = 'gh_hook_unverified'").run(),
  /CHECK constraint failed/
);
// Rows written before verification collapse onto one row per rejection kind per hour, so an
// unauthenticated flood increments a counter instead of adding rows without bound.
const insertCollapsed = database.prepare(
  `INSERT INTO github_webhook_events (id, created_at, outcome, verified, collapse_key, error)
   VALUES (?, ?, ?, 0, ?, ?)`
);
insertCollapsed.run("gh_hook_collapsed", timestamp, "unverified", "signature_mismatch:2026-08-13T11", "Signature mismatch.");
assert.throws(
  () => insertCollapsed.run("gh_hook_collapsed_again", timestamp, "unverified", "signature_mismatch:2026-08-13T11", "Signature mismatch."),
  /UNIQUE constraint failed/
);
insertCollapsed.run("gh_hook_collapsed_next_hour", timestamp, "unverified", "signature_mismatch:2026-08-13T12", "Signature mismatch.");
// A verified row is a real delivery and must never claim a collapse bucket.
assert.throws(
  () => database.prepare(
    `INSERT INTO github_webhook_events (id, created_at, outcome, verified, collapse_key)
     VALUES (?, ?, 'invalid', 1, 'body:2026-08-13T11')`
  ).run("gh_hook_verified_collapsed", timestamp),
  /CHECK constraint failed/
);
database.prepare("DELETE FROM github_webhook_events WHERE collapse_key IS NOT NULL").run();
// One row per verified delivery, so a captured delivery cannot be processed a second time.
const insertVerifiedDelivery = database.prepare(
  `INSERT INTO github_webhook_events (id, created_at, outcome, verified, delivery_id)
   VALUES (?, ?, 'accepted', 1, ?)`
);
insertVerifiedDelivery.run("gh_hook_delivery_first", timestamp, "delivery-unique");
assert.throws(
  () => insertVerifiedDelivery.run("gh_hook_delivery_replay", timestamp, "delivery-unique"),
  /UNIQUE constraint failed/
);
// The uniqueness is scoped to verified rows on purpose. An unauthenticated caller can put any
// delivery id it likes in the header, so if unverified rows claimed the id too, squatting on one
// would make bugspray drop the real delivery when GitHub sent it.
database.prepare(
  `INSERT INTO github_webhook_events (id, created_at, outcome, verified, delivery_id, collapse_key)
   VALUES (?, ?, 'unverified', 0, 'delivery-squatted', 'signature_mismatch:2026-08-13T13')`
).run("gh_hook_delivery_squatted", timestamp);
insertVerifiedDelivery.run("gh_hook_delivery_real", timestamp, "delivery-squatted");
database.prepare(
  "DELETE FROM github_webhook_events WHERE delivery_id IN ('delivery-unique', 'delivery-squatted')"
).run();

database.prepare("DELETE FROM pr_runs WHERE id = 'pr_run_completed'").run();
assert.equal(database.prepare("SELECT COUNT(*) AS count FROM pr_run_repro_runs").get()?.count, 0);
assert.equal(database.prepare("SELECT COUNT(*) AS count FROM pr_run_findings").get()?.count, 0);
assert.equal(database.prepare("SELECT COUNT(*) AS count FROM repro_runs WHERE id = 'replacement_pending'").get()?.count, 1);
assert.equal(
  database.prepare("SELECT pr_run_id FROM github_webhook_events WHERE id = 'gh_hook_accepted'").get()?.pr_run_id,
  null
);
assert.equal(database.prepare("SELECT COUNT(*) AS count FROM github_webhook_events").get()?.count, 2);

// Design rule sets stand alone (catalog_mutations admits their writes but is not referenced) and re-run safely.
database.exec(designRuleSetsMigration);
database.exec(designRuleSetsMigration);
database.prepare(`INSERT INTO design_rule_sets (id, name, owner, version, author, created_at, updated_at)
  VALUES ('set_core', 'acorn-ui', 'acorn-ui', 1, 'admin', ?, ?)`).run(timestamp, timestamp);
assert.throws(() => database.prepare(`INSERT INTO design_rule_sets (id, name, owner, version, author, created_at, updated_at)
  VALUES ('set_again', 'acorn-ui', 'acorn-ui', 1, 'admin', ?, ?)`).run(timestamp, timestamp), "rule set names are unique");
assert.throws(() => database.prepare(`INSERT INTO design_rule_sets (id, name, owner, repository, version, author, created_at, updated_at)
  VALUES ('set_partial', 'partial', 'partial', 'acme/acorn', 1, 'admin', ?, ?)`).run(timestamp, timestamp), "a repository binding is complete or absent");
database.prepare(`INSERT INTO design_rule_revisions (id, rule_set_id, sequence, operation, author, created_at)
  VALUES ('rev_1', 'set_core', 1, 'create', 'admin', ?)`).run(timestamp);
assert.throws(() => database.prepare(`INSERT INTO design_rule_revisions (id, rule_set_id, sequence, operation, author, created_at)
  VALUES ('rev_dup', 'set_core', 1, 'update', 'admin', ?)`).run(timestamp), "revision sequences are unique per rule set");
assert.ok(
  database.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'design_rule_revision_changes_rule'").get(),
  "rule history reads are indexed by rule set, rule and sequence"
);
// Upgrade a set with existing history, including a retired rule. Reopening must never reassign a number.
database.exec(`INSERT INTO design_rule_revision_changes (revision_id, rule_set_id, sequence, rule_id, before_json, after_json, diff_json)
  VALUES ('rev_1', 'set_core', 1, 'forms/visible', NULL, '{}', '[]'),
         ('rev_1', 'set_core', 1, 'forms/retired', '{}', NULL, '[]')`);
database.exec(ruleReferencesMigration);
const reference = (id: string) => database.prepare("SELECT reference FROM design_rule_references WHERE rule_set_id = 'set_core' AND rule_id = ?").get(id)?.reference;
assert.equal(reference("forms/retired"), "AC-001");
assert.equal(reference("forms/visible"), "AC-002");
database.exec(`INSERT INTO design_rule_revision_changes (revision_id, rule_set_id, sequence, rule_id, after_json, diff_json)
  VALUES ('rev_1', 'set_core', 1, 'forms/added', '{}', '[]')`);
database.exec(ruleReferencesMigration);
assert.equal(reference("forms/added"), "AC-003");
assert.equal(reference("forms/visible"), "AC-002");
// Project repositories are keyed by project and repository, re-run safely, and go with their project.
database.exec(projectRepositoriesMigration);
database.exec(projectRepositoriesMigration);
database.prepare(`INSERT INTO ui_review_projects (id, key, name, version, author, created_at, updated_at)
  VALUES ('prj_web', 'acme.web', 'Web', 1, 'admin', ?, ?)`).run(timestamp, timestamp);
database.prepare("INSERT INTO ui_review_project_repositories (project_id, repository, last_seen_at) VALUES ('prj_web', 'acme/web', ?)").run(timestamp);
assert.throws(() => database.prepare("INSERT INTO ui_review_project_repositories (project_id, repository, last_seen_at) VALUES ('prj_web', 'acme/web', ?)")
  .run(timestamp), "a repository is recorded once per project");
assert.throws(() => database.prepare("INSERT INTO ui_review_project_repositories (project_id, repository, last_seen_at) VALUES ('prj_gone', 'acme/web', ?)")
  .run(timestamp), "a repository belongs to an existing project");
database.prepare("DELETE FROM ui_review_projects WHERE id = 'prj_web'").run();
assert.equal(database.prepare("SELECT COUNT(*) AS count FROM ui_review_project_repositories").get()?.count, 0, "deleting a project deletes its repositories");
// Rule traces re-run safely, keep one row per rule and set, number events once per trace and cascade with the trace.
database.exec(ruleTracesMigration);
database.exec(ruleTracesMigration);
database.prepare(`INSERT INTO ui_rule_traces (id, project, origin, screen_name, change_json, changed_file_count, considered_count, recommended_count, principal, created_at, updated_at)
  VALUES ('trc_schema01', 'webhooks', 'select', 'Webhooks', '{"changedFiles":[]}', 0, 2, 1, 'user:1', ?, ?)`).run(timestamp, timestamp);
assert.throws(() => database.prepare(`INSERT INTO ui_rule_traces (id, project, origin, change_json, changed_file_count, considered_count, recommended_count, principal, created_at, updated_at)
  VALUES ('trc_schema02', 'webhooks', 'replay', '{}', 0, 0, 0, 'user:1', ?, ?)`).run(timestamp, timestamp), "origin is select or review");
const traceRule = database.prepare(`INSERT INTO ui_rule_trace_rules (trace_id, rule_id, rule_set_key, rule_set_name, rule_source, revision_id, position, enforcement, priority, summary, outcome, explanation_json, created_at)
  VALUES ('trc_schema01', 'layout/x', ?, ?, 'rule-set:acorn-ui', 'rev_1', ?, 'agent', 'P2', 'S.', ?, '{}', ?)`);
traceRule.run("set_core", "acorn-ui", 0, "recommended", timestamp);
traceRule.run("set_app", "app-ui", 1, "duplicate", timestamp);
assert.throws(() => traceRule.run("set_core", "acorn-ui", 2, "recommended", timestamp), "one row per rule and set key");
assert.throws(() => traceRule.run("set_other", "other", 3, "skipped", timestamp), "outcomes are recommended, explicit, no_match or duplicate");
const traceEvent = database.prepare(`INSERT INTO ui_rule_trace_events (id, trace_id, rule_id, rule_set_key, sequence, kind, data_json, at)
  SELECT ?, 'trc_schema01', 'layout/x', 'set_core', COALESCE(MAX(sequence), 0) + 1, 'recommended', '{}', ? FROM ui_rule_trace_events WHERE trace_id = 'trc_schema01'`);
traceEvent.run("evt_1", timestamp);
traceEvent.run("evt_2", timestamp);
assert.deepEqual(database.prepare("SELECT sequence FROM ui_rule_trace_events ORDER BY sequence").all().map(row => row.sequence), [1, 2]);
assert.throws(() => database.prepare(`INSERT INTO ui_rule_trace_events (id, trace_id, rule_id, rule_set_key, sequence, kind, data_json, at)
  VALUES ('evt_dup', 'trc_schema01', 'layout/x', 'set_core', 2, 'verdict', '{}', ?)`).run(timestamp), "event sequences are unique per trace");
database.prepare("DELETE FROM ui_rule_traces WHERE id = 'trc_schema01'").run();
assert.equal(database.prepare("SELECT (SELECT COUNT(*) FROM ui_rule_trace_rules) + (SELECT COUNT(*) FROM ui_rule_trace_events) AS count").get()?.count, 0, "trace rows cascade");

// 0065 adds a project's change detection settings: JSON or null, never other text.
database.exec(changeDetectionMigration);
const insertProject = database.prepare(`INSERT INTO ui_review_projects (id, key, name, change_detection, version, author, created_at, updated_at)
  VALUES (?, ?, 'Project', ?, 1, 'admin', ?, ?)`);
insertProject.run("prj_none", "none", null, timestamp, timestamp);
insertProject.run("prj_acorn", "acorn", "{\"preset\":\"acorn\"}", timestamp, timestamp);
assert.throws(() => insertProject.run("prj_bad", "bad", "not json", timestamp, timestamp), "change detection settings are valid JSON");

// 0066 keeps a traced rule's plain-English explanation beside its summary; rows traced before it read null.
database.exec(`INSERT INTO ui_rule_traces (id, project, origin, change_json, changed_file_count, considered_count, recommended_count, principal, created_at, updated_at)
  VALUES ('trc_schema02', 'webhooks', 'select', '{"changedFiles":[]}', 0, 2, 2, 'mcp', '${timestamp}', '${timestamp}')`);
const earlierTraceRule = database.prepare(`INSERT INTO ui_rule_trace_rules (trace_id, rule_id, rule_set_key, rule_set_name, rule_source, revision_id, position, enforcement, priority, summary, outcome, explanation_json, created_at)
  VALUES ('trc_schema02', 'layout/before', 'set_core', 'acorn-ui', 'rule-set:acorn-ui', 'rev_1', 0, 'agent', 'P2', 'S.', 'recommended', '{}', ?)`);
earlierTraceRule.run(timestamp);
database.exec(traceRuleExplanationMigration);
database.prepare(`INSERT INTO ui_rule_trace_rules (trace_id, rule_id, rule_set_key, rule_set_name, rule_source, revision_id, position, enforcement, priority, summary, rule_explanation, outcome, explanation_json, created_at)
  VALUES ('trc_schema02', 'layout/after', 'set_core', 'acorn-ui', 'rule-set:acorn-ui', 'rev_1', 1, 'agent', 'P2', 'S.', 'Plain words. For example, this.', 'recommended', '{}', ?)`).run(timestamp);
assert.deepEqual(database.prepare("SELECT rule_id, rule_explanation FROM ui_rule_trace_rules WHERE trace_id = 'trc_schema02' ORDER BY position").all().map(row => ({ ...row })),
  [{ rule_id: "layout/before", rule_explanation: null }, { rule_id: "layout/after", rule_explanation: "Plain words. For example, this." }]);

// 0067 adds blueprints: kinds, statuses, check outcomes and JSON columns are constrained, and check rows cascade with their check.
database.exec(blueprintsMigration);
database.exec(blueprintsMigration);
const insertBlueprint = database.prepare(`INSERT INTO blueprints (id, kind, parent_id, status, published_revision_id, version, author, created_at, updated_at)
  VALUES (?, ?, ?, ?, ?, 1, 'admin', ?, ?)`);
insertBlueprint.run("bp_schema01", "list", null, "active", "bpr_schema01", timestamp, timestamp);
assert.throws(() => insertBlueprint.run("bp_schema02", "grid", null, "active", null, timestamp, timestamp), "blueprint kinds are constrained");
assert.throws(() => insertBlueprint.run("bp_schema03", "page", null, "deleted", null, timestamp, timestamp), "blueprint statuses are constrained");
database.prepare(`INSERT INTO blueprint_revisions (id, blueprint_id, sequence, name, content_json, changes_json, author, created_at)
  VALUES ('bpr_schema01', 'bp_schema01', 1, 'List', '{}', '[]', 'admin', ?)`).run(timestamp);
assert.throws(() => database.prepare(`INSERT INTO blueprint_revisions (id, blueprint_id, sequence, name, content_json, changes_json, author, created_at)
  VALUES ('bpr_schema02', 'bp_schema01', 1, 'List', '{}', '[]', 'admin', ?)`).run(timestamp), "revision sequences are unique per blueprint");
assert.throws(() => database.prepare(`INSERT INTO blueprint_drafts (blueprint_id, origin, content_json, author, updated_at)
  VALUES ('bp_schema01', 'robot', '{}', 'admin', ?)`).run(timestamp), "draft origins are constrained");
assert.throws(() => database.prepare(`INSERT INTO blueprint_assets (id, purpose, content_type, byte_size, sha256, storage_key, author, created_at)
  VALUES ('bpa_schema01', 'example', 'image/svg+xml', 10, 'x', 'blueprint-assets/bpa_schema01', 'admin', ?)`).run(timestamp), "only raster images are stored");
database.prepare(`INSERT INTO blueprint_checks (id, blueprint_id, revision_id, screen_route, pass_count, fail_count, unverified_count, handoff_ready, principal, created_at)
  VALUES ('bpc_schema01', 'bp_schema01', 'bpr_schema01', '/exceptions', 1, 0, 0, 1, 'mcp', ?)`).run(timestamp);
const insertResult = database.prepare(`INSERT INTO blueprint_check_results (check_id, point_id, position, point_text, method, required, outcome, region_json)
  VALUES ('bpc_schema01', ?, 0, 'Point.', 'screenshot', 1, ?, ?)`);
insertResult.run("open-item", "pass", null);
assert.throws(() => insertResult.run("other", "maybe", null), "check outcomes are constrained");
assert.throws(() => insertResult.run("other", "fail", "not json"), "regions are JSON");
database.prepare("DELETE FROM blueprint_checks WHERE id = 'bpc_schema01'").run();
assert.equal(database.prepare("SELECT COUNT(*) AS count FROM blueprint_check_results").get()?.count, 0, "check results cascade");

// 0068 adds check actions: a check stored before it keeps null evidence, note and move; evidence must be JSON.
database.prepare(`INSERT INTO blueprint_checks (id, blueprint_id, revision_id, screen_route, pass_count, fail_count, unverified_count, handoff_ready, principal, created_at)
  VALUES ('bpc_schema02', 'bp_schema01', 'bpr_schema01', '/exceptions', 1, 0, 0, 1, 'mcp', ?)`).run(timestamp);
database.exec(blueprintCheckActionsMigration);
assert.deepEqual({ ...database.prepare("SELECT evidence_json, returned_note, returned_by, returned_at, moved_to_check_id FROM blueprint_checks WHERE id = 'bpc_schema02'").get() },
  { evidence_json: null, returned_note: null, returned_by: null, returned_at: null, moved_to_check_id: null }, "older checks have no stored evidence, note or move");
database.prepare(`UPDATE blueprint_checks SET evidence_json = '{"text":[]}', returned_note = 'Fix the list.', returned_by = 'Andy', returned_at = ?, moved_to_check_id = 'bpc_schema03'
  WHERE id = 'bpc_schema02'`).run(timestamp);
assert.throws(() => database.prepare("UPDATE blueprint_checks SET evidence_json = 'not json' WHERE id = 'bpc_schema02'").run(), "stored evidence is JSON");

// 0078 adds check passes: older checks and results keep their rows with null passes, settings and readiness, and zero
// deferred and not-applicable counts; results take the two new outcomes and a constrained point pass.
database.prepare(`INSERT INTO blueprint_check_results (check_id, point_id, position, point_text, method, required, outcome, region_json)
  VALUES ('bpc_schema02', 'open-item', 0, 'Point.', 'screenshot', 1, 'fail', '{"x":1}')`).run();
database.exec(blueprintCheckPassesMigration);
assert.deepEqual({ ...database.prepare(`SELECT passes_json, settings_json, deferred_point_ids_json, deferred_count, not_applicable_count, shape_ready, ship_ready, handoff_ready
  FROM blueprint_checks WHERE id = 'bpc_schema02'`).get() }, { passes_json: null, settings_json: null, deferred_point_ids_json: null, deferred_count: 0,
  not_applicable_count: 0, shape_ready: null, ship_ready: null, handoff_ready: 1 }, "older checks read as having run every pass");
assert.deepEqual({ ...database.prepare("SELECT point_id, outcome, region_json, point_pass FROM blueprint_check_results WHERE check_id = 'bpc_schema02'").get() },
  { point_id: "open-item", outcome: "fail", region_json: '{"x":1}', point_pass: null }, "results stored before passes are kept");
assert.equal(database.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE name = 'blueprint_check_results_before_passes'").get()?.count, 0);
// The previous release's inserts still work.
database.prepare(`INSERT INTO blueprint_checks (id, blueprint_id, revision_id, screen_route, pass_count, fail_count, unverified_count, handoff_ready, principal, created_at)
  VALUES ('bpc_schema03', 'bp_schema01', 'bpr_schema01', '/exceptions', 1, 0, 0, 1, 'mcp', ?)`).run(timestamp);
const insertPassResult = database.prepare(`INSERT INTO blueprint_check_results (check_id, point_id, position, point_text, method, required, outcome, point_pass)
  VALUES ('bpc_schema03', ?, 0, 'Point.', 'phone', 1, ?, ?)`);
insertPassResult.run("old-style", "pass", null);
insertPassResult.run("deferred", "deferred", "phone");
insertPassResult.run("desk-only", "not_applicable", "phone");
assert.throws(() => insertPassResult.run("bad-pass", "pass", "refine"), "a stored point pass is one of the four passes");
assert.throws(() => insertPassResult.run("bad-outcome", "skipped", "shape"), "check outcomes are still constrained");
assert.throws(() => database.prepare("UPDATE blueprint_checks SET passes_json = 'shape' WHERE id = 'bpc_schema03'").run(), "passes are JSON");
assert.throws(() => database.prepare("UPDATE blueprint_checks SET ship_ready = 2 WHERE id = 'bpc_schema03'").run(), "readiness is a flag");
database.prepare("DELETE FROM blueprint_checks WHERE id = 'bpc_schema03'").run();
assert.equal(database.prepare("SELECT COUNT(*) AS count FROM blueprint_check_results WHERE check_id = 'bpc_schema03'").get()?.count, 0, "rebuilt results still cascade");

// 0079 records a trace's passes: older traces have none (they ran every pass); passes are JSON.
database.exec(traceCheckPassesMigration);
assert.equal(database.prepare("SELECT passes_json FROM ui_rule_traces WHERE id = 'trc_schema02'").get()?.passes_json, null);
database.prepare(`UPDATE ui_rule_traces SET passes_json = '["shape"]' WHERE id = 'trc_schema02'`).run();
assert.throws(() => database.prepare("UPDATE ui_rule_traces SET passes_json = 'shape' WHERE id = 'trc_schema02'").run(), "trace passes are JSON");

database.close();

// 0019 and 0020 were amended after they had already been applied, and Wrangler
// records applied migrations by filename, so the edits never ran where the
// originals had. 0025 repairs that. This rebuilds the pre-amendment shape and
// asserts the repair reaches the same schema a fresh deployment gets -- the live
// tenant rejected every webhook delivery with "no column named verified" until it
// ran.
const drifted = new DatabaseSync(":memory:");
drifted.exec(`CREATE TABLE pr_runs (
  id TEXT PRIMARY KEY, repository_id INTEGER NOT NULL, pull_request_number INTEGER NOT NULL,
  head_sha TEXT NOT NULL, status TEXT NOT NULL
);`);
drifted.exec(`CREATE TABLE github_webhook_events (
  id TEXT PRIMARY KEY, created_at TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('accepted', 'ignored', 'unverified', 'invalid', 'error')),
  delivery_id TEXT, event TEXT, action TEXT, repository TEXT, pull_request_number INTEGER,
  sender TEXT, pr_run_id TEXT, error TEXT, reason TEXT, details TEXT NOT NULL DEFAULT '[]'
);`);
drifted.prepare(
  "INSERT INTO github_webhook_events (id, created_at, outcome, event) VALUES ('evt_drift', ?, 'unverified', 'ping')"
).run(timestamp);
drifted.exec(await readFile(path.join(rootDir, "migrations/0025_pr_gate_schema_repair.sql"), "utf8"));

const repairedColumns = drifted.prepare(
  "SELECT name FROM pragma_table_info('github_webhook_events')"
).all().map((row) => String(row.name));
for (const column of ["verified", "attempts", "collapse_key"]) {
  assert.ok(repairedColumns.includes(column), `the repair must add ${column}`);
}
assert.equal(
  drifted.prepare("SELECT COUNT(*) AS count FROM github_webhook_events WHERE id = 'evt_drift'").get()?.count,
  1,
  "the repair must preserve existing audit rows"
);
assert.equal(
  drifted.prepare("SELECT verified FROM github_webhook_events WHERE id = 'evt_drift'").get()?.verified,
  0,
  "rows written before verification tracking must not be marked verified"
);
assert.throws(
  () => drifted.prepare(
    "INSERT INTO github_webhook_events (id, created_at, outcome, verified, collapse_key) VALUES ('bad', ?, 'error', 1, 'k')"
  ).run(timestamp),
  "the repair must restore the CHECK tying collapse_key to unverified rows"
);
drifted.close();

console.log("Cloudflare schema self-check passed");
