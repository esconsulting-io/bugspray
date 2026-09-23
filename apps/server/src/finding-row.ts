import type {
  Finding,
  FindingStatus,
  FindingStatusDetail,
  ReproOutcome,
  ReproRun,
  ReproRunStatus,
  ReproScriptReplacementStatus
} from "../../shared/types.js";
import { parseJson } from "./utils.js";

export function asFinding(row: Record<string, unknown>): Finding {
  return {
    id: String(row.id),
    publicNumber: Number(row.public_number),
    title: String(row.title),
    description: String(row.description),
    analysis: row.analysis ? String(row.analysis) : null,
    analysisConfidence: row.analysis_confidence
      ? String(row.analysis_confidence) as Finding["analysisConfidence"]
      : null,
    url: row.url ? String(row.url) : null,
    severity: Number(row.severity),
    status: String(row.status) as FindingStatus,
    assigneeEmail: row.assignee_email ? String(row.assignee_email) : null,
    reproValidationStatus: String(row.repro_validation_status || "not_required") as Finding["reproValidationStatus"],
    activeReproScriptArtifactId: row.active_repro_script_artifact_id
      ? String(row.active_repro_script_artifact_id)
      : null,
    falsePositiveFeedback: row.false_positive_feedback && !row.false_positive_feedback_deleted_at
      ? String(row.false_positive_feedback)
      : null,
    reproSteps: parseJson<string[]>(row.repro_steps, []),
    tags: parseJson<string[]>(row.tags, []),
    agentName: row.agent_name ? String(row.agent_name) : null,
    sourceRunId: row.source_run_id ? String(row.source_run_id) : null,
    appBaseUrl: row.app_base_url ? String(row.app_base_url) : null,
    requiresAuth: Number(row.requires_auth) === 1,
    authProfileId: row.auth_profile_id ? String(row.auth_profile_id) : null,
    notifySlack: row.notify_slack === null || row.notify_slack === undefined ? null : Number(row.notify_slack) === 1,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    archivedAt: row.archived_at ? String(row.archived_at) : null,
    lastReproRunId: row.last_repro_run_id ? String(row.last_repro_run_id) : null,
    linearIssueId: row.linear_issue_id ? String(row.linear_issue_id) : null,
    linearIssueIdentifier: row.linear_issue_identifier ? String(row.linear_issue_identifier) : null,
    linearIssueUrl: row.linear_issue_url ? String(row.linear_issue_url) : null,
    cursorAgentId: row.cursor_agent_id ? String(row.cursor_agent_id) : null,
    cursorAgentUrl: row.cursor_agent_url ? String(row.cursor_agent_url) : null,
    cursorAgentError: row.cursor_agent_error ? String(row.cursor_agent_error) : null,
    githubIssueNumber: row.github_issue_number === null || row.github_issue_number === undefined
      ? null
      : Number(row.github_issue_number),
    githubIssueUrl: row.github_issue_url ? String(row.github_issue_url) : null,
    latestOutcome: row.latest_outcome ? String(row.latest_outcome) as ReproOutcome : null,
    latestRunnerStatus: row.latest_runner_status === undefined
      ? undefined
      : row.latest_runner_status ? String(row.latest_runner_status) as ReproRunStatus : null,
    latestReproAt: row.latest_repro_at === undefined ? undefined : row.latest_repro_at ? String(row.latest_repro_at) : null,
    artifactCount: row.artifact_count === undefined ? undefined : Number(row.artifact_count),
    hasReproScript: row.has_repro_script === undefined ? undefined : Number(row.has_repro_script) === 1
  };
}

export function findingStatusDetail(
  finding: Finding,
  latestReproRun: ReproRun | null,
  reproReplacementStatus: ReproScriptReplacementStatus,
  latestReproReplacementRun: ReproRun | null
): FindingStatusDetail {
  return {
    id: finding.id,
    publicNumber: finding.publicNumber,
    status: finding.status,
    reproValidationStatus: finding.reproValidationStatus,
    activeReproScriptArtifactId: finding.activeReproScriptArtifactId,
    lastReproRunId: finding.lastReproRunId,
    latestReproRun,
    reproReplacementStatus,
    latestReproReplacementRun,
    archivedAt: finding.archivedAt,
    updatedAt: finding.updatedAt
  };
}
