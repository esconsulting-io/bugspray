import type { AgentFeedback, IngestionEvent, IngestionOutcome, McpActivity } from "../../shared/types.js";
import { parseJson } from "./utils.js";

export function summarizeIngestionOutcomeRows(rows: Record<string, unknown>[]) {
  const byOutcome = Object.fromEntries(
    (["success", "schema_error", "upload_error", "server_error"] satisfies IngestionOutcome[])
      .map((outcome) => [outcome, 0])
  ) as Record<IngestionOutcome, number>;
  rows.forEach((row) => {
    const outcome = String(row.outcome) as IngestionOutcome;
    if (outcome in byOutcome) byOutcome[outcome] = Number(row.count);
  });
  const total = Object.values(byOutcome).reduce((sum, count) => sum + count, 0);
  const successes = byOutcome.success;
  return { byOutcome, total, successes, errors: total - successes };
}

export function asIngestionEvent(row: Record<string, unknown>): IngestionEvent {
  return {
    id: String(row.id),
    createdAt: String(row.created_at),
    outcome: String(row.outcome) as IngestionOutcome,
    agentName: row.agent_name ? String(row.agent_name) : null,
    sourceRunId: row.source_run_id ? String(row.source_run_id) : null,
    findingId: row.finding_id ? String(row.finding_id) : null,
    error: row.error ? String(row.error) : null,
    details: parseJson<string[]>(row.details, []),
    metadataTitle: row.metadata_title ? String(row.metadata_title) : null,
    metadataFields: parseJson<string[]>(row.metadata_fields, []),
    artifactCount: Number(row.artifact_count || 0)
  };
}

export function asAgentFeedback(row: Record<string, unknown>): AgentFeedback {
  return {
    id: String(row.id),
    feedback: String(row.feedback),
    agentName: row.agent_name ? String(row.agent_name) : null,
    sourceRunId: row.source_run_id ? String(row.source_run_id) : null,
    status: String(row.status || "open") as AgentFeedback["status"],
    resolution: row.resolution ? String(row.resolution) : null,
    pullRequestUrl: row.pull_request_url ? String(row.pull_request_url) : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at || row.created_at)
  };
}

export function asMcpActivity(row: Record<string, unknown>): McpActivity {
  return {
    id: String(row.id),
    toolName: String(row.tool_name),
    status: String(row.status) as McpActivity["status"],
    durationMs: Number(row.duration_ms),
    serviceTokenId: row.service_token_id ? String(row.service_token_id) : null,
    serviceTokenName: row.service_token_name ? String(row.service_token_name) : null,
    clientName: row.client_name ? String(row.client_name) : null,
    clientVersion: row.client_version ? String(row.client_version) : null,
    agentName: row.agent_name ? String(row.agent_name) : null,
    sourceRunId: row.source_run_id ? String(row.source_run_id) : null,
    findingId: row.finding_id ? String(row.finding_id) : null,
    findingPublicNumber: row.finding_public_number === null || row.finding_public_number === undefined
      ? null
      : Number(row.finding_public_number),
    reproRunId: row.repro_run_id ? String(row.repro_run_id) : null,
    discoverySessionId: row.discovery_session_id ? String(row.discovery_session_id) : null,
    scriptSha256: row.script_sha256 ? String(row.script_sha256) : null,
    validationErrors: parseJson(row.validation_errors, []),
    validationWarnings: parseJson(row.validation_warnings, []),
    createdAt: String(row.created_at)
  };
}
