import { z } from "zod";
import { publicText } from "./suite-check-output.js";

/**
 * Planned-ticket gate for merge-risk auto-merge eligibility.
 *
 * A pull request is "planned" only when its title or branch carries a Linear issue key and Linear confirms the
 * issue exists, belongs to an allowed team, predates the pull request, and is in Todo (`unstarted`) or In
 * Progress (`started`). Every failure to verify fails closed, never `valid`: a disconnected workspace
 * integration yields `linear_not_connected`, while rate limits, API failures, or malformed responses yield
 * `linear_unavailable`.
 *
 * Key detection is positional on purpose so version strings, SHA fragments, and encodings do not read as keys:
 * - Title: a bracketed key anywhere (`[ES-123]`, `(ES-123)`), a leading key followed by `:` or whitespace
 *   (`ES-123: Add export`), or a key right after a conventional-commit prefix (`feat(ES-123): x`, `fix: ES-123 x`).
 * - Branch: a key at the start of any `/`-separated segment, followed by the segment end, `-`, `_`, or `.`
 *   (`ES-123/add-export`, `es-123-add-export`, `feat/ES-123-x`, `tobi/es-123-x`).
 * Team keys are 2-7 letters, matched case-insensitively and normalised to upper case. When the title and the
 * branch both carry a key and they differ, the title wins: authors retitle pull requests more readily than they
 * rename branches, and the title is what reviewers see. The branch key is reported as `ignoredBranchKey`.
 */

export type TicketKey = {
  key: string;
  teamKey: string;
  number: number;
  source: "title" | "branch";
  ignoredBranchKey?: string;
};

export const PLANNED_TICKET_STATUSES = [
  "valid",
  "missing_key",
  "not_found",
  "team_not_allowed",
  "created_after_pr",
  "inactive_state",
  "linear_not_connected",
  "linear_unavailable"
] as const;

export type PlannedTicketStatus = (typeof PLANNED_TICKET_STATUSES)[number];

export type PlannedTicketResult = {
  status: PlannedTicketStatus;
  key?: string;
  url?: string;
  issueTitle?: string;
  stateName?: string;
  source?: "title" | "branch";
  ignoredBranchKey?: string;
};

export type LinearPlannedIssue = {
  identifier: string;
  url: string;
  title: string;
  createdAt: string;
  team: { key: string };
  state: { type: string; name: string };
};

export type LinearIssueReader = {
  issueByKey(key: string, signal?: AbortSignal): Promise<LinearPlannedIssue | null>;
};

const ACTIVE_STATE_TYPES = new Set(["unstarted", "started"]);

/** Letter-only prefixes that commonly precede `-<digits>` without naming a Linear team. */
const NON_TEAM_PREFIXES = new Set([
  "CVE", "GMT", "HTTP", "HTTPS", "IPV", "ISO", "MD", "NODE", "PEP", "PHP", "RFC", "SHA", "SSL", "TLS", "UTC", "UTF", "WIN"
]);

const KEY = String.raw`([A-Za-z]{2,7})-([1-9]\d{0,7})`;
const TITLE_PATTERNS = [
  new RegExp(String.raw`[[(]\s*${KEY}\s*[\])]`, "g"),
  new RegExp(String.raw`^\s*${KEY}(?=[:\s]|$)`, "g"),
  new RegExp(String.raw`^\s*[A-Za-z]+(?:\([^)]*\))?!?:\s*${KEY}(?=[\s:]|$)`, "g")
];
const BRANCH_SEGMENT_PATTERN = new RegExp(String.raw`^${KEY}(?=$|[-_.])`);

function ticketKey(teamKey: string, digits: string) {
  const team = teamKey.toUpperCase();
  if (NON_TEAM_PREFIXES.has(team)) return null;
  const number = Number(digits);
  return { key: `${team}-${number}`, teamKey: team, number };
}

function firstTitleKey(title: string) {
  const found: Array<{ index: number; key: NonNullable<ReturnType<typeof ticketKey>> }> = [];
  for (const pattern of TITLE_PATTERNS) {
    for (const match of title.matchAll(pattern)) {
      const key = ticketKey(match[1], match[2]);
      if (key) found.push({ index: match.index, key });
    }
  }
  return found.sort((left, right) => left.index - right.index)[0]?.key ?? null;
}

function firstBranchKey(branch: string) {
  for (const segment of branch.split("/")) {
    const match = BRANCH_SEGMENT_PATTERN.exec(segment);
    const key = match && ticketKey(match[1], match[2]);
    if (key) return key;
  }
  return null;
}

/** Extracts the Linear issue key a pull request claims, preferring the title over the branch. */
export function parseTicketKey(input: { title?: string | null; branch?: string | null }): TicketKey | null {
  const titleKey = firstTitleKey(input.title || "");
  const branchKey = firstBranchKey(input.branch || "");
  if (titleKey) {
    return {
      ...titleKey,
      source: "title",
      ...(branchKey && branchKey.key !== titleKey.key ? { ignoredBranchKey: branchKey.key } : {})
    };
  }
  return branchKey ? { ...branchKey, source: "branch" } : null;
}

function timestamp(value: string | Date) {
  return value instanceof Date ? value.getTime() : Date.parse(value);
}

export class LinearNotConnectedError extends Error {
  readonly code = "linear_not_connected" as const;
  status = 409;
}

export function isLinearNotConnectedError(error: unknown): boolean {
  if (error instanceof LinearNotConnectedError) return true;
  if (error instanceof Error) {
    if ((error as { code?: unknown }).code === "linear_not_connected") return true;
    if (/^Connect Linear before\b/i.test(error.message)) return true;
  }
  return false;
}

const LINEAR_SECRET_TOKENS = /\blin_(?:api|oauth)_[A-Za-z0-9._~+/=-]{6,}/gi;
const FAILURE_CAUSE_MAX = 200;

function redactLinearFailureCause(error: unknown): string {
  const raw = error instanceof Error ? `${error.name && error.name !== "Error" ? `${error.name}: ` : ""}${error.message}` : String(error);
  const redacted = publicText(raw).replace(LINEAR_SECRET_TOKENS, "[redacted-secret]").replace(/\s+/g, " ").trim() || "unknown_error";
  return redacted.length > FAILURE_CAUSE_MAX ? `${redacted.slice(0, FAILURE_CAUSE_MAX - 1)}…` : redacted;
}

/**
 * Verifies that a pull request links an active, pre-existing Linear issue from an allowed team.
 * An empty `allowedTeamKeys` list allows any team. Reader failures fail closed as `linear_not_connected`
 * (when Linear is not connected in workspace settings) or `linear_unavailable` (on transient/API errors).
 */
export async function verifyPlannedTicket(
  pr: { title?: string | null; branch?: string | null; prCreatedAt: string | Date },
  reader: LinearIssueReader,
  options: { allowedTeamKeys: readonly string[]; signal?: AbortSignal }
): Promise<PlannedTicketResult> {
  const prCreatedAt = timestamp(pr.prCreatedAt);
  if (!Number.isFinite(prCreatedAt)) throw new TypeError("verifyPlannedTicket requires a valid prCreatedAt timestamp.");
  const parsed = parseTicketKey(pr);
  if (!parsed) return { status: "missing_key" };
  const claim = {
    key: parsed.key,
    source: parsed.source,
    ...(parsed.ignoredBranchKey ? { ignoredBranchKey: parsed.ignoredBranchKey } : {})
  };
  const allowed = new Set(options.allowedTeamKeys.map((key) => key.trim().toUpperCase()).filter(Boolean));
  if (allowed.size && !allowed.has(parsed.teamKey)) return { status: "team_not_allowed", ...claim };

  let issue: LinearPlannedIssue | null;
  try {
    issue = await reader.issueByKey(parsed.key, options.signal);
  } catch (error) {
    const status = isLinearNotConnectedError(error) ? "linear_not_connected" : "linear_unavailable";
    console.warn("Merge risk Linear issue lookup failed", {
      kind: status === "linear_not_connected" ? "merge_risk_linear_not_connected" : "merge_risk_linear_unavailable",
      key: parsed.key,
      cause: redactLinearFailureCause(error)
    });
    return { status, ...claim };
  }
  if (!issue) return { status: "not_found", ...claim };

  const issueCreatedAt = timestamp(issue.createdAt);
  if (!Number.isFinite(issueCreatedAt) || !issue.team?.key || !issue.state?.type) {
    return { status: "linear_unavailable", ...claim };
  }
  const found = {
    ...claim,
    key: issue.identifier || parsed.key,
    url: issue.url,
    issueTitle: issue.title,
    stateName: issue.state.name
  };
  if (allowed.size && !allowed.has(issue.team.key.toUpperCase())) return { status: "team_not_allowed", ...found };
  if (!(issueCreatedAt < prCreatedAt)) return { status: "created_after_pr", ...found };
  if (!ACTIVE_STATE_TYPES.has(issue.state.type)) return { status: "inactive_state", ...found };
  return { status: "valid", ...found };
}

/** One-line, human-readable explanation of a planned-ticket result for the merge-risk check text. */
export function plannedTicketMessage(result: PlannedTicketResult) {
  const key = result.key || "the linked Linear issue";
  const ignored = result.ignoredBranchKey ? ` (title key used; branch names ${result.ignoredBranchKey})` : "";
  switch (result.status) {
    case "valid":
      return `Planned in ${key}${result.stateName ? ` (${result.stateName})` : ""}${ignored}`;
    case "missing_key":
      return "No Linear issue key in the branch or title";
    case "not_found":
      return `Linear issue ${key} was not found${ignored}`;
    case "team_not_allowed":
      return `Linear issue ${key} is not in a team allowed for this repository${ignored}`;
    case "created_after_pr":
      return `Linear issue ${key} was created after this pull request was opened${ignored}`;
    case "inactive_state":
      return `Linear issue ${key} is ${result.stateName || "not active"}; it must be Todo or In Progress${ignored}`;
    case "linear_not_connected":
      return `Could not verify ${key} with Linear because Linear is not connected in workspace settings; a human must review${ignored}`;
    case "linear_unavailable":
      return `Could not verify ${key} with Linear (Linear unavailable); a human must review${ignored}`;
  }
}

const issueSchema = z.object({
  identifier: z.string().min(1),
  url: z.url(),
  title: z.string(),
  createdAt: z.iso.datetime({ offset: true }),
  team: z.object({ key: z.string().min(1) }).strict(),
  state: z.object({ type: z.string().min(1), name: z.string() }).strict()
}).strict();

const responseSchema = z.object({
  data: z.object({ issue: issueSchema.nullable() }).strict().nullable().optional(),
  errors: z.array(z.object({
    message: z.string(),
    extensions: z.object({ code: z.string().optional() }).loose().optional()
  }).loose()).optional()
}).loose();

export class LinearIssueReadError extends Error {
  status = 502;
}

const PLANNED_ISSUE_QUERY = `query BugsprayMergeRiskIssue($id: String!) {
  issue(id: $id) { identifier url title createdAt team { key } state { type name } }
}`;

/**
 * Linear GraphQL reader for the planned-ticket gate. `authorization` returns the `Bearer …` header for the
 * tenant's existing Linear OAuth connection (the same provider findings use, e.g. `workerLinearAuthorization(env)`
 * in worker-app.ts), so no new credential type is involved. `issue(id:)` accepts issue identifiers like `ES-123`.
 * Linear answers unknown or inaccessible identifiers with an "Entity not found" error, which maps to `null`;
 * any other error, HTTP failure, timeout, or schema mismatch throws without echoing the token.
 */
export function createLinearIssueReader(options: {
  apiUrl: string;
  authorization: () => string | Promise<string>;
  timeoutMs?: number;
  fetch?: typeof fetch;
}): LinearIssueReader {
  const request = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 10_000;
  return {
    async issueByKey(key, signal) {
      const timeout = AbortSignal.timeout(timeoutMs);
      const response = await request(options.apiUrl, {
        method: "POST",
        headers: { Authorization: await options.authorization(), "Content-Type": "application/json" },
        body: JSON.stringify({ query: PLANNED_ISSUE_QUERY, variables: { id: key } }),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout
      });
      if (response.status === 429) throw new LinearIssueReadError("Linear rate limited the issue lookup.");
      const parsed = responseSchema.safeParse(await response.json().catch(() => null));
      if (!parsed.success) {
        throw new LinearIssueReadError(`Linear issue lookup returned an invalid response (HTTP ${response.status}).`);
      }
      const errors = parsed.data.errors || [];
      if (errors.length && errors.every((error) => /^Entity not found\b/i.test(error.message))) return null;
      if (errors.some((error) => error.extensions?.code === "RATELIMITED")) {
        throw new LinearIssueReadError("Linear rate limited the issue lookup.");
      }
      if (!response.ok) throw new LinearIssueReadError(`Linear issue lookup failed with HTTP ${response.status}.`);
      if (errors.length) {
        throw new LinearIssueReadError(`Linear rejected the issue lookup: ${errors.map((error) => error.message).join("; ")}.`);
      }
      if (!parsed.data.data) throw new LinearIssueReadError("Linear issue lookup returned no data.");
      return parsed.data.data.issue;
    }
  };
}
