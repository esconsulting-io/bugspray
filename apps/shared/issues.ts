import type { Finding } from "./types.js";
import { reproStepMarkdown } from "./repro-inputs.js";

type IssueFinding = Pick<Finding, "title" | "description" | "reproSteps" | "severity" | "status" | "tags" | "agentName" | "url" | "sourceRunId">;

export function issueDescription(
  finding: Omit<IssueFinding, "title">,
  bugsprayUrl: string,
  createdBy?: string
) {
  return [
    `Created from bugspray: ${bugsprayUrl}`,
    "",
    "## Description",
    finding.description,
    "",
    "## Repro steps",
    ...finding.reproSteps.map((step, index) => `${index + 1}. ${reproStepMarkdown(step)}`),
    "",
    "## Metadata",
    `- Severity: ${finding.severity}`,
    `- Status: ${finding.status}`,
    createdBy ? `- Created by: ${createdBy} via Bugspray` : null,
    finding.tags.length ? `- Tags: ${finding.tags.join(", ")}` : null,
    `- Agent: ${finding.agentName || "unknown"}`,
    finding.url ? `- URL: ${finding.url}` : null,
    finding.sourceRunId ? `- Source run: ${finding.sourceRunId}` : null
  ].filter(Boolean).join("\n");
}
