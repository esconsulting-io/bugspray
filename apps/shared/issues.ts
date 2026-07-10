import type { Finding } from "./types.js";

export const GITHUB_ISSUE_DRAFT_URL_MAX_LENGTH = 7_500;

type IssueFinding = Pick<Finding, "title" | "description" | "reproSteps" | "severity" | "status" | "tags" | "agentName" | "url" | "sourceRunId">;

export function issueDescription(
  finding: Omit<IssueFinding, "title">,
  bugsprayUrl: string
) {
  return [
    `Created from bugspray: ${bugsprayUrl}`,
    "",
    "## Description",
    finding.description,
    "",
    "## Repro steps",
    ...finding.reproSteps.map((step, index) => `${index + 1}. ${step}`),
    "",
    "## Metadata",
    `- Severity: ${finding.severity}`,
    `- Status: ${finding.status}`,
    finding.tags.length ? `- Tags: ${finding.tags.join(", ")}` : null,
    `- Agent: ${finding.agentName || "unknown"}`,
    finding.url ? `- URL: ${finding.url}` : null,
    finding.sourceRunId ? `- Source run: ${finding.sourceRunId}` : null
  ].filter(Boolean).join("\n");
}

export function githubIssueDraftUrl(repository: string, finding: IssueFinding, bugsprayUrl: string) {
  const url = new URL(`https://github.com/${repository}/issues/new`);
  url.searchParams.set("title", finding.title.slice(0, 256));
  url.searchParams.set("body", issueDescription(finding, bugsprayUrl));
  if (url.toString().length < GITHUB_ISSUE_DRAFT_URL_MAX_LENGTH) return url.toString();

  url.searchParams.set("body", [
    `Created from bugspray: ${bugsprayUrl}`,
    "",
    "Finding details were omitted because they were too large for a GitHub issue draft URL. View the full finding in bugspray."
  ].join("\n"));
  return url.toString();
}
