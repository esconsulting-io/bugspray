import type { Settings } from "../../shared/types.js";
import { parsePrGatePreviewUrlTemplate } from "./pr-gate-replay.js";
import { badRequest, HttpError } from "./validation.js";

type AutomaticSettings = Pick<
  Settings,
  "reportMissingFeatures" | "autoCreateLinearIssues" | "autoLaunchCursorAgents" | "autoCreateGitHubIssues"
>;

type SettingsAvailability = Pick<
  Settings,
  | "automaticReauthAvailable"
  | "githubAppAvailable"
  | "linearAppAvailable"
  | "localAuthBrowserAvailable"
  | "mcpActivityAvailable"
  | "mcpOauthAvailable"
  | "reproExecutionAvailable"
  | "slackAppAvailable"
>;

export const SETTINGS_UPDATE_SQL = `UPDATE settings
  SET app_base_url = ?, report_missing_features = ?, repro_timeout_seconds = ?,
      linear_team_id = ?, linear_team_name = ?,
      github_repository_id = ?, github_repository = ?,
      slack_channel_id = ?, slack_channel_name = ?,
      auto_create_linear_issues = ?, auto_launch_cursor_agents = ?, auto_create_github_issues = ?,
      pr_preview_url_template = ?
  WHERE id = 1`;

export function settingsFromRow(
  row: Record<string, unknown>,
  availability: SettingsAvailability,
  cursorConfig: { environment: string } | null
): Settings {
  const installationId = row.github_installation_id === null || row.github_installation_id === undefined
    ? null
    : Number(row.github_installation_id);
  return {
    appBaseUrl: String(row.app_base_url || ""),
    reportMissingFeatures: Number(row.report_missing_features) === 1,
    ...availability,
    reproTimeoutSeconds: Number(row.repro_timeout_seconds || 120),
    linearConnected: Boolean(row.linear_oauth_tokens),
    linearWorkspaceName: String(row.linear_workspace_name || ""),
    linearTeamId: String(row.linear_team_id || ""),
    linearTeamName: String(row.linear_team_name || ""),
    autoCreateLinearIssues: Number(row.auto_create_linear_issues) === 1,
    ...cursorSettings(row, cursorConfig),
    githubConnected: installationId !== null && Number.isSafeInteger(installationId) && installationId > 0,
    githubAccount: String(row.github_account || ""),
    githubRepositoryId: row.github_repository_id === null || row.github_repository_id === undefined
      ? null
      : Number(row.github_repository_id),
    githubRepository: String(row.github_repository || ""),
    autoCreateGitHubIssues: Number(row.auto_create_github_issues) === 1,
    prPreviewUrlTemplate: String(row.pr_preview_url_template || ""),
    slackConnected: Boolean(row.slack_access_token),
    slackTeamName: String(row.slack_team_name || ""),
    slackChannelId: row.slack_channel_id ? String(row.slack_channel_id) : null,
    slackChannelName: String(row.slack_channel_name || "")
  };
}

export async function resolveIntegrationSelections(
  body: Record<string, unknown>,
  current: Settings,
  loaders: {
    githubRepositories: () => Promise<Array<{ id: number; fullName: string }>>;
    linearTeams: () => Promise<Array<{ id: string; name: string }>>;
    slackChannels: () => Promise<Array<{ id: string; name: string }>>;
  }
) {
  let linearTeamId = current.linearTeamId;
  let linearTeamName = current.linearTeamName;
  if (body.linearTeamId !== undefined) {
    if (typeof body.linearTeamId !== "string") throw badRequest("linearTeamId must be a string.");
    const requestedId = body.linearTeamId.trim();
    if (!current.linearConnected) {
      if (requestedId) throw badRequest("Connect Linear before selecting a team.");
      linearTeamId = requestedId;
      linearTeamName = "";
    } else if (!requestedId) {
      linearTeamId = "";
      linearTeamName = "";
    } else if (requestedId !== current.linearTeamId || !current.linearTeamName) {
      const selected = (await loaders.linearTeams()).find(({ id }) => id === requestedId);
      if (!selected) throw badRequest("linearTeamId must identify a team available to the connected Linear app.");
      linearTeamId = selected.id;
      linearTeamName = selected.name;
    }
  }

  let githubRepositoryId = current.githubRepositoryId;
  let githubRepository = current.githubRepository;
  if (body.githubRepositoryId !== undefined) {
    if (body.githubRepositoryId === null) {
      githubRepositoryId = null;
      githubRepository = "";
    } else {
      const requestedId = body.githubRepositoryId;
      if (typeof requestedId !== "number" || !Number.isSafeInteger(requestedId) || requestedId < 1) {
        throw badRequest("githubRepositoryId must be a positive integer or null.");
      }
      if (!current.githubAppAvailable || !current.githubConnected) {
        throw new HttpError(409, "Connect the Bugspray GitHub App before selecting a repository.");
      }
      const selected = (await loaders.githubRepositories()).find(({ id }) => id === requestedId);
      if (!selected) throw badRequest("githubRepositoryId must identify a repository granted to the GitHub App installation.");
      githubRepositoryId = selected.id;
      githubRepository = selected.fullName;
    }
  }

  let slackChannelId = current.slackChannelId;
  let slackChannelName = current.slackChannelName;
  if (body.slackChannelId !== undefined) {
    if (body.slackChannelId === null) {
      slackChannelId = null;
      slackChannelName = "";
    } else {
      const requestedId = body.slackChannelId;
      if (typeof requestedId !== "string" || !requestedId.trim()) {
        throw badRequest("slackChannelId must be a non-empty string or null.");
      }
      if (requestedId.trim() === current.slackChannelId) {
        slackChannelId = current.slackChannelId;
        slackChannelName = current.slackChannelName;
      } else {
        if (!current.slackConnected) throw new HttpError(409, "Connect Slack before selecting a channel.");
        const selected = (await loaders.slackChannels()).find(({ id }) => id === requestedId.trim());
        if (!selected) throw badRequest("slackChannelId must identify a Slack channel available to Bugspray.");
        slackChannelId = selected.id;
        slackChannelName = selected.name;
      }
    }
  }
  return { githubRepository, githubRepositoryId, linearTeamId, linearTeamName, slackChannelId, slackChannelName };
}

export function resolveAutomaticSettings(body: Record<string, unknown>, current: Settings): AutomaticSettings {
  for (const key of ["reportMissingFeatures", "autoCreateLinearIssues", "autoLaunchCursorAgents", "autoCreateGitHubIssues"] as const) {
    if (body[key] !== undefined && typeof body[key] !== "boolean") {
      throw badRequest(`${key} must be a boolean.`);
    }
  }
  const autoCreateLinearIssues = body.autoCreateLinearIssues ?? current.autoCreateLinearIssues;
  return {
    reportMissingFeatures: body.reportMissingFeatures ?? current.reportMissingFeatures,
    autoCreateLinearIssues,
    autoLaunchCursorAgents: Boolean(autoCreateLinearIssues && (body.autoLaunchCursorAgents ?? current.autoLaunchCursorAgents)),
    autoCreateGitHubIssues: body.autoCreateGitHubIssues ?? current.autoCreateGitHubIssues
  } as AutomaticSettings;
}

export function resolveSettingsBasics(body: Record<string, unknown>, current: Settings, maxReproTimeoutSeconds: number) {
  const appBaseUrl = typeof body.appBaseUrl === "string" ? body.appBaseUrl.trim() : current.appBaseUrl;
  const timeout = Number(body.reproTimeoutSeconds ?? current.reproTimeoutSeconds);
  if (!Number.isFinite(timeout) || timeout < 1 || timeout > maxReproTimeoutSeconds) {
    throw badRequest(`reproTimeoutSeconds must be between 1 and ${maxReproTimeoutSeconds}.`);
  }
  if (body.linearApiKey !== undefined) {
    throw badRequest("linearApiKey is not supported. Connect Linear with OAuth.");
  }
  return { appBaseUrl, timeout: Math.floor(timeout), automatic: resolveAutomaticSettings(body, current) };
}

/** Returns the validated preview URL template to store, or null when it was cleared. */
export function prPreviewUrlTemplateSetting(value: unknown, current: string): string | null {
  if (value === undefined) return current || null;
  if (value === null) return null;
  if (typeof value !== "string") throw badRequest("prPreviewUrlTemplate must be a string or null.");
  return value.trim() ? parsePrGatePreviewUrlTemplate(value) : null;
}

export function validateAutomaticSettings(
  body: Record<string, unknown>,
  current: Settings,
  automatic: AutomaticSettings,
  selected: { linearTeamId: string; githubRepositoryId: number | null }
) {
  if (automatic.autoCreateLinearIssues && (!current.linearAppAvailable || !current.linearConnected || !selected.linearTeamId)) {
    throw badRequest("Connect Linear and select a team before enabling automatic Linear issue creation.");
  }
  if (body.autoLaunchCursorAgents === true && !automatic.autoCreateLinearIssues) {
    throw badRequest("Enable automatic Linear issue creation before launching Cursor agents.");
  }
  if (automatic.autoLaunchCursorAgents && !current.cursorAgentAvailable) {
    throw badRequest("Configure Cursor and enable automatic Linear issue creation before launching Cursor agents.");
  }
  if (automatic.autoCreateGitHubIssues &&
      (!current.githubAppAvailable || !current.githubConnected || !selected.githubRepositoryId)) {
    throw badRequest("Connect GitHub and select a repository before enabling automatic GitHub issue creation.");
  }
}

export function automaticSettingsValues(settings: AutomaticSettings) {
  return [
    settings.autoCreateLinearIssues ? 1 : 0,
    settings.autoLaunchCursorAgents ? 1 : 0,
    settings.autoCreateGitHubIssues ? 1 : 0
  ];
}

export function settingsDatabaseValues(input: {
  appBaseUrl: string;
  automatic: AutomaticSettings;
  githubRepository: string;
  githubRepositoryId: number | null;
  linearTeamId: string;
  linearTeamName: string;
  prPreviewUrlTemplate: string | null;
  slackChannelId: string | null;
  slackChannelName: string;
  timeout: number;
}) {
  return [
    input.appBaseUrl,
    input.automatic.reportMissingFeatures ? 1 : 0,
    input.timeout,
    input.linearTeamId,
    input.linearTeamName,
    input.githubRepositoryId,
    input.githubRepository,
    input.slackChannelId,
    input.slackChannelName,
    ...automaticSettingsValues(input.automatic),
    input.prPreviewUrlTemplate
  ];
}

export function cursorSettings(row: Record<string, unknown>, config: { environment: string } | null) {
  return {
    cursorAgentAvailable: Boolean(config),
    cursorAgentEnvironment: config?.environment || "",
    autoLaunchCursorAgents: Number(row.auto_launch_cursor_agents) === 1
  };
}
