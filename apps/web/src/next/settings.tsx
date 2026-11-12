import type { AuthProfile, GitHubRepository, LinearTeam, Settings, SlackChannel, TenantRole } from "@shared/types";
import { Check } from "lucide-react";
import { useEffect, useState, type Dispatch, type ReactNode, type SetStateAction } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { api, errorMessage } from "../api";
import { authenticateActionLabel, authStatusLabels, automaticReauthActionLabel, canCheckSession } from "../auth-profile-status";
import { McpSetupCard } from "../components/mcp-setup-card";
import { TenantAccessCard } from "../components/tenant-access-card";
import { editedSearchParams } from "../findings-query";
import { formatDateTime } from "../format";
import {
  connectedIntegrationMessage,
  integrationProviders,
  mcpSetupProps,
  useAuthProfileActions,
  useSettingsState,
  withGitHubRepository,
  withLinearTeam,
  withSlackChannel
} from "../settings-state";
import { ErrorAlert, PageHeading, ShellHeader, type BadgeTone } from "./shared";

type SectionId = "general" | "integrations" | "auth-profiles" | "mcp" | "members";
type SessionInfo = { authMode?: "cloudflare-access"; user?: { email: string; name: string | null; role?: TenantRole } | null };
type SelectableElement = HTMLElement & { value: string | null };

const sections: Array<{ id: SectionId; label: string }> = [
  { id: "general", label: "General" },
  { id: "integrations", label: "Integrations" },
  { id: "auth-profiles", label: "Auth profiles" },
  { id: "mcp", label: "MCP access" },
  { id: "members", label: "Members" }
];

// Acorn Input enhances text/password/number inputs only, so URL fields use text + a URL pattern for native validation.
const urlPattern = "https?://\\S+";
const secondaryText = "text-[#6b6b6b]";
const disabledText = "text-[#9e9e9e]";

const authStatusTones: Record<AuthProfile["status"], BadgeTone> = {
  not_authenticated: "neutral",
  authenticating: "info",
  ready: "success",
  expired: "warning",
  invalid: "danger"
};

/* ----------------------------------------------------------------------------------------------
 * Small Acorn compositions
 * -------------------------------------------------------------------------------------------- */

function AcornButton({ children, variant = "secondary", size = "sm", disabled, loading, type = "button", onClick }: {
  children: ReactNode;
  variant?: "primary" | "secondary" | "ghost" | "destructive" | "link";
  size?: "xs" | "sm" | "md" | "lg";
  disabled?: boolean;
  loading?: boolean;
  type?: "button" | "submit";
  onClick?: () => void;
}) {
  return (
    <acorn-button variant={variant} size={size} loading={Boolean(loading)}>
      <button type={type} disabled={disabled} onClick={onClick}>{children}</button>
    </acorn-button>
  );
}

function StatusBadge({ tone, label }: { tone: BadgeTone; label: string }) {
  return (
    <acorn-badge variant="dot" tone={tone}>
      <span data-acorn-badge-label>{label}</span>
    </acorn-badge>
  );
}

function WarningAlert({ children }: { children: ReactNode }) {
  return (
    <acorn-inline-alert tone="warning">
      <div data-acorn-inline-alert-message><p>{children}</p></div>
    </acorn-inline-alert>
  );
}

/** Integration card: icon + name + summary in the header row, status and action on the right, settings below. */
function IntegrationPanel({ name, icon, summary, actions, children, inactive }: {
  name: string;
  icon: ReactNode;
  summary: ReactNode;
  actions: ReactNode;
  children?: ReactNode;
  inactive?: boolean;
}) {
  return (
    <acorn-panel label={`${name} integration`} class="bugspray-settings-panel block max-w-[720px] overflow-hidden rounded-lg border border-[#e5e5e5] [--app-header-inset:16px]">
      <div slot="header" className="flex items-center gap-3">
        <span aria-hidden="true" className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-[#e5e5e5] text-sm font-semibold leading-[18px]">{icon}</span>
        <span className="flex min-w-0 flex-col gap-0.5">
          <acorn-heading size="sm"><h2 className="text-sm font-medium leading-5">{name}</h2></acorn-heading>
          <span className={`text-[13px] leading-[18px] ${secondaryText}`}>{summary}</span>
        </span>
      </div>
      <div slot="actions" className="flex items-center gap-2">{actions}</div>
      {children && (
        <div className={`flex flex-col gap-4 p-4 ${inactive ? "bg-[#fafafa]" : ""}`}>{children}</div>
      )}
    </acorn-panel>
  );
}

/** Label/description on the left, control on the right — the row layout used throughout the design. */
function SettingRow({ id, label, description, disabled, wide = true, children }: {
  id: string;
  label: string;
  description?: ReactNode;
  disabled?: boolean;
  wide?: boolean;
  children: ReactNode;
}) {
  return (
    <div className="flex items-center justify-between gap-6">
      <div className="flex min-w-0 flex-col gap-0.5">
        <label id={`${id}-label`} htmlFor={id} className={`text-sm font-medium leading-5 ${disabled ? disabledText : ""}`}>{label}</label>
        {description && <span id={`${id}-help`} className={`text-[13px] leading-[18px] ${disabled ? disabledText : secondaryText}`}>{description}</span>}
      </div>
      <div className={wide ? "w-[260px] shrink-0" : "flex shrink-0"}>{children}</div>
    </div>
  );
}

/** App-controlled Acorn Select. Options load asynchronously, so acceptance is controlled and "no choice" maps to null. */
function ChoiceSelect({ id, value, placeholder, options, onChoose, describedBy }: {
  id: string;
  value: string | null;
  placeholder: string;
  options: Array<{ value: string; label: string }>;
  onChoose: (value: string | null) => void;
  describedBy?: string;
}) {
  return (
    <acorn-select
      class="block w-full"
      controlled={true}
      value={value || null}
      onselect-change-request={(event: Event) => {
        const next = (event as CustomEvent<{ value: string | null }>).detail.value;
        (event.currentTarget as SelectableElement).value = next;
        onChoose(next);
      }}
    >
      <div>
        <select data-acorn-select-control id={id} aria-describedby={describedBy}>
          <option value="">{placeholder}</option>
          {options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
        </select>
      </div>
    </acorn-select>
  );
}

function ToggleSwitch({ id, checked, disabled, onChange }: { id: string; checked: boolean; disabled?: boolean; onChange: (checked: boolean) => void }) {
  return (
    <acorn-switch>
      <input
        id={id}
        type="checkbox"
        role="switch"
        checked={checked}
        disabled={disabled}
        aria-labelledby={`${id}-label`}
        aria-describedby={`${id}-help`}
        onChange={(event) => onChange(event.target.checked)}
      />
    </acorn-switch>
  );
}

function SlackIcon() {
  return <>#</>;
}

function LinearIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
      <circle cx="12" cy="12" r="9" />
      <path d="M5 15l4 4M4 11l9 9M5.5 7.5l11 11" />
    </svg>
  );
}

function GitHubIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
      <circle cx="6" cy="6" r="2" />
      <circle cx="6" cy="18" r="2" />
      <circle cx="18" cy="8" r="2" />
      <path d="M6 8v8M18 10c0 4-6 3-10 7" />
    </svg>
  );
}

function SectionNavigation({ current, available }: { current: SectionId; available: SectionId[] }) {
  return (
    <acorn-navigation slot="section-navigation" class="h-full !w-[220px]">
      <nav aria-label="Settings sections">
        <div data-acorn-navigation-primary className="flex flex-col gap-0.5 !px-3 !py-6">
          <span className="px-2 pb-1.5 pt-1 text-xs font-medium text-[#6b6b6b]">Settings</span>
          <ul className="flex flex-col gap-0.5">
            {sections.filter((section) => available.includes(section.id)).map((section) => (
              <li key={section.id}>
                <Link to={`?section=${section.id}`} aria-current={section.id === current ? "page" : undefined}>
                  <span data-acorn-navigation-label>{section.label}</span>
                </Link>
              </li>
            ))}
          </ul>
        </div>
      </nav>
    </acorn-navigation>
  );
}

/* ----------------------------------------------------------------------------------------------
 * Page
 * -------------------------------------------------------------------------------------------- */

export function SettingsPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const [session, setSession] = useState<SessionInfo | null>(null);
  const [loadError, setLoadError] = useState("");
  const state = useSettingsState({
    onLoadError: (err) => setLoadError(errorMessage(err)),
    describeSaveFailure: (message) => `Settings were not saved. ${message}`,
    describeDisconnectFailure: (integration, message) => `Could not disconnect ${integration}. ${message}`,
    revertRejectedChoices: true,
    clearSuccessOnDisconnect: true
  });
  const { settings, setSettings, saveStatus, error, success } = state;

  const membersAvailable = session?.authMode === "cloudflare-access";
  const available = sections.map((section) => section.id).filter((id) => id !== "members" || membersAvailable);
  const requested = searchParams.get("section") as SectionId | null;
  const section: SectionId = requested && available.includes(requested) ? requested : "integrations";
  const sectionLabel = sections.find((candidate) => candidate.id === section)?.label ?? "Integrations";

  // OAuth installs return with ?linear|github|slack=connected; announce it, then drop only those keys.
  useEffect(() => {
    const connected = connectedIntegrationMessage(searchParams);
    if (connected) state.setSuccess(connected);
    if (integrationProviders.some((key) => searchParams.has(key))) {
      setSearchParams((current) => editedSearchParams(current, (params) => integrationProviders.forEach((key) => params.delete(key))), { replace: true });
    }
    // Run once on mount, like the classic page.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    void api<SessionInfo>("/api/session").then(setSession).catch(() => setSession({}));
  }, []);

  const saveIndicator = saveStatus === "idle" ? null : (
    <span role="status" className={`flex items-center gap-1.5 text-[13px] ${secondaryText}`}>
      {saveStatus === "saving" ? "Saving…" : <><Check aria-hidden="true" className="h-3.5 w-3.5 text-green-700" /> Saved</>}
    </span>
  );

  let content: ReactNode;
  if (!settings) {
    content = loadError
      ? <acorn-inline-alert tone="critical"><div data-acorn-inline-alert-message><p><strong>Settings could not be loaded</strong></p><p>{loadError}</p></div></acorn-inline-alert>
      : <acorn-skeleton class="block h-72 max-w-[720px]"></acorn-skeleton>;
  } else if (section === "general") {
    content = <GeneralSection settings={settings} onChange={setSettings} />;
  } else if (section === "auth-profiles") {
    content = (
      <AuthProfilesSection
        settings={settings}
        authProfiles={state.authProfiles}
        setAuthProfiles={state.setAuthProfiles}
        setError={state.setError}
        setSuccess={state.setSuccess}
      />
    );
  } else if (section === "mcp") {
    content = (
      <>
        <PageHeading title="MCP access" description="Connect coding agents to Bugspray over MCP." />
        <div className="max-w-[720px]">
          <McpSetupCard {...mcpSetupProps(settings, setSettings)} />
        </div>
      </>
    );
  } else if (section === "members") {
    content = (
      <>
        <PageHeading title="Members" description="Manage who can access this Bugspray workspace." />
        <div className="max-w-[720px]"><TenantAccessCard user={session?.user || null} /></div>
      </>
    );
  } else {
    content = (
      <IntegrationsSection
        settings={settings}
        onChange={setSettings}
        slackChannels={state.slackChannels}
        linearTeams={state.linearTeams}
        githubRepositories={state.githubRepositories}
        prPreviewUrlTemplateError={state.prPreviewUrlTemplateError}
        onDisconnect={(provider) => void state.disconnectIntegration(provider)}
      />
    );
  }

  return (
    <>
      <ShellHeader crumbs={[{ label: "Settings" }, { label: sectionLabel }]} actions={saveIndicator} />
      <acorn-main-work-area main-content-scroll="auto" class="min-h-0 flex-1">
        <SectionNavigation current={section} available={available} />
        <div slot="main-content" className="flex flex-col gap-6 px-10 py-8">
          {(error || success) && (
            <div className="flex max-w-[720px] flex-col gap-3">
              {error && <ErrorAlert message={error} />}
              {success && (
                <p role="status" className="flex items-center gap-2 text-sm text-green-800">
                  <Check aria-hidden="true" className="h-4 w-4 shrink-0" /> {success}
                </p>
              )}
            </div>
          )}
          {content}
        </div>
      </acorn-main-work-area>
    </>
  );
}

/* ----------------------------------------------------------------------------------------------
 * Integrations
 * -------------------------------------------------------------------------------------------- */

function IntegrationsSection({ settings, onChange, slackChannels, linearTeams, githubRepositories, prPreviewUrlTemplateError, onDisconnect }: {
  settings: Settings;
  onChange: (settings: Settings) => void;
  slackChannels: SlackChannel[];
  linearTeams: LinearTeam[];
  githubRepositories: GitHubRepository[];
  prPreviewUrlTemplateError: string;
  onDisconnect: (provider: "github" | "linear" | "slack") => void;
}) {
  const connected = <StatusBadge tone="success" label="Connected" />;
  const install = (provider: string) => () => window.location.assign(`/api/integrations/${provider}/install`);

  return (
    <>
      <div className="max-w-[720px]">
        <PageHeading title="Integrations" description="Send published findings to the tools your team already uses." />
      </div>

      {/* Slack */}
      {settings.slackConnected ? (
        <IntegrationPanel
          name="Slack"
          icon={<SlackIcon />}
          summary={<>Connected to <span className="text-[#171717]">{settings.slackTeamName}</span></>}
          actions={<>{connected}<AcornButton variant="ghost" onClick={() => onDisconnect("slack")}>Disconnect</AcornButton></>}
        >
          <SettingRow id="slack-channel" label="Notification channel" description="New and reopened findings are posted here.">
            <ChoiceSelect
              id="slack-channel"
              describedBy="slack-channel-help"
              value={settings.slackChannelId}
              placeholder="Select a channel"
              options={slackChannels.map((channel) => ({ value: channel.id, label: `#${channel.name}` }))}
              onChoose={(value) => onChange(withSlackChannel(settings, slackChannels, value))}
            />
          </SettingRow>
          {slackChannels.length === 0 && <WarningAlert>Invite the Bugspray Slack app to a channel, then refresh this page.</WarningAlert>}
        </IntegrationPanel>
      ) : (
        <IntegrationPanel
          name="Slack"
          icon={<SlackIcon />}
          summary={settings.slackAppAvailable ? "Not connected. Connect Slack to post new findings to a channel." : "Unavailable on this deployment."}
          actions={settings.slackAppAvailable ? <AcornButton variant="primary" onClick={install("slack")}>Connect Slack</AcornButton> : <StatusBadge tone="neutral" label="Not connected" />}
          inactive
        >
          {settings.slackAppAvailable
            ? <SettingRow id="slack-channel-disabled" label="Notification channel" description="New and reopened findings are posted here." disabled>
                <acorn-input class="block w-full"><input id="slack-channel-disabled" disabled placeholder="Connect Slack first" aria-describedby="slack-channel-disabled-help" /></acorn-input>
              </SettingRow>
            : <WarningAlert>The deployment administrator must configure the Slack app secrets before it can be connected.</WarningAlert>}
        </IntegrationPanel>
      )}

      {/* Linear */}
      {settings.linearConnected ? (
        <IntegrationPanel
          name="Linear"
          icon={<LinearIcon />}
          summary={<>Connected to <span className="text-[#171717]">{settings.linearWorkspaceName}</span></>}
          actions={<>{connected}<AcornButton variant="ghost" onClick={() => onDisconnect("linear")}>Disconnect</AcornButton></>}
        >
          <SettingRow id="linear-team" label="Linear team" description="Issues are filed in this team's triage queue.">
            <ChoiceSelect
              id="linear-team"
              describedBy="linear-team-help"
              value={settings.linearTeamId || null}
              placeholder="Select a team"
              options={linearTeams.map((team) => ({ value: team.id, label: team.key ? `${team.name} (${team.key})` : team.name }))}
              onChoose={(value) => onChange(withLinearTeam(settings, linearTeams, value))}
            />
          </SettingRow>
          <SettingRow
            id="auto-create-linear-issues"
            label="Automatically create Linear issues"
            description={settings.linearTeamId ? "When a finding is published, open a matching issue." : "Select a team to file issues automatically."}
            wide={false}
          >
            <ToggleSwitch
              id="auto-create-linear-issues"
              checked={settings.autoCreateLinearIssues}
              disabled={!settings.linearAppAvailable || !settings.linearTeamId}
              onChange={(checked) => onChange({ ...settings, autoCreateLinearIssues: checked })}
            />
          </SettingRow>
        </IntegrationPanel>
      ) : (
        <IntegrationPanel
          name="Linear"
          icon={<LinearIcon />}
          summary={settings.linearAppAvailable ? "Not connected. Install the Linear app to file finding issues." : "Unavailable on this deployment."}
          actions={settings.linearAppAvailable ? <AcornButton variant="primary" onClick={install("linear")}>Connect Linear</AcornButton> : <StatusBadge tone="neutral" label="Not connected" />}
          inactive
        >
          {settings.linearAppAvailable
            ? <SettingRow id="linear-team-disabled" label="Linear team" description="Issues are filed in this team's triage queue." disabled>
                <acorn-input class="block w-full"><input id="linear-team-disabled" disabled placeholder="Connect Linear first" aria-describedby="linear-team-disabled-help" /></acorn-input>
              </SettingRow>
            : <WarningAlert>The deployment administrator must configure the Linear OAuth app before it can be connected.</WarningAlert>}
        </IntegrationPanel>
      )}

      {/* GitHub */}
      {settings.githubConnected ? (
        <IntegrationPanel
          name="GitHub"
          icon={<GitHubIcon />}
          summary={<>Installed for <span className="text-[#171717]">{settings.githubAccount}</span></>}
          actions={<>{connected}<AcornButton variant="ghost" onClick={() => onDisconnect("github")}>Disconnect</AcornButton></>}
        >
          {settings.githubAppAvailable ? (
            <>
              <SettingRow id="github-repository" label="Repository" description="Issues and pull request checks use this repository.">
                <ChoiceSelect
                  id="github-repository"
                  describedBy="github-repository-help"
                  value={settings.githubRepositoryId == null ? null : String(settings.githubRepositoryId)}
                  placeholder="Select a repository"
                  options={githubRepositories.map((repository) => ({ value: String(repository.id), label: repository.fullName }))}
                  onChoose={(value) => onChange(withGitHubRepository(settings, githubRepositories, value))}
                />
              </SettingRow>
              <SettingRow
                id="auto-create-github-issues"
                label="Automatically create GitHub issues"
                description="When a finding is published, open a matching issue."
                wide={false}
              >
                <ToggleSwitch
                  id="auto-create-github-issues"
                  checked={settings.autoCreateGitHubIssues}
                  disabled={!settings.githubRepositoryId}
                  onChange={(checked) => onChange({ ...settings, autoCreateGitHubIssues: checked })}
                />
              </SettingRow>
              <PrPreviewUrlRow
                value={settings.prPreviewUrlTemplate}
                error={prPreviewUrlTemplateError}
                onChange={(prPreviewUrlTemplate) => onChange({ ...settings, prPreviewUrlTemplate })}
              />
            </>
          ) : (
            <WarningAlert>Restore the GitHub App deployment secrets before creating issues.</WarningAlert>
          )}
        </IntegrationPanel>
      ) : (
        <IntegrationPanel
          name="GitHub"
          icon={<GitHubIcon />}
          summary={settings.githubAppAvailable ? "Not installed. Install the app to file issues and run suites on pull requests." : "Unavailable on this deployment."}
          actions={settings.githubAppAvailable ? <AcornButton variant="primary" onClick={install("github")}>Install GitHub app</AcornButton> : <StatusBadge tone="neutral" label="Not installed" />}
          inactive
        >
          {settings.githubAppAvailable
            ? <PrPreviewUrlRow value={settings.prPreviewUrlTemplate} disabled />
            : <WarningAlert>The deployment administrator must configure the GitHub App secrets before it can be connected.</WarningAlert>}
        </IntegrationPanel>
      )}
    </>
  );
}

function PrPreviewUrlRow({ value, error, disabled, onChange }: { value: string; error?: string; disabled?: boolean; onChange?: (value: string) => void }) {
  return (
    <div className="flex flex-col gap-1.5">
      <SettingRow
        id="pr-preview-url-template"
        label="Pull request preview URL"
        description={disabled
          ? "Used to open each PR's preview before running suites."
          : <>Used to open each PR's preview before running suites. <code>{"{number}"}</code> is the PR number.</>}
        disabled={disabled}
      >
        <acorn-input class="block w-full">
          <input
            id="pr-preview-url-template"
            data-testid="pr-preview-url-template"
            style={{ fontFamily: '"Geist Mono", ui-monospace, SFMono-Regular, monospace', fontSize: 12 }}
            disabled={disabled}
            value={value}
            placeholder="https://pr-{number}.example.com"
            aria-describedby="pr-preview-url-template-help"
            aria-invalid={error ? true : undefined}
            onChange={(event) => onChange?.(event.target.value)}
          />
        </acorn-input>
      </SettingRow>
      {error && <p role="alert" className="text-right text-xs text-red-700">{error}</p>}
    </div>
  );
}

/* ----------------------------------------------------------------------------------------------
 * General (classic "Reproduction" defaults)
 * -------------------------------------------------------------------------------------------- */

function GeneralSection({ settings, onChange }: { settings: Settings; onChange: (settings: Settings) => void }) {
  return (
    <>
      <div className="max-w-[720px]">
        <PageHeading title="General" description="Set the defaults for server-side Playwright repro runs." />
      </div>
      <acorn-panel label="Reproduction defaults" class="block max-w-[720px] overflow-hidden rounded-lg border border-[#e5e5e5] [--app-header-inset:16px]">
        <acorn-heading slot="header" size="sm"><h2 className="text-sm font-medium leading-5">Reproduction</h2></acorn-heading>
        <div className="flex flex-col gap-4 p-4">
          <SettingRow id="repro-timeout" label="Timeout" description="Seconds before a repro run is stopped (1–600).">
            <acorn-input class="block w-full">
              <input
                id="repro-timeout"
                type="number"
                min="1"
                max="600"
                value={settings.reproTimeoutSeconds}
                aria-describedby="repro-timeout-help"
                onChange={(event) => onChange({ ...settings, reproTimeoutSeconds: Number(event.target.value) })}
              />
            </acorn-input>
          </SettingRow>
          <SettingRow id="app-base-url" label="Fallback app URL" description="Used only when a finding does not include its own URL.">
            <acorn-input class="block w-full">
              <input
                id="app-base-url"
                type="text"
                inputMode="url"
                pattern={urlPattern}
                title="Enter a full http(s) URL"
                placeholder="https://app.example.com"
                value={settings.appBaseUrl}
                aria-describedby="app-base-url-help"
                onChange={(event) => onChange({ ...settings, appBaseUrl: event.target.value })}
              />
            </acorn-input>
          </SettingRow>
        </div>
      </acorn-panel>
    </>
  );
}

/* ----------------------------------------------------------------------------------------------
 * Auth profiles (full classic flow on the same endpoints)
 * -------------------------------------------------------------------------------------------- */

function TextField({ id, label, help, children }: { id: string; label: string; help?: ReactNode; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <label htmlFor={id} className="text-sm font-medium leading-5">{label}</label>
      <acorn-input class="block w-full">{children}</acorn-input>
      {help && <span id={`${id}-help`} className={`text-xs leading-4 ${secondaryText}`}>{help}</span>}
    </div>
  );
}

function AuthProfilesSection({ settings, authProfiles, setAuthProfiles, setError, setSuccess }: {
  settings: Settings;
  authProfiles: AuthProfile[];
  setAuthProfiles: Dispatch<SetStateAction<AuthProfile[]>>;
  setError: (message: string) => void;
  setSuccess: (message: string) => void;
}) {
  const {
    fields,
    authNameInputRef,
    authBusy,
    removingAuthProfileId: removingId,
    replacementAuthProfileId: replacementId,
    setReplacementAuthProfileId: setReplacementId,
    automaticReauthProfileId: reauthId,
    previewOriginProfileId: previewId,
    createAuthProfile,
    authenticateProfile,
    checkSession,
    editAutomaticReauth,
    closeAutomaticReauth: closeReauth,
    saveAutomaticReauth: saveReauth,
    disableAutomaticReauth: disableReauth,
    editPreviewOrigins,
    closePreviewOrigins: closePreview,
    savePreviewOrigins: savePreview,
    startRemoveAuthProfile: startRemove,
    cancelRemoveAuthProfile: cancelRemove,
    removeAuthProfile: removeProfile,
    replacementOptions: replacementProfileOptions
  } = useAuthProfileActions({ authProfiles, setAuthProfiles, setError, setSuccess });

  const description = settings.localAuthBrowserAvailable
    ? "Save a dedicated test account session for protected Playwright repros. Google OAuth opens in visible Chrome; finish signing in, then close that browser window."
    : settings.automaticReauthAvailable
      ? "Upload a session through the local bugspray MCP or configure encrypted credentials for a dedicated test account. Automatic sign-in runs only inside Bugspray's isolated browser and credentials are never exposed to agents."
      : "Create the profile here, then call authenticate_profile through the local bugspray MCP server. It opens visible Chrome on your machine and securely sends the validated session to this deployment.";

  return (
    <>
      <div className="max-w-[720px]">
        <PageHeading title="Auth profiles" description={description} />
      </div>

      <acorn-panel label="New authentication profile" class="block max-w-[720px] overflow-hidden rounded-lg border border-[#e5e5e5] [--app-header-inset:16px]">
        <acorn-heading slot="header" size="sm"><h2 className="text-sm font-medium leading-5">New profile</h2></acorn-heading>
        <form className="flex flex-col gap-4 p-4" onSubmit={(event) => void createAuthProfile(event)}>
          <div className="grid gap-3 md:grid-cols-3">
            <TextField id="auth-profile-name" label="Profile name">
              <input ref={authNameInputRef} id="auth-profile-name" data-testid="auth-profile-name" {...fields.name} />
            </TextField>
            <TextField id="auth-profile-login-url" label="Login URL">
              <input id="auth-profile-login-url" data-testid="auth-profile-login-url" type="text" inputMode="url" pattern={urlPattern} title="Enter a full http(s) URL" {...fields.loginUrl} />
            </TextField>
            <TextField id="auth-profile-verify-url" label="Protected verification URL">
              <input id="auth-profile-verify-url" data-testid="auth-profile-verify-url" type="text" inputMode="url" pattern={urlPattern} title="Enter a full http(s) URL" {...fields.verifyUrl} />
            </TextField>
          </div>
          <div>
            <AcornButton variant="primary" type="submit" disabled={authBusy === "create"} loading={authBusy === "create"}>Create profile</AcornButton>
          </div>
        </form>
      </acorn-panel>

      {authProfiles.length === 0 ? (
        <p className={`max-w-[720px] rounded-lg border border-dashed border-[#e5e5e5] p-6 text-center text-sm ${secondaryText}`}>No authentication profiles configured.</p>
      ) : (
        <div className="flex max-w-[720px] flex-col rounded-lg border border-[#e5e5e5]">
          {authProfiles.map((profile, index) => {
            const busy = authBusy === profile.id;
            const replacementOptions = replacementProfileOptions(profile);
            return (
              <div key={profile.id} className={`flex flex-col gap-3 p-4 ${index > 0 ? "border-t border-[#e5e5e5]" : ""}`}>
                <div className="flex flex-col gap-3">
                  <div className="flex min-w-0 flex-col gap-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-medium">{profile.name}</span>
                      <StatusBadge tone={authStatusTones[profile.status]} label={authStatusLabels[profile.status]} />
                      {profile.automaticReauthConfigured && <acorn-badge tone="info"><span data-acorn-badge-label>Automatic sign-in</span></acorn-badge>}
                    </div>
                    <p className={`truncate text-[13px] leading-[18px] ${secondaryText}`}>Login: {profile.loginUrl}</p>
                    <p className={`truncate text-[13px] leading-[18px] ${secondaryText}`}>Verify: {profile.verifyUrl}</p>
                    {profile.automaticReauthOrigins.length > 0 && <p className={`truncate text-[13px] leading-[18px] ${secondaryText}`}>Additional sign-in origins: {profile.automaticReauthOrigins.join(", ")}</p>}
                    {profile.previewOriginPatterns.length > 0 && <p className={`truncate text-[13px] leading-[18px] ${secondaryText}`}>Preview origins: {profile.previewOriginPatterns.join(", ")}</p>}
                    {profile.automaticReauthBlockedUntil && <p className="text-[13px] leading-[18px] text-amber-800">Automatic sign-in paused until {formatDateTime(profile.automaticReauthBlockedUntil)} after repeated failures.</p>}
                    {profile.error && <p className="text-[13px] leading-[18px] text-red-700">{profile.error}</p>}
                    {profile.activeFindingCount > 0 && <p className={`text-[13px] leading-[18px] ${secondaryText}`}>Used by {profile.activeFindingCount} active finding{profile.activeFindingCount === 1 ? "" : "s"}.</p>}
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {settings.localAuthBrowserAvailable ? (
                      <AcornButton variant="primary" disabled={busy || profile.status === "authenticating"} onClick={() => void authenticateProfile(profile)}>
                        {authenticateActionLabel(profile.status)}
                      </AcornButton>
                    ) : !settings.automaticReauthAvailable ? (
                      <span className={`inline-flex h-7 items-center rounded-md border border-[#e5e5e5] bg-[#fafafa] px-2.5 text-xs ${secondaryText}`}>Authenticate through MCP</span>
                    ) : null}
                    {settings.automaticReauthAvailable && (
                      <AcornButton disabled={busy} onClick={() => editAutomaticReauth(profile)}>
                        {automaticReauthActionLabel(profile)}
                      </AcornButton>
                    )}
                    <AcornButton disabled={busy || !canCheckSession(profile)} onClick={() => void checkSession(profile)}>Check session</AcornButton>
                    <AcornButton disabled={busy} onClick={() => editPreviewOrigins(profile)}>Preview origins</AcornButton>
                    {profile.automaticReauthConfigured && settings.automaticReauthAvailable && (
                      <AcornButton variant="ghost" disabled={busy} onClick={() => void disableReauth(profile)}>Disable automatic sign-in</AcornButton>
                    )}
                    <AcornButton variant="destructive" disabled={busy || profile.status === "authenticating"} onClick={() => startRemove(profile)}>Remove</AcornButton>
                  </div>
                </div>

                {removingId === profile.id && (
                  <div className="flex flex-col gap-3 rounded-md border border-red-200 bg-red-50/50 p-3">
                    <p className="text-sm">
                      Choose a replacement for the {profile.activeFindingCount} active finding{profile.activeFindingCount === 1 ? "" : "s"} using this profile. You can authenticate it later.
                    </p>
                    {replacementOptions.length > 0 ? (
                      <div className="flex flex-wrap items-end gap-2">
                        <div className="flex w-64 flex-col gap-1.5">
                          <label htmlFor={`replacement-${profile.id}`} className="text-sm font-medium">Replacement profile</label>
                          <ChoiceSelect
                            id={`replacement-${profile.id}`}
                            value={replacementId || null}
                            placeholder="Select a profile"
                            options={replacementOptions}
                            onChoose={(value) => setReplacementId(value ?? "")}
                          />
                        </div>
                        <AcornButton variant="destructive" size="md" disabled={busy || !replacementOptions.some(({ value }) => value === replacementId)} loading={busy} onClick={() => void removeProfile(profile)}>
                          {`Reassign and remove ${profile.name}`}
                        </AcornButton>
                        <AcornButton size="md" disabled={busy} onClick={cancelRemove}>Cancel</AcornButton>
                      </div>
                    ) : (
                      <div className="flex flex-col gap-2">
                        <p className={`text-[13px] leading-[18px] ${secondaryText}`}>Create another profile before removing this one. You can authenticate it later.</p>
                        <div className="flex flex-wrap gap-2">
                          <AcornButton onClick={() => authNameInputRef.current?.focus()}>Create replacement profile</AcornButton>
                          <AcornButton onClick={cancelRemove}>Cancel</AcornButton>
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {previewId === profile.id && (
                  <form className="flex max-w-sm flex-col gap-3 rounded-md border border-[#e5e5e5] bg-[#fafafa] p-3" onSubmit={(event) => void savePreview(event, profile)}>
                    <TextField
                      id={`preview-origins-${profile.id}`}
                      label="Preview origins"
                      help={<>Optional comma-separated HTTPS pull-request preview origins a discovery session may explore instead of {profile.verifyUrl}. The leading label must be pr- followed by digits, or pr-* standing for those digits. Tenant applications and the identity provider cannot be named. Leave empty to allow no override.</>}
                    >
                      <input id={`preview-origins-${profile.id}`} aria-describedby={`preview-origins-${profile.id}-help`} {...fields.previewOrigins} />
                    </TextField>
                    <div className="flex flex-wrap gap-2">
                      <AcornButton variant="primary" type="submit" disabled={busy} loading={busy}>Save preview origins</AcornButton>
                      <AcornButton disabled={busy} onClick={closePreview}>Cancel</AcornButton>
                    </div>
                  </form>
                )}

                {reauthId === profile.id && (
                  <form className="flex max-w-sm flex-col gap-3 rounded-md border border-[#e5e5e5] bg-[#fafafa] p-3" onSubmit={(event) => void saveReauth(event, profile)}>
                    <TextField id={`reauth-username-${profile.id}`} label="Test account email">
                      <input id={`reauth-username-${profile.id}`} type="text" inputMode="email" {...fields.reauthUsername} />
                    </TextField>
                    <TextField id={`reauth-password-${profile.id}`} label="Password">
                      <input id={`reauth-password-${profile.id}`} {...fields.reauthPassword} />
                    </TextField>
                    <TextField
                      id={`reauth-origins-${profile.id}`}
                      label="Additional sign-in origins"
                      help="Optional comma-separated HTTPS origins used by the login provider. The application and login URL origins are allowed automatically."
                    >
                      <input id={`reauth-origins-${profile.id}`} aria-describedby={`reauth-origins-${profile.id}-help`} {...fields.reauthOrigins} />
                    </TextField>
                    <div className="flex flex-wrap gap-2">
                      <AcornButton variant="primary" type="submit" disabled={busy} loading={busy}>Save automatic sign-in</AcornButton>
                      <AcornButton disabled={busy} onClick={closeReauth}>Cancel</AcornButton>
                    </div>
                  </form>
                )}
              </div>
            );
          })}
        </div>
      )}
    </>
  );
}
