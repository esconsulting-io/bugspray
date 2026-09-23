import assert from "node:assert/strict";
import {
  convergeLinearIssuePriority,
  convergeLinearIssueStatus,
  createLinearAppIssue,
  createLinearIssueComment,
  exchangeLinearCode,
  linearAuthorizationUrl,
  linearPriority,
  linearIssueStatusCompensation,
  listLinearTeams,
  readLinearOAuthConfig,
  refreshLinearTokens,
  restoreLinearIssueStatus,
  revokeLinearTokens,
  updateLinearIssueAssignee,
  updateLinearFindingPriority,
  updateLinearIssueStatus
} from "./linear.js";

assert.equal(readLinearOAuthConfig({}), null);
assert.throws(() => readLinearOAuthConfig({ clientId: "client" }), /must both be configured/);
const config = readLinearOAuthConfig({
  clientId: "linear-client",
  clientSecret: "linear-secret",
  apiUrl: "https://linear.test/graphql",
  oauthUrl: "https://linear.test/oauth"
});
assert.ok(config);

const authorizationUrl = new URL(linearAuthorizationUrl(config, "https://bugspray.test/callback", "state-value"));
assert.equal(authorizationUrl.searchParams.get("actor"), "app");
assert.equal(authorizationUrl.searchParams.get("scope"), "issues:create,write");
assert.equal(authorizationUrl.searchParams.get("state"), "state-value");

const originalFetch = globalThis.fetch;
let teamPage = 0;
let createdBy = "";
let createdAssigneeId = "";
let createdPriority = -1;
let createdComment: { issueId: string; body: string } | null = null;
const updatedAssignees: Array<{ issueId: string; assigneeId: string | null }> = [];
const updatedPriorities: Array<{ issueId: string; priority: number }> = [];
const updatedStates: Array<{ issueId: string; stateId: string }> = [];
let loseNextStatusMutationResponse = false;
const revokedTokens: string[] = [];
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.pathname === "/oauth/token") {
    const body = new URLSearchParams(String(init?.body));
    assert.equal(body.get("client_id"), "linear-client");
    assert.equal(body.get("client_secret"), "linear-secret");
    const refresh = body.get("grant_type") === "refresh_token";
    return Response.json({
      access_token: refresh ? "access-refreshed" : "access-initial",
      refresh_token: refresh ? "refresh-rotated" : "refresh-initial",
      expires_in: 3600
    });
  }
  if (url.pathname === "/oauth/revoke") {
    revokedTokens.push(new URLSearchParams(String(init?.body)).get("token") || "");
    return new Response(null, { status: 200 });
  }
  const request = JSON.parse(String(init?.body)) as {
    query: string;
    variables?: {
      after?: string | null;
      email?: string;
      id?: string;
      input?: { assigneeId?: string | null; body?: string; createAsUser?: string; issueId?: string; priority?: number; stateId?: string };
    };
  };
  assert.match(String(new Headers(init?.headers).get("authorization")), /^(Bearer |lin_api_)/);
  if (request.query.includes("BugsprayLinearConnection")) {
    return Response.json({ data: {
      organization: { id: "workspace-1", name: "Acme" },
      viewer: { id: "app-user-1" }
    } });
  }
  if (request.query.includes("BugsprayLinearTeams")) {
    teamPage += 1;
    return Response.json({ data: { teams: teamPage === 1 ? {
      nodes: [{ id: "team-2", key: "ENG", name: "Engineering" }],
      pageInfo: { hasNextPage: true, endCursor: "next" }
    } : {
      nodes: [{ id: "team-1", key: "APP", name: "App" }],
      pageInfo: { hasNextPage: false, endCursor: null }
    } } });
  }
  if (request.query.includes("BugsprayCreateIssue")) {
    createdBy = request.variables?.input?.createAsUser || "";
    createdAssigneeId = request.variables?.input?.assigneeId || "";
    createdPriority = request.variables?.input?.priority ?? -1;
    return Response.json({ data: { issueCreate: {
      success: true,
      issue: { id: "issue-1", identifier: "APP-1", url: "https://linear.app/acme/issue/APP-1" }
    } } });
  }
  if (request.query.includes("BugsprayCreateComment")) {
    createdComment = {
      issueId: request.variables?.input?.issueId || "",
      body: request.variables?.input?.body || ""
    };
    return Response.json({ data: { commentCreate: { success: true, comment: { id: "comment-1" } } } });
  }
  if (request.query.includes("BugsprayLinearUser")) {
    return Response.json({ data: { users: {
      nodes: request.variables?.email === "missing@example.com"
        ? []
        : [{ id: "user-1", email: request.variables?.email }]
    } } });
  }
  if (request.query.includes("BugsprayAssignIssue")) {
    updatedAssignees.push({
      issueId: request.variables?.id || "",
      assigneeId: request.variables?.input?.assigneeId ?? null
    });
    return Response.json({ data: { issueUpdate: { success: true } } });
  }
  if (request.query.includes("BugsprayIssueWorkflowStates")) {
    return Response.json({ data: { issue: { state: { id: "state-before-sync" }, team: { states: { nodes: [
      { id: "state-started-later", type: "started", position: 2 },
      { id: "state-canceled", type: "canceled", position: 1 },
      { id: "state-backlog", type: "backlog", position: 0 },
      { id: "state-completed", type: "completed", position: 1 },
      { id: "state-started", type: "started", position: 1 }
    ] } } } } });
  }
  if (request.query.includes("BugsprayUpdateIssueStatus")) {
    updatedStates.push({
      issueId: request.variables?.id || "",
      stateId: request.variables?.input?.stateId || ""
    });
    if (loseNextStatusMutationResponse) {
      loseNextStatusMutationResponse = false;
      throw new TypeError("Linear closed the response after applying the mutation.");
    }
    return Response.json({ data: { issueUpdate: { success: true } } });
  }
  if (request.query.includes("BugsprayUpdateIssuePriority")) {
    updatedPriorities.push({
      issueId: request.variables?.id || "",
      priority: request.variables?.input?.priority ?? -1
    });
    return Response.json({ data: { issueUpdate: { success: true } } });
  }
  throw new Error(`Unexpected Linear self-check request: ${request.query}`);
};

try {
  const connection = await exchangeLinearCode(config, "https://bugspray.test/callback", "code-value");
  assert.equal(connection.workspaceId, "workspace-1");
  assert.equal(connection.appUserId, "app-user-1");
  assert.equal(connection.tokens.accessToken, "access-initial");

  const teams = await listLinearTeams(config.apiUrl, "Bearer access-initial");
  assert.deepEqual(teams.map(({ name }) => name), ["App", "Engineering"]);

  const issue = await createLinearAppIssue(config.apiUrl, "Bearer access-initial", {
    teamId: "team-1",
    title: "Broken flow",
    description: "Details",
    priority: 3,
    createdBy: "Alice Example",
    assigneeEmail: "reviewer@example.com"
  });
  assert.equal(issue.identifier, "APP-1");
  assert.equal(createdBy, "Alice Example");
  assert.equal(createdAssigneeId, "user-1");
  assert.equal(createdPriority, 3);
  await createLinearIssueComment(config.apiUrl, "Bearer access-initial", {
    issueId: issue.id,
    body: "Cursor agent: https://cursor.com/agents/bc-test"
  });
  assert.deepEqual(createdComment, {
    issueId: "issue-1",
    body: "Cursor agent: https://cursor.com/agents/bc-test"
  });
  assert.deepEqual([2, 4, 6, 8, 9.5].map(linearPriority), [0, 4, 3, 2, 1]);

  await updateLinearFindingPriority(config.apiUrl, async () => "Bearer access-initial", {
    linearIssueId: "issue-1",
    linearIssueIdentifier: null,
    severity: 9
  });
  assert.deepEqual(updatedPriorities, [{ issueId: "issue-1", priority: 1 }]);

  let priorityFinding = { linearIssueId: "issue-race", linearIssueIdentifier: null, severity: 3 };
  const convergedPriorities: number[] = [];
  assert.equal(await convergeLinearIssuePriority(
    () => priorityFinding,
    async (finding) => {
      convergedPriorities.push(finding.severity);
      if (convergedPriorities.length === 1) priorityFinding = { ...priorityFinding, severity: 9 };
    }
  ), true);
  assert.deepEqual(convergedPriorities, [3, 9]);

  await updateLinearIssueAssignee(config.apiUrl, "Bearer access-initial", {
    issueId: "issue-1",
    assigneeEmail: "reviewer@example.com"
  });
  await updateLinearIssueAssignee(config.apiUrl, "Bearer access-initial", {
    issueId: "issue-1",
    assigneeEmail: null
  });
  assert.deepEqual(updatedAssignees, [
    { issueId: "issue-1", assigneeId: "user-1" },
    { issueId: "issue-1", assigneeId: null }
  ]);
  await assert.rejects(
    () => updateLinearIssueAssignee(config.apiUrl, "Bearer access-initial", {
      issueId: "issue-1",
      assigneeEmail: "missing@example.com"
    }),
    /does not match a Linear workspace member/
  );

  const statusCompensation = await updateLinearIssueStatus(
    config.apiUrl,
    "Bearer access-initial",
    { issueId: "issue-1", status: "open" }
  );
  assert.deepEqual(statusCompensation, { issueId: "issue-1", stateId: "state-before-sync" });
  await restoreLinearIssueStatus(config.apiUrl, "Bearer access-initial", statusCompensation!);
  for (const status of ["in_progress", "fixed", "dismissed", "duplicate"] as const) {
    await updateLinearIssueStatus(config.apiUrl, "Bearer access-initial", { issueId: "issue-1", status });
  }
  assert.equal(
    await updateLinearIssueStatus(config.apiUrl, "Bearer access-initial", {
      issueId: "issue-1",
      status: "needs_review"
    }),
    undefined
  );
  assert.deepEqual(updatedStates, [
    { issueId: "issue-1", stateId: "state-backlog" },
    { issueId: "issue-1", stateId: "state-before-sync" },
    { issueId: "issue-1", stateId: "state-started" },
    { issueId: "issue-1", stateId: "state-completed" },
    { issueId: "issue-1", stateId: "state-canceled" },
    { issueId: "issue-1", stateId: "state-canceled" }
  ]);

  loseNextStatusMutationResponse = true;
  let ambiguousStatusError: unknown;
  try {
    await updateLinearIssueStatus(config.apiUrl, "Bearer access-initial", { issueId: "issue-1", status: "fixed" });
  } catch (error) {
    ambiguousStatusError = error;
  }
  const ambiguousCompensation = linearIssueStatusCompensation(ambiguousStatusError);
  assert.deepEqual(ambiguousCompensation, { issueId: "issue-1", stateId: "state-before-sync" });
  await restoreLinearIssueStatus(config.apiUrl, "Bearer access-initial", ambiguousCompensation!);
  assert.deepEqual(updatedStates.slice(-2), [
    { issueId: "issue-1", stateId: "state-completed" },
    { issueId: "issue-1", stateId: "state-before-sync" }
  ]);

  let statusFinding: {
    linearIssueId: string;
    linearIssueIdentifier: null;
    status: "open" | "fixed";
  } = { linearIssueId: "issue-race", linearIssueIdentifier: null, status: "open" };
  let releaseFirstStatusSync!: () => void;
  let markFirstStatusSyncStarted!: () => void;
  const firstStatusSyncStarted = new Promise<void>((resolve) => { markFirstStatusSyncStarted = resolve; });
  const holdFirstStatusSync = new Promise<void>((resolve) => { releaseFirstStatusSync = resolve; });
  const convergedStatuses: string[] = [];
  const statusConvergence = convergeLinearIssueStatus(
    () => statusFinding,
    async (finding) => {
      convergedStatuses.push(finding.status);
      if (convergedStatuses.length === 1) {
        markFirstStatusSyncStarted();
        await holdFirstStatusSync;
      }
    }
  );
  await firstStatusSyncStarted;
  statusFinding = { ...statusFinding, status: "fixed" };
  releaseFirstStatusSync();
  assert.equal(await statusConvergence, true);
  assert.deepEqual(convergedStatuses, ["open", "fixed"]);

  const refreshed = await refreshLinearTokens(config, "refresh-initial");
  assert.equal(refreshed.accessToken, "access-refreshed");
  assert.equal(refreshed.refreshToken, "refresh-rotated");

  await revokeLinearTokens(config, refreshed);
  assert.deepEqual(revokedTokens, ["access-refreshed", "refresh-rotated"]);
} finally {
  globalThis.fetch = originalFetch;
}

console.log("Linear OAuth self-check passed");
