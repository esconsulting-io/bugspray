import assert from "node:assert/strict";
import {
  createLinearAppIssue,
  exchangeLinearCode,
  linearAuthorizationUrl,
  listLinearTeams,
  readLinearOAuthConfig,
  refreshLinearTokens,
  revokeLinearTokens,
  updateLinearIssueAssignee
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
const updatedAssignees: Array<{ issueId: string; assigneeId: string | null }> = [];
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
      input?: { assigneeId?: string | null; createAsUser?: string };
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
    return Response.json({ data: { issueCreate: {
      success: true,
      issue: { id: "issue-1", identifier: "APP-1", url: "https://linear.app/acme/issue/APP-1" }
    } } });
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
    createdBy: "Alice Example",
    assigneeEmail: "reviewer@example.com"
  });
  assert.equal(issue.identifier, "APP-1");
  assert.equal(createdBy, "Alice Example");
  assert.equal(createdAssigneeId, "user-1");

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

  const refreshed = await refreshLinearTokens(config, "refresh-initial");
  assert.equal(refreshed.accessToken, "access-refreshed");
  assert.equal(refreshed.refreshToken, "refresh-rotated");

  await revokeLinearTokens(config, refreshed);
  assert.deepEqual(revokedTokens, ["access-refreshed", "refresh-rotated"]);
} finally {
  globalThis.fetch = originalFetch;
}

console.log("Linear OAuth self-check passed");
