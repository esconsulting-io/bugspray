import type { AuthProfile, GitHubRepository, LinearTeam, Settings, SlackChannel } from "@shared/types";
import { useEffect, useRef, useState, type ChangeEvent, type Dispatch, type FormEvent, type InputHTMLAttributes, type SetStateAction } from "react";
import { api, errorMessage } from "./api";

export type IntegrationProvider = "github" | "linear" | "slack";
export type SettingsSaveStatus = "idle" | "saving" | "saved";
type ReportError = (message: string) => void;

/** The settings fields the page edits, shaped as the PATCH /api/settings body. */
export function editableSettings(settings: Settings) {
  return {
    appBaseUrl: settings.appBaseUrl,
    reportMissingFeatures: settings.reportMissingFeatures,
    reproTimeoutSeconds: settings.reproTimeoutSeconds,
    linearTeamId: settings.linearTeamId,
    autoCreateLinearIssues: settings.autoCreateLinearIssues,
    autoCreateGitHubIssues: settings.autoCreateGitHubIssues,
    prPreviewUrlTemplate: settings.prPreviewUrlTemplate,
    ...(settings.githubConnected ? { githubRepositoryId: settings.githubRepositoryId } : {}),
    ...(settings.slackConnected ? { slackChannelId: settings.slackChannelId } : {})
  };
}

const textSettingKeys = new Set(["appBaseUrl", "reproTimeoutSeconds", "prPreviewUrlTemplate"]);

/** True when every difference between two PATCH bodies is a toggle or a choice (never free text). */
function onlyDiscreteChanges(next: ReturnType<typeof editableSettings>, stored: ReturnType<typeof editableSettings>) {
  const changed = (Object.keys(next) as Array<keyof typeof next>).filter((key) => next[key] !== stored[key]);
  return changed.length > 0 && changed.every((key) => !textSettingKeys.has(key));
}

export const integrationProviders = ["linear", "github", "slack"] as const;
const integrationNames: Record<IntegrationProvider, string> = { github: "GitHub", linear: "Linear", slack: "Slack" };
const disconnectPrompts: Record<IntegrationProvider, string> = {
  github: "Disconnect GitHub? Creating GitHub issues from findings will stop until you reconnect.",
  linear: "Disconnect Linear? Creating Linear issues from findings will stop until you reconnect.",
  slack: "Disconnect Slack? New finding notifications will stop until you reconnect."
};
const connectedMessages: Record<IntegrationProvider, string> = {
  linear: "Linear connected. Select a team; changes save automatically.",
  github: "GitHub connected. Select a repository; changes save automatically.",
  slack: "Slack connected. Select a channel; changes save automatically."
};

/** The notice for an OAuth install that returned with `?<provider>=connected`, or "" for any other visit. */
export function connectedIntegrationMessage(params: URLSearchParams) {
  const provider = integrationProviders.find((key) => params.get(key) === "connected");
  return provider ? connectedMessages[provider] : "";
}

export function withSlackChannel(settings: Settings, channels: SlackChannel[], channelId: string | null): Settings {
  const channel = channels.find(({ id }) => id === channelId);
  return { ...settings, slackChannelId: channel?.id ?? null, slackChannelName: channel?.name ?? "" };
}

export function withLinearTeam(settings: Settings, teams: LinearTeam[], teamId: string | null): Settings {
  const team = teams.find(({ id }) => id === teamId);
  return { ...settings, linearTeamId: team?.id ?? "", linearTeamName: team?.name ?? "", autoCreateLinearIssues: Boolean(team) && settings.autoCreateLinearIssues };
}

export function withGitHubRepository(settings: Settings, repositories: GitHubRepository[], repositoryId: string | null): Settings {
  const repository = repositories.find(({ id }) => String(id) === repositoryId);
  return {
    ...settings,
    githubRepositoryId: repository?.id ?? null,
    githubRepository: repository?.fullName ?? "",
    autoCreateGitHubIssues: Boolean(repository) && settings.autoCreateGitHubIssues
  };
}

/** Props for McpSetupCard, whose missing-feature toggle edits the page's settings. */
export function mcpSetupProps(settings: Settings, setSettings: (settings: Settings) => void) {
  return {
    oauthAvailable: settings.mcpOauthAvailable,
    reportMissingFeatures: settings.reportMissingFeatures,
    onReportMissingFeaturesChange: (reportMissingFeatures: boolean) => setSettings({ ...settings, reportMissingFeatures })
  };
}

function reportUnlessAborted(setError: ReportError) {
  return (err: unknown) => {
    if ((err as Error).name !== "AbortError") setError(errorMessage(err));
  };
}

function fetchAuthProfiles(signal?: AbortSignal) {
  return api<{ authProfiles: AuthProfile[] }>("/api/auth-profiles", { signal }).then((response) => response.authProfiles);
}

/** Choices for an integration's picker, loaded while it is connected and cleared otherwise. */
function useIntegrationOptions<T>(enabled: boolean, path: string, key: string, setError: ReportError) {
  const [options, setOptions] = useState<T[]>([]);
  useEffect(() => {
    if (!enabled) {
      setOptions([]);
      return;
    }
    const controller = new AbortController();
    void api<Record<string, T[]>>(path, { signal: controller.signal })
      .then((response) => setOptions(response[key]))
      .catch(reportUnlessAborted(setError));
    return () => controller.abort();
  }, [enabled]);
  return [options, setOptions] as const;
}

type SettingsStateOptions = {
  initialSuccess?: string;
  onLoadError?: (err: Error) => void;
  describeSaveFailure?: (message: string) => string;
  describeDisconnectFailure?: (integration: string, message: string) => string;
  /** Snap a refused toggle or choice back to the stored value; typed text always stays editable. */
  revertRejectedChoices?: boolean;
  clearSuccessOnDisconnect?: boolean;
};

/**
 * Settings page state: loads settings and auth profiles, autosaves edits after a pause, loads each connected
 * integration's choices, keeps auth profiles fresh, and disconnects integrations.
 */
export function useSettingsState({
  initialSuccess = "",
  onLoadError,
  describeSaveFailure = (message) => message,
  describeDisconnectFailure = (_integration, message) => message,
  revertRejectedChoices = false,
  clearSuccessOnDisconnect = false
}: SettingsStateOptions = {}) {
  const [settings, setSettings] = useState<Settings | null>(null);
  const persisted = useRef<Settings | null>(null);
  const savedSettings = useRef("");
  const [saveStatus, setSaveStatus] = useState<SettingsSaveStatus>("idle");
  const [authProfiles, setAuthProfiles] = useState<AuthProfile[]>([]);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState(initialSuccess);
  const [prPreviewUrlTemplateError, setPrPreviewUrlTemplateError] = useState("");
  const [linearTeams, setLinearTeams] = useIntegrationOptions<LinearTeam>(Boolean(settings?.linearConnected), "/api/integrations/linear/teams", "teams", setError);
  const [githubInstallations] = useIntegrationOptions<{ id: number; account: string }>(
    Boolean(settings?.githubReconnectAvailable && !settings.githubConnected),
    "/api/integrations/github/installations", "installations", setError
  );
  const [reconnecting, setReconnecting] = useState(false);
  async function reconnectGitHub(installation: { id: number; account: string }) {
    if (reconnecting) return;
    setReconnecting(true);
    setSuccess("");
    setError("");
    try {
      const next = await api<Settings>("/api/integrations/github/reconnect", { method: "POST", body: JSON.stringify(installation) });
      setPersistedSettings(next);
      setSuccess(`Reconnected ${next.githubAccount}. Select a repository to finish setup.`);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setReconnecting(false);
    }
  }

  const [githubRepositories, setGithubRepositories] = useIntegrationOptions<GitHubRepository>(
    Boolean(settings?.githubConnected && settings.githubAppAvailable),
    "/api/integrations/github/repositories",
    "repositories",
    setError
  );
  const [slackChannels, setSlackChannels] = useIntegrationOptions<SlackChannel>(Boolean(settings?.slackConnected), "/api/integrations/slack/channels", "channels", setError);

  function setPersistedSettings(next: Settings) {
    persisted.current = next;
    savedSettings.current = JSON.stringify(editableSettings(next));
    setSettings(next);
  }

  useEffect(() => {
    void Promise.all([api<Settings>("/api/settings"), fetchAuthProfiles()])
      .then(([settingsResponse, profiles]) => {
        setPersistedSettings(settingsResponse);
        setAuthProfiles(profiles);
      })
      .catch((err) => onLoadError ? onLoadError(err) : setError(err.message));
  }, []);

  useEffect(() => {
    if (!settings) return;
    const body = editableSettings(settings);
    const serialized = JSON.stringify(body);
    if (!savedSettings.current || serialized === savedSettings.current) return;
    const controller = new AbortController();
    setSaveStatus("saving");
    const timer = window.setTimeout(() => {
      void api<Settings>("/api/settings", { method: "PATCH", body: serialized, signal: controller.signal })
        .then((response) => {
          setPersistedSettings(response);
          setError("");
          setPrPreviewUrlTemplateError("");
          setSaveStatus("saved");
        })
        .catch((err) => {
          if ((err as Error).name === "AbortError") return;
          const message = errorMessage(err);
          const templateRejected = message.startsWith("prPreviewUrlTemplate");
          setPrPreviewUrlTemplateError(templateRejected ? message : "");
          setSaveStatus("idle");
          setError(templateRejected ? "" : describeSaveFailure(message));
          if (revertRejectedChoices && persisted.current && onlyDiscreteChanges(body, editableSettings(persisted.current))) setSettings(persisted.current);
        });
    }, 500);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [settings]);

  useEffect(() => {
    const refreshProfiles = () => void fetchAuthProfiles().then(setAuthProfiles).catch((err) => setError(errorMessage(err)));
    window.addEventListener("focus", refreshProfiles);
    return () => window.removeEventListener("focus", refreshProfiles);
  }, []);

  useEffect(() => {
    if (!authProfiles.some((profile) => profile.status === "authenticating")) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void fetchAuthProfiles(controller.signal).then(setAuthProfiles).catch(reportUnlessAborted(setError));
    }, 1000);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [authProfiles]);

  const clearOptions: Record<IntegrationProvider, () => void> = {
    github: () => setGithubRepositories([]),
    linear: () => setLinearTeams([]),
    slack: () => setSlackChannels([])
  };

  async function disconnectIntegration(provider: IntegrationProvider) {
    if (!window.confirm(disconnectPrompts[provider])) return;
    if (clearSuccessOnDisconnect) setSuccess("");
    try {
      setPersistedSettings(await api<Settings>(`/api/integrations/${provider}`, { method: "DELETE" }));
      clearOptions[provider]();
      setError("");
      setSuccess(`${integrationNames[provider]} disconnected from Bugspray.`);
    } catch (err) {
      setError(describeDisconnectFailure(integrationNames[provider], errorMessage(err)));
    }
  }

  return {
    settings,
    setSettings,
    saveStatus,
    authProfiles,
    setAuthProfiles,
    error,
    setError,
    success,
    setSuccess,
    prPreviewUrlTemplateError,
    linearTeams,
    githubRepositories,
    githubReconnect: { installations: githubInstallations, busy: reconnecting || saveStatus === "saving", reconnect: reconnectGitHub },
    slackChannels,
    disconnectIntegration
  };
}

function splitList(value: string) {
  return value.split(",").map((entry) => entry.trim()).filter(Boolean);
}

/** Value and change handler for a text input, plus any fixed attributes. */
function bindInput(value: string, setValue: (value: string) => void, attributes: InputHTMLAttributes<HTMLInputElement> = {}) {
  return { ...attributes, value, onChange: (event: ChangeEvent<HTMLInputElement>) => setValue(event.target.value) };
}

type AuthProfileActionsInput = {
  authProfiles: AuthProfile[];
  setAuthProfiles: Dispatch<SetStateAction<AuthProfile[]>>;
  setError: ReportError;
  setSuccess: (message: string) => void;
};

/** Create, authenticate, check, configure and remove authentication profiles, with the drafts each flow edits. */
export function useAuthProfileActions({ authProfiles, setAuthProfiles, setError, setSuccess }: AuthProfileActionsInput) {
  const [authName, setAuthName] = useState("");
  const [authLoginUrl, setAuthLoginUrl] = useState("");
  const [authVerifyUrl, setAuthVerifyUrl] = useState("");
  const [authBusy, setAuthBusy] = useState("");
  const [removingAuthProfileId, setRemovingAuthProfileId] = useState("");
  const [replacementAuthProfileId, setReplacementAuthProfileId] = useState("");
  const [automaticReauthProfileId, setAutomaticReauthProfileId] = useState("");
  const [automaticReauthUsername, setAutomaticReauthUsername] = useState("");
  const [automaticReauthPassword, setAutomaticReauthPassword] = useState("");
  const [automaticReauthOrigins, setAutomaticReauthOrigins] = useState("");
  const [previewOriginProfileId, setPreviewOriginProfileId] = useState("");
  const [previewOriginPatterns, setPreviewOriginPatterns] = useState("");
  const authNameInputRef = useRef<HTMLInputElement>(null);

  const fields = {
    name: bindInput(authName, setAuthName, { required: true, maxLength: 80, placeholder: "Syncly dev-next member" }),
    loginUrl: bindInput(authLoginUrl, setAuthLoginUrl, { required: true, placeholder: "https://example.com/login" }),
    verifyUrl: bindInput(authVerifyUrl, setAuthVerifyUrl, { required: true, placeholder: "https://example.com/settings" }),
    reauthUsername: bindInput(automaticReauthUsername, setAutomaticReauthUsername, { required: true, autoComplete: "username", placeholder: "test+user@example.com" }),
    reauthPassword: bindInput(automaticReauthPassword, setAutomaticReauthPassword, { required: true, type: "password", autoComplete: "current-password" }),
    reauthOrigins: bindInput(automaticReauthOrigins, setAutomaticReauthOrigins, { placeholder: "https://auth.example.com" }),
    previewOrigins: bindInput(previewOriginPatterns, setPreviewOriginPatterns, { placeholder: "https://pr-*.next.syncly-dev.net" })
  };

  function replaceProfile(updated: AuthProfile) {
    setAuthProfiles((current) => current.map((candidate) => candidate.id === updated.id ? updated : candidate));
  }

  async function run(busyKey: string, work: () => Promise<void>) {
    setAuthBusy(busyKey);
    setSuccess("");
    try {
      await work();
      setError("");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setAuthBusy("");
    }
  }

  async function createAuthProfile(event: FormEvent) {
    event.preventDefault();
    await run("create", async () => {
      const profile = await api<AuthProfile>("/api/auth-profiles", {
        method: "POST",
        body: JSON.stringify({ name: authName, loginUrl: authLoginUrl, verifyUrl: authVerifyUrl })
      });
      setAuthProfiles((current) => [...current, profile].sort((left, right) => left.name.localeCompare(right.name)));
      if (removingAuthProfileId) setReplacementAuthProfileId(profile.id);
      setAuthName("");
      setAuthLoginUrl("");
      setAuthVerifyUrl("");
      setSuccess("Authentication profile created.");
    });
  }

  async function runAuthAction(profile: AuthProfile, action: "authenticate" | "validate") {
    await run(profile.id, async () => {
      replaceProfile(await api<AuthProfile>(`/api/auth-profiles/${profile.id}/${action}`, { method: "POST" }));
      setSuccess(action === "authenticate"
        ? "Authentication browser opened. Complete sign-in, then close the browser window."
        : `Checked ${profile.name}.`);
    });
  }

  const authenticateProfile = (profile: AuthProfile) => runAuthAction(profile, "authenticate");
  const checkSession = (profile: AuthProfile) => runAuthAction(profile, "validate");

  function clearNotices() {
    setError("");
    setSuccess("");
  }

  function editAutomaticReauth(profile: AuthProfile) {
    setAutomaticReauthProfileId(profile.id);
    setAutomaticReauthUsername("");
    setAutomaticReauthPassword("");
    setAutomaticReauthOrigins(profile.automaticReauthOrigins.join(", "));
    clearNotices();
  }

  function closeAutomaticReauth() {
    setAutomaticReauthProfileId("");
    setAutomaticReauthUsername("");
    setAutomaticReauthPassword("");
    setAutomaticReauthOrigins("");
  }

  async function saveAutomaticReauth(event: FormEvent, profile: AuthProfile) {
    event.preventDefault();
    await run(profile.id, async () => {
      replaceProfile(await api<AuthProfile>(`/api/auth-profiles/${profile.id}/automatic-reauth`, {
        method: "PUT",
        body: JSON.stringify({ username: automaticReauthUsername, password: automaticReauthPassword, allowedOrigins: splitList(automaticReauthOrigins) })
      }));
      closeAutomaticReauth();
      setSuccess(`Automatic sign-in configured for ${profile.name}.`);
    });
  }

  async function disableAutomaticReauth(profile: AuthProfile) {
    if (!window.confirm(`Disable automatic sign-in for "${profile.name}" and delete its saved credentials?`)) return;
    await run(profile.id, async () => {
      replaceProfile(await api<AuthProfile>(`/api/auth-profiles/${profile.id}/automatic-reauth`, { method: "DELETE" }));
      if (automaticReauthProfileId === profile.id) closeAutomaticReauth();
      setSuccess(`Automatic sign-in disabled for ${profile.name}.`);
    });
  }

  function editPreviewOrigins(profile: AuthProfile) {
    setPreviewOriginProfileId(profile.id);
    setPreviewOriginPatterns(profile.previewOriginPatterns.join(", "));
    clearNotices();
  }

  function closePreviewOrigins() {
    setPreviewOriginProfileId("");
    setPreviewOriginPatterns("");
  }

  async function savePreviewOrigins(event: FormEvent, profile: AuthProfile) {
    event.preventDefault();
    await run(profile.id, async () => {
      const updated = await api<AuthProfile>(`/api/auth-profiles/${profile.id}/preview-origins`, {
        method: "PUT",
        body: JSON.stringify({ previewOriginPatterns: splitList(previewOriginPatterns) })
      });
      replaceProfile(updated);
      closePreviewOrigins();
      setSuccess(updated.previewOriginPatterns.length
        ? `Preview origins updated for ${profile.name}.`
        : `Preview origin overrides disabled for ${profile.name}.`);
    });
  }

  function cancelRemoveAuthProfile() {
    setRemovingAuthProfileId("");
    setReplacementAuthProfileId("");
  }

  function startRemoveAuthProfile(profile: AuthProfile) {
    clearNotices();
    if (profile.activeFindingCount === 0) {
      void removeAuthProfile(profile);
      return;
    }
    setRemovingAuthProfileId(profile.id);
    setReplacementAuthProfileId(authProfiles.find((candidate) => candidate.id !== profile.id)?.id || "");
  }

  async function removeAuthProfile(profile: AuthProfile) {
    const replacement = profile.activeFindingCount > 0 ? authProfiles.find((candidate) => candidate.id === replacementAuthProfileId) : undefined;
    if (profile.activeFindingCount > 0 && !replacement) return;
    if (profile.activeFindingCount === 0 && !window.confirm(`Remove authentication profile "${profile.name}"?`)) return;
    await run(profile.id, async () => {
      const result = await api<{ deleted: boolean; reassignedFindingCount: number }>(`/api/auth-profiles/${profile.id}`, {
        method: "DELETE",
        ...(replacement ? { body: JSON.stringify({ replacementProfileId: replacement.id }) } : {})
      });
      setAuthProfiles((current) => current
        .filter((candidate) => candidate.id !== profile.id)
        .map((candidate) => candidate.id === replacement?.id
          ? { ...candidate, activeFindingCount: candidate.activeFindingCount + result.reassignedFindingCount }
          : candidate));
      cancelRemoveAuthProfile();
      setSuccess(replacement
        ? `Reassigned ${result.reassignedFindingCount} finding${result.reassignedFindingCount === 1 ? "" : "s"} to ${replacement.name} and removed ${profile.name}.`
        : "Authentication profile removed.");
    });
  }

  /** The other profiles, as choices for taking over `profile`'s active findings. */
  function replacementOptions(profile: AuthProfile) {
    return authProfiles.filter((candidate) => candidate.id !== profile.id).map((candidate) => ({ value: candidate.id, label: candidate.name }));
  }

  return {
    fields,
    authNameInputRef,
    authBusy,
    removingAuthProfileId,
    replacementAuthProfileId,
    setReplacementAuthProfileId,
    automaticReauthProfileId,
    previewOriginProfileId,
    createAuthProfile,
    authenticateProfile,
    checkSession,
    editAutomaticReauth,
    closeAutomaticReauth,
    saveAutomaticReauth,
    disableAutomaticReauth,
    editPreviewOrigins,
    closePreviewOrigins,
    savePreviewOrigins,
    startRemoveAuthProfile,
    cancelRemoveAuthProfile,
    removeAuthProfile,
    replacementOptions
  };
}
