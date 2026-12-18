import { z } from "zod";
import type { GitHubRepositoryClient } from "./github-suite-actions.js";
import { mergeRiskBand } from "./merge-risk.js";
import { PLANNED_TICKET_STATUSES } from "./merge-risk-ticket.js";

// The "planned ticket" guidance comment: one sticky comment on a pull request the merge-risk check scored but
// that cannot auto-merge because it is not linked to a planned Linear issue. It says what is missing and how
// to fix it, and is edited in place (never duplicated) as the pull request changes. Once the pull request is
// linked, the same comment is edited to say so; a pull request that was planned from the start gets none.
//
// Like the check, the comment is public, so the caller sends structured data only and the text is rendered
// here. No caller can put free markdown on a pull request.

export const TICKET_GUIDANCE_MARKER = "<!-- bugspray:merge-risk-planned-ticket -->";
/** GitHub lists 100 comments per page; a pull request with more than this many pages is not searched further. */
export const TICKET_GUIDANCE_COMMENT_PAGES = 5;

const teamKey = z.string().regex(/^[A-Z]{2,7}$/);
const issueKey = z.string().regex(/^[A-Z]{2,7}-[1-9][0-9]{0,7}$/);
const score = z.number().int().min(0).max(100);

export const ticketGuidanceSchema = z.object({
  kind: z.literal("ticket-guidance"),
  pr: z.number().int().positive(),
  candidate: z.string().regex(/^[a-f0-9]{40}$/),
  mode: z.enum(["shadow", "enforce"]),
  score, threshold: score,
  suites: z.enum(["passed", "failed"]),
  ticket: z.object({
    status: z.enum(PLANNED_TICKET_STATUSES),
    key: issueKey.optional(),
    url: z.string().max(400).regex(/^https:\/\/linear\.app\/[A-Za-z0-9._~%/-]{1,380}$/).optional(),
    stateName: z.string().min(1).max(60).regex(/^[^\u0000-\u001f\u007f`*_[\]<>|\\]+$/).optional()
  }).strict(),
  allowedTeamKeys: z.array(teamKey).max(20)
}).strict();
export type TicketGuidanceOperation = z.infer<typeof ticketGuidanceSchema>;

const code = (value: string) => `\`${value}\``;

/** What is wrong with the link, and what the author does about it. */
function missing(op: TicketGuidanceOperation): { what: string; fix: string } {
  const key = op.ticket.key ? code(op.ticket.key) : "the linked issue";
  const example = op.allowedTeamKeys[0] ?? "ENG";
  const allowed = op.allowedTeamKeys.length ? ` (${op.allowedTeamKeys.map(code).join(", ")})` : "";
  const howToLink = `Put the issue key in the title, e.g. ${code(`${example}-123: Add export`)} or ${code(`[${example}-123] Add export`)}, or start the branch name with it, e.g. ${code(`${example.toLowerCase()}-123-add-export`)}.`;
  switch (op.ticket.status) {
    case "missing_key": return { what: "No Linear issue key in the title or the branch name.", fix: howToLink };
    case "not_found": return { what: `${key} is not a Linear issue Bugspray can find.`, fix: `Check the key, or link a different issue. ${howToLink}` };
    case "team_not_allowed": return { what: `${key} belongs to a Linear team this repository does not accept for auto-merge${allowed}.`, fix: `Link an issue from an accepted team${allowed}.` };
    case "created_after_pr": return { what: `${key} was created after this pull request was opened. Auto-merge is for work that was planned before it started.`, fix: "Link an issue that existed before this pull request was opened, or have a human review and merge it." };
    case "inactive_state": return { what: `${key} is ${op.ticket.stateName ? code(op.ticket.stateName) : "not active"}; it must be in Todo or In Progress.`, fix: `Move ${key} to Todo or In Progress in Linear.` };
    case "linear_not_connected": return { what: `Bugspray could not check ${key} because Linear is not connected for this workspace.`, fix: "A Bugspray workspace admin connects Linear in Settings. Until then, a human reviews and merges this pull request." };
    case "linear_unavailable": return { what: `Bugspray could not verify ${key} because Linear was unavailable or did not answer.`, fix: "Check the Linear integration in Settings or push again once Linear is reachable. Until then, a human reviews and merges this pull request." };
    case "valid": return { what: "", fix: "" };
  }
}

/** How the score and suites stand beside the ticket, so the author knows whether linking is all that is missing. */
function scoreLine(op: TicketGuidanceOperation) {
  const band = `**Merge risk ${op.score}/100 (${mergeRiskBand(op.score, op.threshold)})**`;
  if (op.suites === "failed") return `${band}. The registered suites failed, so this pull request needs a human review whatever it links to.`;
  if (op.score > op.threshold) return `${band}, above this repository's auto-merge threshold of ${op.threshold}, so it needs a human review whatever it links to.`;
  if (op.ticket.status === "linear_not_connected") return `${band}, within this repository's auto-merge threshold of ${op.threshold}: connect Linear in Bugspray Settings to verify the linked issue.`;
  if (op.ticket.status === "linear_unavailable") return `${band}, within this repository's auto-merge threshold of ${op.threshold}: Bugspray could not verify the linked Linear issue.`;
  return `${band}, within this repository's auto-merge threshold of ${op.threshold}: a planned issue is all it is missing.`;
}

function guidanceHeading(status: TicketGuidanceOperation["ticket"]["status"]) {
  switch (status) {
    case "linear_not_connected": return "### Bugspray auto-merge: Linear not connected";
    case "linear_unavailable": return "### Bugspray auto-merge: Linear unavailable";
    default: return "### Bugspray auto-merge: no planned Linear issue";
  }
}

/** The comment body for an operation, always starting with the marker. */
export function renderTicketGuidance(op: TicketGuidanceOperation): string {
  const shadow = op.mode === "shadow"
    ? "\n\n_Auto-merge is in shadow mode for this repository: Bugspray reports what it would do and merges nothing yet._"
    : "";
  if (op.ticket.status === "valid") {
    const key = op.ticket.key ? (op.ticket.url ? `[${op.ticket.key}](${op.ticket.url})` : code(op.ticket.key)) : "a planned Linear issue";
    return `${TICKET_GUIDANCE_MARKER}\n### Bugspray auto-merge: linked to ${key}\n\nThis pull request is linked to a planned Linear issue. Whether it auto-merges now depends on the **Bugspray / merge risk** check.${shadow}`;
  }
  const { what, fix } = missing(op);
  const linearIntegrationIssue = op.ticket.status === "linear_not_connected" || op.ticket.status === "linear_unavailable";
  return [
    TICKET_GUIDANCE_MARKER,
    guidanceHeading(op.ticket.status),
    "",
    "Bugspray auto-merges a low-risk pull request only when it was planned: linked to a Linear issue that exists, is in Todo or In Progress, and was created before the pull request was opened.",
    "",
    scoreLine(op),
    "",
    `**${linearIntegrationIssue ? "Why" : "What's missing"}:** ${what}`,
    "",
    `**To fix:** ${fix} Bugspray checks again on the next push.`
  ].join("\n") + shadow;
}

const commentSchema = z.object({
  id: z.number().int().positive(),
  body: z.string().nullable().optional(),
  performed_via_github_app: z.object({ id: z.union([z.number(), z.string()]) }).nullable().optional()
});

/** This App's guidance comment on the pull request, if any. Another author's copy of the marker is not ours. */
async function findGuidance(client: GitHubRepositoryClient, appId: string, pr: number) {
  for (let page = 1; page <= TICKET_GUIDANCE_COMMENT_PAGES; page++) {
    const rows = z.array(commentSchema).parse(await client.json(`/issues/${pr}/comments?per_page=100&page=${page}`, 4 * 1024 * 1024));
    const ours = rows.find(r => r.body?.startsWith(TICKET_GUIDANCE_MARKER) && String(r.performed_via_github_app?.id ?? "") === String(appId));
    if (ours) return ours;
    if (rows.length < 100) return null;
  }
  return null;
}

/**
 * Writes the guidance comment for the pull request's current open head: creates it when the pull request is
 * not planned, edits it when the text changed, and leaves a planned pull request without one alone.
 */
export async function publishTicketGuidance(client: GitHubRepositoryClient, appId: string, raw: unknown) {
  const op = ticketGuidanceSchema.parse(raw);
  const pr = z.object({ number: z.number(), state: z.string(), head: z.object({ sha: z.string() }) }).parse(await client.json(`/pulls/${op.pr}`));
  if (pr.number !== op.pr || pr.state !== "open" || pr.head.sha !== op.candidate) throw new Error("merge_risk_pr_not_current");
  const body = renderTicketGuidance(op);
  const existing = await findGuidance(client, appId, op.pr);
  if (!existing && op.ticket.status === "valid") return { comment: "none" as const };
  if (existing?.body === body) return { comment: "unchanged" as const };
  const response = await client.read(existing ? `/issues/comments/${existing.id}` : `/issues/${op.pr}/comments`,
    { method: existing ? "PATCH" : "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ body }) });
  await response.body?.cancel();
  return { comment: existing ? "updated" as const : "created" as const };
}
