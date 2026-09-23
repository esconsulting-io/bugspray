import type { Finding, FindingStatus, LinearIssueLink, LinearTeam } from "../../shared/types.js";
import { urlWithSearchParams } from "./utils.js";

export const DEFAULT_LINEAR_API_URL = "https://api.linear.app/graphql";
export const DEFAULT_LINEAR_OAUTH_URL = "https://api.linear.app/oauth";
const LINEAR_AUTHORIZE_URL = "https://linear.app/oauth/authorize";

export type LinearOAuthConfig = {
  clientId: string;
  clientSecret: string;
  apiUrl: string;
  oauthUrl: string;
};

export type LinearOAuthTokens = {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
};

export type LinearConnection = {
  appUserId: string;
  workspaceId: string;
  workspaceName: string;
  tokens: LinearOAuthTokens;
};

export function readLinearOAuthConfig(values: {
  clientId?: string;
  clientSecret?: string;
  apiUrl?: string;
  oauthUrl?: string;
}): LinearOAuthConfig | null {
  const clientId = values.clientId?.trim() || "";
  const clientSecret = values.clientSecret?.trim() || "";
  const configuredValues = Number(Boolean(clientId)) + Number(Boolean(clientSecret));
  if (configuredValues === 0) return null;
  if (configuredValues !== 2) {
    throw new Error("BUGSPRAY_LINEAR_CLIENT_ID and BUGSPRAY_LINEAR_CLIENT_SECRET must both be configured.");
  }
  return {
    clientId,
    clientSecret,
    apiUrl: values.apiUrl?.trim() || DEFAULT_LINEAR_API_URL,
    oauthUrl: (values.oauthUrl?.trim() || DEFAULT_LINEAR_OAUTH_URL).replace(/\/$/, "")
  };
}

export function linearAuthorizationUrl(config: LinearOAuthConfig, redirectUri: string, state: string) {
  return urlWithSearchParams(LINEAR_AUTHORIZE_URL, {
    actor: "app",
    client_id: config.clientId,
    prompt: "consent",
    redirect_uri: redirectUri,
    response_type: "code",
    scope: "issues:create,write",
    state
  });
}

type LinearIssueFinding = Pick<Finding, "linearIssueId" | "linearIssueIdentifier">;
type LinearFinding = LinearIssueFinding & Pick<Finding, "assigneeEmail" | "severity" | "title">;
type LinearStatusFinding = LinearIssueFinding & Pick<Finding, "status">;
type LinearPriorityFinding = LinearIssueFinding & Pick<Finding, "severity">;
type LinearWorkflowStateType = "backlog" | "started" | "completed" | "canceled";

export type LinearIssueStatusCompensation = {
  issueId: string;
  stateId: string;
};

type LinearIssueStatusMutationError = Error & {
  linearIssueStatusCompensation: LinearIssueStatusCompensation;
};

type LinearFindingIssueInput = {
  teamId: string;
  finding: LinearFinding;
  description: string;
  createdBy?: string;
};

export function linearIssueReference(finding: LinearIssueFinding) {
  return finding.linearIssueId || finding.linearIssueIdentifier;
}

export function linkedLinearIssue(finding: LinearIssueFinding & Pick<Finding, "linearIssueUrl">): LinearIssueLink {
  return {
    id: finding.linearIssueId || "",
    identifier: finding.linearIssueIdentifier || "",
    url: finding.linearIssueUrl || ""
  };
}

function linearIssueCreateInput(input: LinearFindingIssueInput) {
  return {
    teamId: input.teamId,
    title: input.finding.title,
    description: input.description,
    assigneeEmail: input.finding.assigneeEmail,
    priority: linearPriority(input.finding.severity),
    ...(input.createdBy ? { createdBy: input.createdBy } : {})
  };
}

export function configuredLinearTeamId(oauthTokens: unknown, teamId: unknown) {
  const value = String(teamId || "").trim();
  return oauthTokens && value ? value : null;
}

async function convergeLinearIssueChange<T>(
  readFinding: () => T | Promise<T>,
  sync: (finding: T) => Promise<unknown>,
  isStable: (current: T, target: T) => boolean
) {
  let target = await readFinding();
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await sync(target);
    const current = await readFinding();
    if (isStable(current, target)) return true;
    target = current;
  }
  return false;
}

/** Repeats a Linear assignee update until the finding state stays unchanged across the request. */
export async function convergeLinearIssueAssignee<T extends LinearFinding>(
  readFinding: () => T | Promise<T>,
  syncAssignee: (finding: T) => Promise<void>
) {
  return convergeLinearIssueChange(readFinding, syncAssignee, (current, target) =>
    current.assigneeEmail === target.assigneeEmail &&
    linearIssueReference(current) === linearIssueReference(target)
  );
}

/** Repeats a Linear workflow-state update until the finding status stays unchanged across the request. */
export async function convergeLinearIssueStatus<T extends LinearStatusFinding>(
  readFinding: () => T | Promise<T>,
  syncStatus: (finding: T) => Promise<unknown>
) {
  return convergeLinearIssueChange(readFinding, syncStatus, (current, target) =>
    current.status === target.status &&
    linearIssueReference(current) === linearIssueReference(target)
  );
}

/** Repeats a Linear priority update until the finding severity stays unchanged across the request. */
export async function convergeLinearIssuePriority<T extends LinearPriorityFinding>(
  readFinding: () => T | Promise<T>,
  syncPriority: (finding: T) => Promise<void>
) {
  return convergeLinearIssueChange(readFinding, syncPriority, (current, target) =>
    current.severity === target.severity &&
    linearIssueReference(current) === linearIssueReference(target)
  );
}

export async function exchangeLinearCode(config: LinearOAuthConfig, redirectUri: string, code: string): Promise<LinearConnection> {
  const tokens = await linearTokenRequest(config, new URLSearchParams({
    code,
    grant_type: "authorization_code",
    redirect_uri: redirectUri
  }));
  const identity = await linearGraphql<{
    organization?: { id?: string; name?: string };
    viewer?: { id?: string };
  }>(config.apiUrl, `Bearer ${tokens.accessToken}`, `query BugsprayLinearConnection {
    organization { id name }
    viewer { id }
  }`);
  if (!identity.organization?.id || !identity.organization.name || !identity.viewer?.id) {
    throw new LinearApiError("Linear did not identify the connected workspace and app user.");
  }
  return {
    appUserId: identity.viewer.id,
    workspaceId: identity.organization.id,
    workspaceName: identity.organization.name,
    tokens
  };
}

export function refreshLinearTokens(config: LinearOAuthConfig, refreshToken: string) {
  return linearTokenRequest(config, new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: refreshToken
  }));
}

export async function revokeLinearTokens(config: LinearOAuthConfig, tokens: Pick<LinearOAuthTokens, "accessToken" | "refreshToken">) {
  for (const [token, tokenType] of [[tokens.accessToken, "access_token"], [tokens.refreshToken, "refresh_token"]]) {
    const response = await fetch(`${config.oauthUrl}/revoke`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token, token_type_hint: tokenType }),
      signal: AbortSignal.timeout(10_000)
    });
    if (!response.ok && ![400, 401].includes(response.status)) {
      throw new LinearApiError(`Linear token revocation failed with HTTP ${response.status}.`);
    }
  }
}

export async function listLinearTeams(apiUrl: string, authorization: string): Promise<LinearTeam[]> {
  const teams: LinearTeam[] = [];
  let cursor: string | null = null;
  do {
    const result: {
      teams?: {
        nodes?: Array<{ id?: string; key?: string; name?: string }>;
        pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
      };
    } = await linearGraphql(apiUrl, authorization, `query BugsprayLinearTeams($after: String) {
      teams(first: 100, after: $after) {
        nodes { id key name }
        pageInfo { hasNextPage endCursor }
      }
    }`, { after: cursor });
    for (const team of result.teams?.nodes || []) {
      if (team.id && team.name) teams.push({ id: team.id, key: team.key || "", name: team.name });
    }
    cursor = result.teams?.pageInfo?.hasNextPage ? result.teams.pageInfo.endCursor || null : null;
    if (result.teams?.pageInfo?.hasNextPage && !cursor) throw new LinearApiError("Linear returned an invalid team cursor.");
  } while (cursor);
  return teams.sort((left, right) => left.name.localeCompare(right.name));
}

export async function createLinearAppIssue(
  apiUrl: string,
  authorization: string,
  input: {
    teamId: string;
    title: string;
    description: string;
    priority: number;
    createdBy?: string;
    assigneeEmail?: string | null;
  }
): Promise<LinearIssueLink> {
  const assigneeId = input.assigneeEmail
    ? await linearUserIdByEmail(apiUrl, authorization, input.assigneeEmail)
    : undefined;
  const result = await linearGraphql<{
    issueCreate?: { success?: boolean; issue?: LinearIssueLink };
  }>(apiUrl, authorization, `mutation BugsprayCreateIssue($input: IssueCreateInput!) {
    issueCreate(input: $input) { success issue { id identifier url } }
  }`, {
    input: {
      teamId: input.teamId,
      title: input.title,
      description: input.description,
      priority: input.priority,
      ...(assigneeId ? { assigneeId } : {}),
      ...(input.createdBy ? { createAsUser: input.createdBy } : {})
    }
  });
  const issue = result.issueCreate?.issue;
  if (!result.issueCreate?.success || !issue?.url) throw new LinearApiError("Linear did not return a created issue.");
  return issue;
}

export function createLinearFindingIssue(
  apiUrl: string,
  authorization: string,
  input: LinearFindingIssueInput
) {
  return createLinearAppIssue(apiUrl, authorization, linearIssueCreateInput(input));
}

/** Adds a Markdown comment to a Linear issue. */
export async function createLinearIssueComment(
  apiUrl: string,
  authorization: string,
  input: { issueId: string; body: string }
) {
  const result = await linearGraphql<{
    commentCreate?: { success?: boolean; comment?: { id?: string } };
  }>(apiUrl, authorization, `mutation BugsprayCreateComment($input: CommentCreateInput!) {
    commentCreate(input: $input) { success comment { id } }
  }`, { input });
  if (!result.commentCreate?.success || !result.commentCreate.comment?.id) {
    throw new LinearApiError("Linear did not create the issue comment.");
  }
}

/**
 * Updates a Linear issue owner, resolving a member email or clearing ownership for null.
 * Propagates Linear lookup and mutation failures.
 */
export async function updateLinearIssueAssignee(
  apiUrl: string,
  authorization: string,
  input: { issueId: string; assigneeEmail: string | null }
) {
  const assigneeId = input.assigneeEmail
    ? await linearUserIdByEmail(apiUrl, authorization, input.assigneeEmail)
    : null;
  await updateLinearIssue(apiUrl, authorization, "BugsprayAssignIssue", input.issueId, { assigneeId },
    "Linear did not update the issue assignee.");
}

/**
 * Synchronizes a linked Linear issue to the finding owner and skips unlinked findings without authorizing.
 * Propagates Linear lookup and mutation failures.
 */
export async function updateLinearFindingAssignee(
  apiUrl: string,
  authorization: () => string | Promise<string>,
  finding: LinearFinding
) {
  const issueId = linearIssueReference(finding);
  if (!issueId) return;
  await updateLinearIssueAssignee(apiUrl, await authorization(), {
    issueId,
    assigneeEmail: finding.assigneeEmail
  });
}

/** Updates a linked Linear issue to the priority matching the finding severity. */
export async function updateLinearFindingPriority(
  apiUrl: string,
  authorization: () => string | Promise<string>,
  finding: LinearPriorityFinding
) {
  const issueId = linearIssueReference(finding);
  if (!issueId) return;
  await updateLinearIssue(apiUrl, await authorization(), "BugsprayUpdateIssuePriority", issueId,
    { priority: linearPriority(finding.severity) }, "Linear did not update the issue priority.");
}

/** Maps Bugspray's five severity buckets to Linear's five native priority values. */
export function linearPriority(severity: number) {
  if (severity >= 9) return 1;
  if (severity >= 7) return 2;
  if (severity >= 5) return 3;
  if (severity >= 3) return 4;
  return 0;
}

/**
 * Moves a Linear issue into the workflow category matching the Bugspray finding status.
 * Selects the team's first matching workflow state and returns the exact prior state for compensation.
 */
export async function updateLinearIssueStatus(
  apiUrl: string,
  authorization: string,
  input: { issueId: string; status: FindingStatus }
) {
  const stateType = linearWorkflowStateType(input.status);
  if (!stateType) return;
  const result = await linearGraphql<{
    issue?: {
      state?: { id?: string };
      team?: { states?: { nodes?: Array<{ id?: string; position?: number; type?: string }> } };
    };
  }>(apiUrl, authorization, `query BugsprayIssueWorkflowStates($id: String!) {
    issue(id: $id) {
      state { id }
      team { states(first: 100) { nodes { id position type } } }
    }
  }`, { id: input.issueId });
  const state = (result.issue?.team?.states?.nodes || [])
    .filter((candidate) => candidate.id && candidate.type === stateType)
    .sort((left, right) => (left.position ?? Number.MAX_SAFE_INTEGER) -
      (right.position ?? Number.MAX_SAFE_INTEGER))[0];
  if (!state?.id) {
    throw new LinearApiError(`Linear did not return a ${stateType} workflow state for the linked issue.`);
  }
  const previousStateId = result.issue?.state?.id;
  if (!previousStateId) throw new LinearApiError("Linear did not return the linked issue's current workflow state.");
  const compensation = { issueId: input.issueId, stateId: previousStateId } satisfies LinearIssueStatusCompensation;
  try {
    await setLinearIssueState(apiUrl, authorization, input.issueId, state.id);
  } catch (error) {
    const mutationError = error instanceof Error
      ? error
      : new LinearApiError("Linear issue status update failed without an error response.");
    Object.assign(mutationError, { linearIssueStatusCompensation: compensation });
    throw mutationError;
  }
  return compensation;
}

/** Returns the prior Linear workflow state attached to an ambiguous status-mutation failure. */
export function linearIssueStatusCompensation(error: unknown) {
  if (!(error instanceof Error) || !("linearIssueStatusCompensation" in error)) return;
  const compensation = (error as Partial<LinearIssueStatusMutationError>).linearIssueStatusCompensation;
  return compensation && typeof compensation.issueId === "string" && typeof compensation.stateId === "string"
    ? compensation
    : undefined;
}

export async function recoverLinearIssueChanges(input: {
  status: boolean;
  priority: boolean;
  assignment: boolean;
  statusCompensation?: LinearIssueStatusCompensation;
  error?: unknown;
  recoverStatus: (compensation?: LinearIssueStatusCompensation) => Promise<void>;
  reconcilePriority: () => Promise<void>;
  reconcileAssignee: () => Promise<void>;
}) {
  if (input.status) {
    await input.recoverStatus(input.statusCompensation || linearIssueStatusCompensation(input.error));
  }
  if (input.priority) await input.reconcilePriority();
  if (input.assignment) await input.reconcileAssignee();
}

/** Restores the exact Linear workflow state captured before a speculative status update. */
export async function restoreLinearIssueStatus(
  apiUrl: string,
  authorization: string,
  compensation: LinearIssueStatusCompensation
) {
  await setLinearIssueState(apiUrl, authorization, compensation.issueId, compensation.stateId);
}

async function setLinearIssueState(apiUrl: string, authorization: string, issueId: string, stateId: string) {
  await updateLinearIssue(apiUrl, authorization, "BugsprayUpdateIssueStatus", issueId, { stateId },
    "Linear did not update the issue status.");
}

async function updateLinearIssue(
  apiUrl: string,
  authorization: string,
  operation: string,
  issueId: string,
  input: { assigneeId?: string | null; priority?: number; stateId?: string },
  errorMessage: string
) {
  const updated = await linearGraphql<{
    issueUpdate?: { success?: boolean };
  }>(apiUrl, authorization, `mutation ${operation}($id: String!, $input: IssueUpdateInput!) {
    issueUpdate(id: $id, input: $input) { success }
  }`, { id: issueId, input });
  if (!updated.issueUpdate?.success) throw new LinearApiError(errorMessage);
}

/**
 * Synchronizes a linked Linear issue to the finding lifecycle and leaves needs-review findings unchanged.
 * Skips unlinked findings without authorizing and propagates Linear lookup or mutation failures.
 */
export async function updateLinearFindingStatus(
  apiUrl: string,
  authorization: () => string | Promise<string>,
  finding: LinearStatusFinding
) {
  const issueId = linearIssueReference(finding);
  if (!issueId || !linearWorkflowStateType(finding.status)) return;
  return updateLinearIssueStatus(apiUrl, await authorization(), { issueId, status: finding.status });
}

function linearWorkflowStateType(status: FindingStatus): LinearWorkflowStateType | null {
  if (status === "open") return "backlog";
  if (status === "in_progress") return "started";
  if (status === "fixed") return "completed";
  if (status === "dismissed" || status === "duplicate") return "canceled";
  return null;
}

async function linearUserIdByEmail(apiUrl: string, authorization: string, email: string) {
  const result = await linearGraphql<{
    users?: { nodes?: Array<{ id?: string; email?: string }> };
  }>(apiUrl, authorization, `query BugsprayLinearUser($email: String!) {
    users(first: 2, filter: { email: { eq: $email } }) { nodes { id email } }
  }`, { email });
  const user = result.users?.nodes?.find((candidate) =>
    candidate.id && candidate.email?.toLowerCase() === email.toLowerCase()
  );
  if (!user?.id) {
    throw new LinearApiError(`${email} does not match a Linear workspace member.`);
  }
  return user.id;
}

async function linearTokenRequest(config: LinearOAuthConfig, body: URLSearchParams): Promise<LinearOAuthTokens> {
  body.set("client_id", config.clientId);
  body.set("client_secret", config.clientSecret);
  const response = await fetch(`${config.oauthUrl}/token`, {
    body,
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    signal: AbortSignal.timeout(10_000)
  });
  const result = await response.json().catch(() => null) as {
    access_token?: string;
    error_description?: string;
    expires_in?: number;
    refresh_token?: string;
  } | null;
  if (!response.ok || !result?.access_token || !result.refresh_token || !Number.isFinite(result.expires_in)) {
    throw new LinearApiError(`Linear token exchange failed${result?.error_description ? `: ${result.error_description}` : ` with HTTP ${response.status}`}.`);
  }
  return {
    accessToken: result.access_token,
    refreshToken: result.refresh_token,
    expiresAt: Date.now() + Number(result.expires_in) * 1000
  };
}

async function linearGraphql<T>(apiUrl: string, authorization: string, query: string, variables?: Record<string, unknown>) {
  const response = await fetch(apiUrl, {
    method: "POST",
    headers: { Authorization: authorization, "Content-Type": "application/json" },
    body: JSON.stringify({ query, ...(variables ? { variables } : {}) }),
    signal: AbortSignal.timeout(15_000)
  });
  const body = await response.json().catch(() => null) as { data?: T; errors?: Array<{ message?: string }> } | null;
  if (!response.ok) throw new LinearApiError(`Linear request failed with HTTP ${response.status}.`);
  if (body?.errors?.length) {
    throw new LinearApiError(`Linear rejected the request: ${body.errors.map((error) => error.message).filter(Boolean).join("; ")}.`);
  }
  if (!body?.data) throw new LinearApiError("Linear returned an invalid response.");
  return body.data;
}

class LinearApiError extends Error {
  status = 502;
}
