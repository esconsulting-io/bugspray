import type { Settings } from "../../shared/types.js";

/** Runs the enabled automatic issue providers without allowing one provider to block the other. */
export async function runAutomaticIssueWorkflow(input: {
  findingId: string;
  loadSettings: () => Settings | Promise<Settings>;
  createLinearIssue: () => Promise<unknown>;
  createGitHubIssue: () => Promise<unknown>;
}) {
  let settings: Settings;
  try {
    settings = await input.loadSettings();
  } catch (error) {
    console.error(
      `Could not load automatic issue settings for finding ${input.findingId}:`,
      error instanceof Error ? error.message : error
    );
    return;
  }
  await Promise.all([
    settings.autoCreateLinearIssues
      ? input.createLinearIssue().catch((error) => logAutomaticIssueError("Linear", input.findingId, error))
      : undefined,
    settings.autoCreateGitHubIssues
      ? input.createGitHubIssue().catch((error) => logAutomaticIssueError("GitHub", input.findingId, error))
      : undefined
  ]);
}

function logAutomaticIssueError(integration: string, findingId: string, error: unknown) {
  console.error(
    `Could not create the automatic ${integration} issue for finding ${findingId}:`,
    error instanceof Error ? error.message : error
  );
}
