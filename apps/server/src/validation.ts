import { missingDescriptionSections } from "../../shared/descriptions.js";
import {
  FINDING_ANALYSIS_CONFIDENCES,
  type Finding,
  type FindingAnalysisConfidence,
  type ReproRun
} from "../../shared/types.js";
import { z } from "zod";
import { REPEATED_INCONCLUSIVE_REPRO_MESSAGE, shouldPauseCanonicalRepro } from "../../shared/video.js";
import { reproScriptErrorDetails, validateReproScript } from "./repro-script-preflight.js";

type FindingMetadata = Pick<
  Finding,
  | "title"
  | "description"
  | "severity"
  | "reproSteps"
  | "tags"
  | "agentName"
  | "sourceRunId"
  | "appBaseUrl"
  | "requiresAuth"
  | "authProfileId"
  | "notifySlack"
> & {
  analysis: string;
  analysisConfidence: FindingAnalysisConfidence;
  url: string;
  reproValidationRequired: boolean;
};

const findingMetadataKeys = [
  "title",
  "description",
  "analysis",
  "analysisConfidence",
  "url",
  "severity",
  "reproSteps",
  "tags",
  "agentName",
  "sourceRunId",
  "appBaseUrl",
  "requiresAuth",
  "authProfileId",
  "notifySlack",
  "reproValidationRequired"
] as const;
const allowedFindingMetadataKeys = new Set<string>(findingMetadataKeys);
const MCP_ACTIVITY_NAME_MAX_LENGTH = 100;
const MCP_ACTIVITY_ID_MAX_LENGTH = 200;
const MCP_ACTIVITY_ISSUE_MESSAGE_MAX_LENGTH = 1000;
const MCP_ACTIVITY_ISSUE_LIMIT = 100;
const MCP_ACTIVITY_MAX_DURATION_MS = 24 * 60 * 60 * 1000;
const MCP_ACTIVITY_MAX_SCRIPT_LINES = 2_000_000;
const MCP_TOOL_NAME_PATTERN = /^[A-Za-z0-9_.-]+$/;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

export const agentFeedbackSchema = z.object({
  feedback: z.string().trim().min(1, "feedback must not be empty.").max(5000, "feedback must be 5000 characters or fewer."),
  agentName: z.string().trim().min(1).max(100).optional(),
  sourceRunId: z.string().trim().min(1).max(200).optional()
}).strict();

export const agentFeedbackUpdateSchema = z.object({
  status: z.enum(["open", "addressed", "verified"]),
  resolution: z.string().trim().max(5000, "resolution must be 5000 characters or fewer.").nullable().optional(),
  pullRequestUrl: z.string().trim().max(2000, "pullRequestUrl must be 2000 characters or fewer.").nullable().optional()
}).strict().superRefine((value, context) => {
  if (value.status !== "open" && !value.resolution) {
    context.addIssue({ code: "custom", path: ["resolution"], message: "resolution is required." });
  }
  const pullRequestUrl = value.pullRequestUrl;
  if (value.status !== "open" && !pullRequestUrl) {
    context.addIssue({ code: "custom", path: ["pullRequestUrl"], message: "pullRequestUrl is required." });
  } else if (pullRequestUrl && (!URL.canParse(pullRequestUrl) || !["http:", "https:"].includes(new URL(pullRequestUrl).protocol))) {
    context.addIssue({ code: "custom", path: ["pullRequestUrl"], message: "pullRequestUrl must be an absolute http or https URL." });
  }
});

const mcpValidationIssueSchema = z.object({
  ruleId: z.string().trim().min(1).max(MCP_ACTIVITY_NAME_MAX_LENGTH),
  line: z.number().int().min(1).max(MCP_ACTIVITY_MAX_SCRIPT_LINES),
  message: z.string().trim().min(1).max(MCP_ACTIVITY_ISSUE_MESSAGE_MAX_LENGTH)
}).strict();

export const mcpActivitySchema = z.object({
  toolName: z.string().trim().min(1).max(MCP_ACTIVITY_NAME_MAX_LENGTH).regex(MCP_TOOL_NAME_PATTERN),
  status: z.enum(["success", "error"]),
  durationMs: z.number().int().min(0).max(MCP_ACTIVITY_MAX_DURATION_MS),
  serviceTokenId: z.string().trim().min(1).max(MCP_ACTIVITY_ID_MAX_LENGTH).optional(),
  serviceTokenName: z.string().trim().min(1).max(MCP_ACTIVITY_NAME_MAX_LENGTH).optional(),
  clientName: z.string().trim().min(1).max(MCP_ACTIVITY_NAME_MAX_LENGTH).optional(),
  clientVersion: z.string().trim().min(1).max(MCP_ACTIVITY_NAME_MAX_LENGTH).optional(),
  agentName: z.string().trim().min(1).max(MCP_ACTIVITY_NAME_MAX_LENGTH).optional(),
  sourceRunId: z.string().trim().min(1).max(MCP_ACTIVITY_ID_MAX_LENGTH).optional(),
  findingId: z.string().trim().min(1).max(MCP_ACTIVITY_ID_MAX_LENGTH).optional(),
  reproRunId: z.string().trim().min(1).max(MCP_ACTIVITY_ID_MAX_LENGTH).optional(),
  discoverySessionId: z.string().trim().min(1).max(MCP_ACTIVITY_ID_MAX_LENGTH).optional(),
  scriptSha256: z.string().regex(SHA256_HEX_PATTERN).optional(),
  validationErrors: z.array(mcpValidationIssueSchema).max(MCP_ACTIVITY_ISSUE_LIMIT).default([]),
  validationWarnings: z.array(mcpValidationIssueSchema).max(MCP_ACTIVITY_ISSUE_LIMIT).default([])
}).strict();

export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
    public details?: string[]
  ) {
    super(message);
  }
}

/** Stops repeated inconclusive canonical retests in both local and hosted entrypoints. */
export function enforceCanonicalReproPause(latest: ReproRun | null, previous: ReproRun | null) {
  if (shouldPauseCanonicalRepro(latest, previous)) throw new HttpError(409, REPEATED_INCONCLUSIVE_REPRO_MESSAGE);
}

export function apiErrorResponse(
  error: unknown,
  status: number,
  request: { method: string; path: string },
  ingestionGuide: () => unknown,
  publicServerError?: string
) {
  const message = error instanceof Error ? error.message : String(error);
  const details = (error as Error & { details?: string[] }).details;
  const hideInternalDetails = status >= 500 && Boolean(publicServerError);
  const ingestionHelp = status === 400 && request.method === "POST" && request.path === "/api/findings"
    ? { helpUrl: "/api/findings/schema", ingestion: ingestionGuide() }
    : {};
  return {
    error: hideInternalDetails ? publicServerError! : message,
    ...(!hideInternalDetails && details ? { details } : {}),
    ...ingestionHelp
  };
}

export function badRequest(message: string, details?: string[]) {
  return new HttpError(400, message, details);
}

export function enforceReproScriptPreflight(source: string, expectedReproStepCount?: number) {
  const result = validateReproScript(source, expectedReproStepCount);
  if (!result.accepted) {
    throw badRequest("reproScript failed deterministic preflight.", reproScriptErrorDetails(result));
  }
  return result;
}

/** Validate optional revised draft steps; the matching script must be supplied with them. */
export function parseReproValidationSteps(value: unknown, hasScript: boolean): string[] | undefined {
  if (value === undefined) return undefined;
  if (!hasScript) throw badRequest("reproSteps requires a revised reproScript.");
  const details: string[] = [];
  const steps = requiredSteps({ reproSteps: value }, details);
  if (details.length) {
    throw badRequest("reproSteps must be a non-empty array of non-empty strings.", details);
  }
  return steps;
}

export function parseAgentFeedback(raw: unknown) {
  const result = agentFeedbackSchema.safeParse(raw);
  if (result.success) return result.data;
  throw badRequest(
    "feedback does not match the agent feedback schema.",
    result.error.issues.map((issue) => `${issue.path.join(".") || "feedback"}: ${issue.message}`)
  );
}

export function parseAgentFeedbackUpdate(raw: unknown) {
  const result = agentFeedbackUpdateSchema.safeParse(raw);
  if (result.success) return result.data;
  throw badRequest(
    "update does not match the agent feedback schema.",
    result.error.issues.map((issue) => `${issue.path.join(".") || "update"}: ${issue.message}`)
  );
}

export function parseMcpActivity(raw: unknown) {
  const result = mcpActivitySchema.safeParse(raw);
  if (result.success) return result.data;
  throw badRequest(
    "activity does not match the MCP activity schema.",
    result.error.issues.map((issue) => `${issue.path.join(".") || "activity"}: ${issue.message}`)
  );
}

export function parseFindingMetadata(raw: unknown): FindingMetadata {
  if (typeof raw !== "string") {
    throw badRequest("metadata must be a JSON string.", [
      "metadata is required as a multipart field containing JSON."
    ]);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw badRequest("metadata must be valid JSON.", [
      error instanceof Error ? error.message : String(error)
    ]);
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw badRequest("metadata must be a JSON object.", [
      "Expected fields: title, description, analysis, analysisConfidence, severity, reproSteps, tags, url, agentName, sourceRunId, appBaseUrl, requiresAuth, authProfileId, notifySlack, reproValidationRequired."
    ]);
  }

  const metadata = parsed as Record<string, unknown>;
  const details: string[] = [];

  for (const key of Object.keys(metadata)) {
    if (!allowedFindingMetadataKeys.has(key)) {
      details.push(`metadata.${key} is not allowed. Allowed fields: ${findingMetadataKeys.join(", ")}.`);
    }
  }

  const title = requiredString(metadata, "title", details);
  const description = requiredString(metadata, "description", details);
  if (description) {
    for (const section of missingDescriptionSections(description)) {
      details.push(`metadata.description must include the "${section}:" section.`);
    }
  }
  const analysis = requiredString(metadata, "analysis", details);
  const analysisConfidence = requiredAnalysisConfidence(metadata, details);
  const url = requiredUrl(metadata, details);
  const severity = requiredSeverity(metadata, details);
  const reproSteps = requiredSteps(metadata, details);

  const authProfileId = optionalString(metadata, "authProfileId", details);
  const requiresAuth = optionalBoolean(metadata, "requiresAuth", details) ?? Boolean(authProfileId);
  if (!requiresAuth && authProfileId) {
    details.push("metadata.authProfileId requires metadata.requiresAuth to be true.");
  }
  if (requiresAuth && !authProfileId) {
    details.push("metadata.authProfileId is required when metadata.requiresAuth is true.");
  }

  const normalized = {
    title,
    description,
    analysis,
    analysisConfidence,
    url,
    severity,
    reproSteps,
    tags: validateTags(metadata.tags, details),
    agentName: optionalString(metadata, "agentName", details),
    sourceRunId: optionalString(metadata, "sourceRunId", details),
    appBaseUrl: optionalString(metadata, "appBaseUrl", details),
    requiresAuth,
    authProfileId,
    notifySlack: optionalBoolean(metadata, "notifySlack", details),
    reproValidationRequired: optionalBoolean(metadata, "reproValidationRequired", details) ?? false
  };

  if (details.length > 0) {
    throw badRequest("metadata does not match the finding schema.", details);
  }

  return normalized as FindingMetadata;
}

function requiredAnalysisConfidence(metadata: Record<string, unknown>, details: string[]): FindingAnalysisConfidence {
  const value = metadata.analysisConfidence;
  if (typeof value !== "string" || !FINDING_ANALYSIS_CONFIDENCES.includes(value as FindingAnalysisConfidence)) {
    details.push(`metadata.analysisConfidence must be one of: ${FINDING_ANALYSIS_CONFIDENCES.join(", ")}.`);
    return "low";
  }
  return value as FindingAnalysisConfidence;
}

function requiredString(metadata: Record<string, unknown>, key: string, details: string[]) {
  const value = metadata[key];
  if (value === undefined) {
    details.push(`metadata.${key} is required and must be a non-empty string.`);
    return "";
  }
  if (typeof value !== "string") {
    details.push(`metadata.${key} must be a string.`);
    return "";
  }
  const trimmed = value.trim();
  if (!trimmed) {
    details.push(`metadata.${key} must not be empty.`);
  }
  return trimmed;
}

function requiredUrl(metadata: Record<string, unknown>, details: string[]) {
  const value = requiredString(metadata, "url", details);
  if (!value) return value;
  if (!/^https?:\/\/[^\s/?#\\]+/i.test(value) || !URL.canParse(value)) {
    details.push("metadata.url must be a valid absolute http or https URL.");
  }
  return value;
}

function optionalString(metadata: Record<string, unknown>, key: string, details: string[]) {
  const value = metadata[key];
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") {
    details.push(`metadata.${key} must be a string when provided.`);
    return null;
  }
  return value.trim() || null;
}

function optionalBoolean(metadata: Record<string, unknown>, key: string, details: string[]) {
  const value = metadata[key];
  if (value === undefined || value === null) return null;
  if (typeof value !== "boolean") {
    details.push(`metadata.${key} must be a boolean when provided.`);
    return null;
  }
  return value;
}

function requiredSeverity(metadata: Record<string, unknown>, details: string[]) {
  const value = metadata.severity;
  if (value === undefined) {
    details.push("metadata.severity is required and must be a number from 1.0 to 10.0.");
    return 0;
  }
  if (typeof value !== "number" || !Number.isFinite(value)) {
    details.push("metadata.severity must be a number from 1.0 to 10.0.");
    return 0;
  }
  if (value < 1 || value > 10) {
    details.push("metadata.severity must be between 1.0 and 10.0.");
  }
  return value;
}

function requiredSteps(metadata: Record<string, unknown>, details: string[]) {
  const value = metadata.reproSteps;
  if (!Array.isArray(value)) {
    details.push("metadata.reproSteps is required and must be a non-empty array of strings.");
    return [];
  }
  if (value.length === 0) {
    details.push("metadata.reproSteps must include at least one step.");
  }
  return value.map((step, index) => {
    if (typeof step !== "string") {
      details.push(`metadata.reproSteps[${index}] must be a string.`);
      return "";
    }
    const trimmed = step.trim();
    if (!trimmed) {
      details.push(`metadata.reproSteps[${index}] must not be empty.`);
    }
    return trimmed;
  });
}

export function validateTags(value: unknown, details: string[], field = "metadata.tags", maxTags = 10) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    details.push(`${field} must be an array of strings when provided.`);
    return [];
  }
  if (value.length > maxTags) details.push(`${field} must include at most ${maxTags} tags.`);

  const tags = value.map((tag, index) => {
    if (typeof tag !== "string") {
      details.push(`${field}[${index}] must be a string.`);
      return "";
    }
    const trimmed = tag.trim();
    if (!trimmed) details.push(`${field}[${index}] must not be empty.`);
    if (trimmed.length > 32) details.push(`${field}[${index}] must be 32 characters or fewer.`);
    if (/[\u0000-\u001f\u007f]/.test(trimmed)) {
      details.push(`${field}[${index}] must not contain control characters.`);
    }
    return trimmed;
  });

  const comparableTags = tags.filter(Boolean).map((tag) => tag.toLowerCase());
  if (new Set(comparableTags).size !== comparableTags.length) {
    details.push(`${field} must not include duplicates.`);
  }
  return tags;
}
