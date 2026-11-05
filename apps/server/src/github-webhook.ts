import { previewBackendCommand } from "../../shared/preview-selection.js";
import type { PrRunTriggerSource } from "../../shared/types.js";
import { z } from "zod";
import { badRequest } from "./validation.js";

export const GITHUB_WEBHOOK_PATH = "/api/integrations/github/webhook";
export const GITHUB_WEBHOOK_EVENT_HEADER = "x-github-event";
export const GITHUB_WEBHOOK_DELIVERY_HEADER = "x-github-delivery";
export const GITHUB_WEBHOOK_SIGNATURE_HEADER = "x-hub-signature-256";
/** GitHub caps deliveries at 25 MB; real pull request and comment payloads stay far below this. */
export const GITHUB_WEBHOOK_BODY_LIMIT = "2mb";
export const PR_GATE_LABEL = "bugspray";
export const PR_GATE_MENTION = "@bugspray";
export const GITHUB_WEBHOOK_HEADER_MAX_LENGTH = 100;
/**
 * The author associations that imply write access to the repository. GitHub reports the
 * commenter's relationship on every issue_comment delivery, and only these three mean the
 * commenter could have pushed the commit the gate is about to check. Anything else, including an
 * association GitHub adds later, is refused: the comment trigger is the only gate entry point a
 * stranger can reach, and a run mints an installation token and opens a merge-gating check run.
 */
export const PR_GATE_WRITE_ASSOCIATIONS: readonly string[] = ["OWNER", "MEMBER", "COLLABORATOR"];

/**
 * Characters that render as nothing: zero-width spaces and joiners, soft hyphens, bidi controls,
 * and the byte order mark. They are treated as word characters rather than delimiters, so a
 * mention that only looks like one because an invisible character was hidden beside it does not
 * count as an invocation.
 */
const INVISIBLE_CHARACTERS = "\\u00AD\\u034F\\u061C\\u115F\\u1160\\u17B4\\u17B5\\u180B-\\u180E" +
  "\\u200B-\\u200F\\u202A-\\u202E\\u2060-\\u2064\\u2066-\\u206F\\u3164\\uFE00-\\uFE0F\\uFEFF\\uFFA0";
const MENTION_PATTERN = new RegExp(
  `(?:^|[^A-Za-z0-9_@/${INVISIBLE_CHARACTERS}-])@bugspray(?![A-Za-z0-9_${INVISIBLE_CHARACTERS}-])`,
  "i"
);
const HTML_COMMENT_PATTERN = /<!--[\s\S]*?-->/g;
/** Captures the fence run and whatever follows it, so a closing fence can be told from an opening one. */
const CODE_FENCE_PATTERN = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/;
const BLOCK_QUOTE_PATTERN = /^[ \t]{0,3}>/;
const INLINE_CODE_PATTERN = /`+[^`]*`+/g;
const SIGNATURE_PATTERN = /^sha256=[0-9a-f]{64}$/;
const REPOSITORY_PATTERN = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const COMMIT_SHA_PATTERN = /^[0-9a-f]{7,64}$/;

export type GitHubWebhookHeaders = {
  event: string;
  deliveryId: string;
  signature: string;
};

export type GitHubWebhookTrigger = "gate_requested" | "pull_request_closed" | "ignored";

export type GitHubWebhookEvent = {
  previewSelectionRequested?: boolean;
  commentId?: number;
  trigger: GitHubWebhookTrigger;
  reason: string | null;
  action: string;
  installationId: number | null;
  repositoryId: number;
  repository: string;
  pullRequestNumber: number;
  pullRequestUrl: string;
  /** Present on pull_request deliveries only. Comment triggers resolve the head through the API. */
  headSha: string | null;
  triggerSource: PrRunTriggerSource | null;
  triggeredBy: string | null;
};

const repositorySchema = z.object({
  id: z.number().int().positive(),
  full_name: z.string().trim().regex(REPOSITORY_PATTERN, "repository.full_name must be owner/name.")
});

const installationSchema = z.object({ id: z.number().int().positive() });

const senderSchema = z.object({ login: z.string().trim().min(1).max(200) });

const httpUrl = z.string().trim().min(1).max(2000).refine(
  (value) => URL.canParse(value) && ["http:", "https:"].includes(new URL(value).protocol),
  "must be an absolute http or https URL."
);

const pullRequestEventSchema = z.object({
  action: z.string().trim().min(1).max(100),
  repository: repositorySchema,
  installation: installationSchema.optional(),
  sender: senderSchema.optional(),
  label: z.object({ name: z.string().trim().min(1).max(200) }).optional(),
  pull_request: z.object({
    number: z.number().int().positive(),
    html_url: httpUrl,
    head: z.object({ sha: z.string().trim().regex(COMMIT_SHA_PATTERN, "head.sha must be a commit SHA.") })
  })
});

const issueCommentEventSchema = z.object({
  action: z.string().trim().min(1).max(100),
  repository: repositorySchema,
  installation: installationSchema.optional(),
  sender: senderSchema.optional(),
  comment: z.object({
    id: z.number().int().positive().optional(),
    body: z.string().max(262_144).nullable(),
    /** Optional in the schema so an absent association is refused with a logged reason rather than a 400. */
    author_association: z.string().trim().max(100).optional()
  }),
  issue: z.object({
    number: z.number().int().positive(),
    html_url: httpUrl,
    pull_request: z.object({ html_url: httpUrl.optional() }).optional()
  })
});

/**
 * Reads the delivery headers GitHub always sends. Values are truncated rather than rejected so an
 * unverified attempt can still be logged with whatever the caller claimed.
 */
export function readGitHubWebhookHeaders(read: (name: string) => string | undefined): GitHubWebhookHeaders {
  return {
    event: truncateHeader(read(GITHUB_WEBHOOK_EVENT_HEADER)),
    deliveryId: truncateHeader(read(GITHUB_WEBHOOK_DELIVERY_HEADER)),
    signature: truncateHeader(read(GITHUB_WEBHOOK_SIGNATURE_HEADER))
  };
}

export async function verifyGitHubWebhookSignature(secret: string, signature: string, body: Uint8Array) {
  if (!secret || !SIGNATURE_PATTERN.test(signature)) return false;
  return constantTimeEquals(await githubWebhookSignature(secret, body), signature);
}

export async function githubWebhookSignature(secret: string, body: Uint8Array) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, body));
  let digest = "";
  for (const byte of mac) digest += byte.toString(16).padStart(2, "0");
  return `sha256=${digest}`;
}

export function parseGitHubWebhookPayload(body: Uint8Array): unknown {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(body);
  } catch {
    throw badRequest("The GitHub webhook payload must be UTF-8 encoded.");
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw badRequest("The GitHub webhook payload must be valid JSON.", [
      error instanceof Error ? error.message : String(error)
    ]);
  }
}

/**
 * Classifies a verified delivery. Supported triggers are the `bugspray` label on a pull request,
 * an `@bugspray` comment on a pull request, and a closed pull request. Everything else, including
 * unsupported events, is reported as ignored with a reason rather than treated as a failure.
 */
export function classifyGitHubWebhookEvent(event: string, payload: unknown): GitHubWebhookEvent | null {
  if (event === "pull_request") return classifyPullRequestEvent(payload);
  if (event === "issue_comment") return classifyIssueCommentEvent(payload);
  return null;
}

function classifyPullRequestEvent(payload: unknown): GitHubWebhookEvent {
  const parsed = parsePayload(pullRequestEventSchema, payload, "pull_request");
  const base = {
    action: parsed.action,
    installationId: parsed.installation?.id ?? null,
    repositoryId: parsed.repository.id,
    repository: parsed.repository.full_name,
    pullRequestNumber: parsed.pull_request.number,
    pullRequestUrl: parsed.pull_request.html_url,
    headSha: parsed.pull_request.head.sha,
    triggeredBy: parsed.sender?.login ?? null
  };
  if (parsed.action === "closed") {
    return { ...base, trigger: "pull_request_closed", reason: null, triggerSource: null };
  }
  if (parsed.action !== "labeled") {
    return { ...base, trigger: "ignored", reason: `pull_request.${parsed.action} is not a gate trigger.`, triggerSource: null };
  }
  if (parsed.label?.name.trim().toLowerCase() !== PR_GATE_LABEL) {
    return {
      ...base,
      trigger: "ignored",
      reason: `Label ${parsed.label?.name || "(none)"} is not the ${PR_GATE_LABEL} gate label.`,
      triggerSource: null
    };
  }
  return { ...base, trigger: "gate_requested", reason: null, triggerSource: "label" };
}

function classifyIssueCommentEvent(payload: unknown): GitHubWebhookEvent {
  const parsed = parsePayload(issueCommentEventSchema, payload, "issue_comment");
  const base = {
    action: parsed.action,
    installationId: parsed.installation?.id ?? null,
    repositoryId: parsed.repository.id,
    repository: parsed.repository.full_name,
    pullRequestNumber: parsed.issue.number,
    pullRequestUrl: parsed.issue.pull_request?.html_url || parsed.issue.html_url,
    headSha: null,
    triggeredBy: parsed.sender?.login ?? null,
    triggerSource: null,
    ...(parsed.action === "created" && parsed.issue.pull_request && parsed.comment.id && previewBackendCommand(parsed.comment.body || "") ? { previewSelectionRequested: true, commentId: parsed.comment.id } : {})
  };
  if (parsed.action !== "created") {
    return { ...base, trigger: "ignored", reason: `issue_comment.${parsed.action} is not a gate trigger.` };
  }
  if (!parsed.issue.pull_request) {
    return { ...base, trigger: "ignored", reason: "The comment is on an issue rather than a pull request." };
  }
  if (!MENTION_PATTERN.test(invocableText(parsed.comment.body || ""))) {
    return { ...base, trigger: "ignored", reason: `The comment does not mention ${PR_GATE_MENTION}.` };
  }
  // Checked after the mention so this reason only appears when someone actually tried to invoke
  // the gate, rather than on every comment an outside contributor writes.
  const association = (parsed.comment.author_association || "").trim().toUpperCase();
  if (!PR_GATE_WRITE_ASSOCIATIONS.includes(association)) {
    return {
      ...base,
      trigger: "ignored",
      reason: `${parsed.sender?.login || "The commenter"} has ${association || "no"} repository association; ` +
        `the ${PR_GATE_MENTION} trigger requires write access.`
    };
  }
  return { ...base, trigger: "gate_requested", reason: null, triggerSource: "comment" };
}

/**
 * Reduces a comment to the text GitHub renders as prose. HTML comments are invisible in the
 * rendered markdown, fenced and inline code render literally rather than as a mention, and a
 * quoted line repeats someone else's words rather than making a request. Every rule only removes
 * text, so a mention has to survive all of them to count as an invocation. That direction is
 * deliberate: over-removal costs a trigger the author can repeat, while under-removal lets a
 * quoted or invisible mention open a real run on someone else's behalf.
 */
function invocableText(body: string) {
  const lines: string[] = [];
  let openFence: string | null = null;
  for (const line of body.replace(HTML_COMMENT_PATTERN, " ").split(/\r?\n/)) {
    const fence = line.match(CODE_FENCE_PATTERN);
    if (openFence) {
      // A fence is only closed by a run at least as long as its opener carrying no info string.
      if (fence && fence[1]!.startsWith(openFence) && !fence[2]!.trim()) openFence = null;
      continue;
    }
    if (fence) {
      openFence = fence[1]!;
      continue;
    }
    if (BLOCK_QUOTE_PATTERN.test(line)) continue;
    lines.push(line.replace(INLINE_CODE_PATTERN, " "));
  }
  return lines.join("\n");
}

function parsePayload<T extends z.ZodType>(schema: T, payload: unknown, event: string): z.infer<T> {
  const result = schema.safeParse(payload);
  if (result.success) return result.data;
  throw badRequest(`The ${event} payload does not match the GitHub webhook schema.`, result.error.issues.map(
    (issue) => `${issue.path.join(".") || event}: ${issue.message}`
  ));
}

function truncateHeader(value: string | undefined) {
  return (value || "").trim().slice(0, GITHUB_WEBHOOK_HEADER_MAX_LENGTH);
}

/**
 * Compares two equal-purpose strings without an early exit so a wrong signature cannot be
 * recovered byte by byte from response timing.
 */
function constantTimeEquals(expected: string, candidate: string) {
  const expectedBytes = new TextEncoder().encode(expected);
  const candidateBytes = new TextEncoder().encode(candidate);
  let mismatch = expectedBytes.length ^ candidateBytes.length;
  for (let index = 0; index < expectedBytes.length; index += 1) {
    mismatch |= expectedBytes[index]! ^ (candidateBytes[index] ?? 0);
  }
  return mismatch === 0;
}
