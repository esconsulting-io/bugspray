import { missingDescriptionSections } from "../../shared/descriptions.js";
import type { Finding } from "../../shared/types.js";
import { z } from "zod";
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
> & {
  url: string;
  reproValidationRequired: boolean;
};

const findingMetadataKeys = [
  "title",
  "description",
  "url",
  "severity",
  "reproSteps",
  "tags",
  "agentName",
  "sourceRunId",
  "appBaseUrl",
  "requiresAuth",
  "authProfileId",
  "reproValidationRequired"
] as const;
const allowedFindingMetadataKeys = new Set<string>(findingMetadataKeys);

export const agentFeedbackSchema = z.object({
  feedback: z.string().trim().min(1, "feedback must not be empty.").max(5000, "feedback must be 5000 characters or fewer."),
  agentName: z.string().trim().min(1).max(100).optional(),
  sourceRunId: z.string().trim().min(1).max(200).optional()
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

export function badRequest(message: string, details?: string[]) {
  return new HttpError(400, message, details);
}

export function enforceReproScriptPreflight(source: string) {
  const result = validateReproScript(source);
  if (!result.accepted) {
    throw badRequest("reproScript failed deterministic preflight.", reproScriptErrorDetails(result));
  }
  return result;
}

export function parseAgentFeedback(raw: unknown) {
  const result = agentFeedbackSchema.safeParse(raw);
  if (result.success) return result.data;
  throw badRequest(
    "feedback does not match the agent feedback schema.",
    result.error.issues.map((issue) => `${issue.path.join(".") || "feedback"}: ${issue.message}`)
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
      "Expected fields: title, description, severity, reproSteps, tags, url, agentName, sourceRunId, appBaseUrl, requiresAuth, authProfileId, reproValidationRequired."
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
    url,
    severity,
    reproSteps,
    tags: validateTags(metadata.tags, details),
    agentName: optionalString(metadata, "agentName", details),
    sourceRunId: optionalString(metadata, "sourceRunId", details),
    appBaseUrl: optionalString(metadata, "appBaseUrl", details),
    requiresAuth,
    authProfileId,
    reproValidationRequired: optionalBoolean(metadata, "reproValidationRequired", details) ?? false
  };

  if (details.length > 0) {
    throw badRequest("metadata does not match the finding schema.", details);
  }

  return normalized as FindingMetadata;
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
