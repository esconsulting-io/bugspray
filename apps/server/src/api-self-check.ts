import { strict as assert } from "node:assert";
import { DatabaseSync } from "node:sqlite";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { generateKeyPairSync, verify } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import type {
  AuthProfile,
  FindingAnalysisConfidence,
  FindingDetail,
  ReproRun,
  Settings
} from "../../shared/types.js";
import { availablePort, jsonRequest, linearWorkflowStates, startTestServer, waitForServer } from "./self-check-utils.js";
import { assertSeverityFilters, seedSeverityFilterFindings } from "./severity-filter-self-check-helpers.js";
import { postFindingToSlack } from "./slack.js";
import { findingSeverityScoreLabel } from "../../shared/severity.js";
import { assertNextOpenFindingNavigation } from "./finding-navigation-self-check-helpers.js";

const rootDir = path.resolve(import.meta.dirname, "../../..");
const dataDir = await mkdtemp(path.join(tmpdir(), "bugspray-api-check-"));
const ffmpegBinDir = path.join(dataDir, "bin");
const ffmpegArgsPath = path.join(dataDir, "ffmpeg-args.txt");
const port = await availablePort();
const baseUrl = `http://127.0.0.1:${port}`;
const githubPort = await availablePort();
const slackPort = await availablePort();
const linearPort = await availablePort();
const githubKeys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const githubPrivateKey = githubKeys.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const githubRequests: Array<{
  method: string;
  pathname: string;
  headers: Record<string, string | string[] | undefined>;
  body: unknown;
}> = [];
const slackRequests: Array<{
  method: string;
  pathname: string;
  authorization: string | undefined;
  body: Record<string, unknown>;
}> = [];
const linearRequests: Array<{
  authorization: string | undefined;
  body: {
    query?: string;
    variables?: {
      email?: string;
      id?: string;
      input?: { assigneeId?: string | null; priority?: number; stateId?: string; title?: string };
    };
  };
}> = [];
let failSlackPosts = false;
let failSlackUploads = false;
let regressionPullRequestAvailable = true;
let regressionPullRequestMerged = false;
let linearIssueStateId = "state-backlog";
let failedLinearStatusUpdates = 0;
let lostLinearStatusMutationResponses = 0;
let heldLinearAssignment: {
  assigneeId: string;
  started: () => void;
  release: Promise<void>;
} | null = null;
let heldLinearIssueCreation: {
  started: () => void;
  release: Promise<void>;
} | null = null;
const githubIssueLabels = new Set<string>();
let githubIssueCreationStatus = 201;
const githubServer = createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  const text = Buffer.concat(chunks).toString("utf8");
  const pathname = new URL(req.url || "/", `http://${req.headers.host}`).pathname;
  const body = text ? JSON.parse(text) : null;
  githubRequests.push({ method: req.method || "GET", pathname, headers: req.headers, body });
  if (pathname === "/app/installations/123" && githubAppJwtIsValid(req.headers.authorization)) {
    return sendJson(res, 200, { id: 123, app_id: 321, account: { login: "acme" } });
  }
  if (pathname === "/app/installations/123/access_tokens" && githubAppJwtIsValid(req.headers.authorization)) {
    return sendJson(res, 201, { token: "installation-token", expires_at: "2026-01-01T01:00:00Z" });
  }
  if (pathname === "/installation/repositories" && req.headers.authorization === "Bearer installation-token") {
    return sendJson(res, 200, {
      total_count: 1,
      repositories: [{ id: 456, full_name: "acme/widgets", private: true }]
    });
  }
  if (pathname === "/repos/acme/widgets/issues" && req.headers.authorization === "Bearer installation-token") {
    if (githubIssueCreationStatus === 410) {
      return sendJson(res, 410, { message: "Issues are disabled for this repo" });
    }
    return sendJson(res, 201, { number: 42, html_url: "https://github.com/acme/widgets/issues/42" });
  }
  if (pathname === "/repos/acme/widgets/issues/42" && req.method === "GET" &&
      req.headers.authorization === "Bearer installation-token") {
    return sendJson(res, 200, { labels: [...githubIssueLabels].map((name) => ({ name })) });
  }
  const githubLabel = pathname.match(/^\/repos\/acme\/widgets\/labels\/(.+)$/);
  if (githubLabel && req.method === "GET" && req.headers.authorization === "Bearer installation-token") {
    const name = decodeURIComponent(githubLabel[1]!);
    return githubIssueLabels.has(name)
      ? sendJson(res, 200, { name })
      : sendJson(res, 404, { message: "Not Found" });
  }
  if (pathname === "/repos/acme/widgets/labels" && req.method === "POST" &&
      req.headers.authorization === "Bearer installation-token") {
    githubIssueLabels.add(String(body.name));
    return sendJson(res, 201, body);
  }
  if (pathname === "/repos/acme/widgets/issues/42" && req.method === "PATCH" &&
      req.headers.authorization === "Bearer installation-token") {
    for (const name of body.labels || []) githubIssueLabels.add(String(name));
    return sendJson(res, 200, { number: 42 });
  }
  if (pathname === "/repos/acme/widgets/pulls/7" && req.headers.authorization === "Bearer installation-token") {
    return sendJson(res, 200, { state: "open", draft: true, merged_at: null });
  }
  if (pathname === "/repos/SynclyUS/bugspray/pulls/125" && req.headers.authorization === "Bearer installation-token") {
    if (!regressionPullRequestAvailable) return sendJson(res, 503, { message: "Unavailable" });
    return sendJson(res, 200, {
      state: regressionPullRequestMerged ? "closed" : "open",
      draft: false,
      merged_at: regressionPullRequestMerged ? "2026-09-14T12:00:00Z" : null
    });
  }
  sendJson(res, 401, { message: "Bad test GitHub request" });
});
const slackServer = createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  const text = Buffer.concat(chunks).toString("utf8");
  const url = new URL(req.url || "/", `http://${req.headers.host}`);
  const body = url.pathname.startsWith("/upload/")
    ? { content: text }
    : req.headers["content-type"]?.startsWith("application/json")
      ? JSON.parse(text || "{}") as Record<string, unknown>
      : Object.fromEntries(new URLSearchParams(text));
  slackRequests.push({
    method: req.method || "GET",
    pathname: url.pathname,
    authorization: req.headers.authorization,
    body
  });
  if (url.pathname === "/oauth.v2.access" && body.code === "slack-code") {
    return sendJson(res, 200, {
      ok: true,
      access_token: "xoxb-test-token",
      team: { id: "TTEST", name: "Test Workspace" }
    });
  }
  if (url.pathname === "/conversations.list" && req.headers.authorization === "Bearer xoxb-test-token") {
    return sendJson(res, 429, { ok: false, error: "ratelimited" });
  }
  if (url.pathname === "/users.conversations" && req.headers.authorization === "Bearer xoxb-test-token") {
    assert.equal(url.searchParams.get("types"), "public_channel,private_channel");
    assert.equal(url.searchParams.get("exclude_archived"), "true");
    if (url.searchParams.get("cursor") === "joined-page-2") {
      return sendJson(res, 200, {
        ok: true,
        channels: [{ id: "CBUGS", name: "bugs", is_private: true, is_archived: false }],
        response_metadata: { next_cursor: "" }
      });
    }
    assert.equal(url.searchParams.get("cursor"), null);
    return sendJson(res, 200, {
      ok: true,
      channels: [
        { id: "CGENERAL", name: "general", is_archived: false },
        { id: "COLD", name: "old", is_archived: true }
      ],
      response_metadata: { next_cursor: "joined-page-2" }
    });
  }
  if (url.pathname === "/chat.postMessage" && req.headers.authorization === "Bearer xoxb-test-token") {
    if (failSlackPosts) return sendJson(res, 503, { ok: false, error: "temporarily_unavailable" });
    return sendJson(res, 200, { ok: true, channel: "CBUGS", ts: "123.456" });
  }
  if (url.pathname === "/files.getUploadURLExternal" && req.headers.authorization === "Bearer xoxb-test-token") {
    if (failSlackUploads) return sendJson(res, 200, { ok: false, error: "missing_scope" });
    return sendJson(res, 200, {
      ok: true,
      upload_url: `http://127.0.0.1:${slackPort}/upload/v1/video`,
      file_id: "FVIDEO"
    });
  }
  if (url.pathname === "/upload/v1/video") {
    res.statusCode = 200;
    return res.end("OK");
  }
  if (url.pathname === "/files.completeUploadExternal" && req.headers.authorization === "Bearer xoxb-test-token") {
    return sendJson(res, 200, { ok: true, files: [{ id: "FVIDEO" }] });
  }
  sendJson(res, 401, { ok: false, error: "bad_test_slack_request" });
});
const linearServer = createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as {
    query?: string;
    variables?: {
      email?: string;
      id?: string;
      input?: { assigneeId?: string | null; stateId?: string; title?: string };
    };
  };
  linearRequests.push({ authorization: req.headers.authorization, body });
  if (String(body.query).includes("BugsprayCreateIssue")) {
    const heldCreation = heldLinearIssueCreation;
    if (heldCreation) {
      heldCreation.started();
      await heldCreation.release;
    }
    return sendJson(res, 200, { data: { issueCreate: {
      success: true,
      issue: { id: "issue-1", identifier: "APP-1", url: "https://linear.app/acme/issue/APP-1" }
    } } });
  }
  if (String(body.query).includes("BugsprayLinearTeams")) {
    return sendJson(res, 200, { data: { teams: {
      nodes: [{ id: "team-1", key: "APP", name: "App" }],
      pageInfo: { hasNextPage: false, endCursor: null }
    } } });
  }
  if (String(body.query).includes("BugsprayLinearUser")) {
    const linearUsers: Record<string, string> = {
      "reviewer@example.com": "linear-user-reviewer",
      "second-reviewer@example.com": "linear-user-second-reviewer"
    };
    const email = body.variables?.email || "";
    return sendJson(res, 200, { data: { users: {
      nodes: linearUsers[email]
        ? [{ id: linearUsers[email], email }]
        : []
    } } });
  }
  if (String(body.query).includes("BugsprayAssignIssue")) {
    const heldAssignment = heldLinearAssignment;
    if (heldAssignment && heldAssignment.assigneeId === body.variables?.input?.assigneeId) {
      heldAssignment.started();
      await heldAssignment.release;
    }
    return sendJson(res, 200, { data: { issueUpdate: { success: true } } });
  }
  if (String(body.query).includes("BugsprayIssueWorkflowStates")) {
    return sendJson(res, 200, linearWorkflowStates(linearIssueStateId));
  }
  if (String(body.query).includes("BugsprayUpdateIssueStatus")) {
    if (failedLinearStatusUpdates > 0) {
      failedLinearStatusUpdates -= 1;
      return sendJson(res, 503, { errors: [{ message: "Temporarily unavailable" }] });
    }
    linearIssueStateId = body.variables?.input?.stateId || linearIssueStateId;
    if (lostLinearStatusMutationResponses > 0) {
      lostLinearStatusMutationResponses -= 1;
      return res.destroy();
    }
    return sendJson(res, 200, { data: { issueUpdate: { success: true } } });
  }
  if (String(body.query).includes("BugsprayUpdateIssuePriority")) {
    return sendJson(res, 200, { data: { issueUpdate: { success: true } } });
  }
  sendJson(res, 400, { errors: [{ message: "Bad test Linear request" }] });
});

function githubAppJwtIsValid(authorization: string | undefined) {
  const token = authorization?.startsWith("Bearer ") ? authorization.slice(7) : "";
  const parts = token.split(".");
  if (parts.length !== 3) return false;
  const payload = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as Record<string, unknown>;
  return payload.iss === "321" && verify(
    "RSA-SHA256",
    Buffer.from(`${parts[0]}.${parts[1]}`),
    githubKeys.publicKey,
    Buffer.from(parts[2]!, "base64url")
  );
}

function sendJson(res: import("node:http").ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}
await new Promise<void>((resolve, reject) => {
  githubServer.once("error", reject);
  githubServer.listen(githubPort, "127.0.0.1", resolve);
});
await new Promise<void>((resolve, reject) => {
  slackServer.once("error", reject);
  slackServer.listen(slackPort, "127.0.0.1", resolve);
});
await new Promise<void>((resolve, reject) => {
  linearServer.once("error", reject);
  linearServer.listen(linearPort, "127.0.0.1", resolve);
});
const validDescription = [
  "What happened:\nThe finding was submitted.",
  "Expected behavior:\nThe finding is stored.",
  "Actual behavior:\nThe API stored the finding.",
  "User impact:\nThe finding remains available for triage.",
  "Evidence:\nThe API response and stored record agree."
].join("\n\n");
const validAnalysisMetadata = {
  analysis: "The settled behavior contradicts the documented workflow. The request and implementation path were not inspected, so the root cause remains unknown.",
  analysisConfidence: "medium" as const
};

await mkdir(ffmpegBinDir);
await writeFile(path.join(ffmpegBinDir, "ffmpeg"), `#!/bin/sh
source=
previous=
for argument do
  if [ "$previous" = "-i" ]; then source="$argument"; fi
  previous="$argument"
  target="$argument"
done
printf '%s\n' "$@" > "$FFMPEG_ARGS_PATH"
cp "$source" "$target"
`, { mode: 0o755 });
seedLegacyDatabase(path.join(dataDir, "qa.sqlite"));

const serverEnvironment = {
  BUGSPRAY_ENABLE_REPRO_EXECUTION: "1",
  BUGSPRAY_ADMIN_PASSWORD: "",
  BUGSPRAY_ENABLE_HOSTED_MCP_SETUP: "1",
  HOST: "127.0.0.1",
  NODE_ENV: "test",
  PORT: String(port),
  QA_SUITE_DATA_DIR: dataDir,
  QA_SUITE_TOKEN: "",
  QA_REPRO_USE_NATIVE_VIDEO: "1",
  PATH: `${ffmpegBinDir}${path.delimiter}${process.env.PATH || ""}`,
  FFMPEG_ARGS_PATH: ffmpegArgsPath,
  GITHUB_API_URL: `http://127.0.0.1:${githubPort}`,
  BUGSPRAY_GITHUB_APP_ID: "321",
  BUGSPRAY_GITHUB_APP_SLUG: "bugspray-test",
  BUGSPRAY_GITHUB_APP_PRIVATE_KEY: githubPrivateKey,
  SLACK_API_URL: `http://127.0.0.1:${slackPort}`,
  BUGSPRAY_SLACK_CLIENT_ID: "123.456",
  BUGSPRAY_SLACK_CLIENT_SECRET: "slack-client-secret",
  BUGSPRAY_LINEAR_CLIENT_ID: "linear-client",
  BUGSPRAY_LINEAR_CLIENT_SECRET: "linear-secret",
  LINEAR_API_URL: `http://127.0.0.1:${linearPort}/graphql`
};
let testServer = startTestServer(rootDir, serverEnvironment);
let server = testServer.child;

try {
  await waitForServer(server, baseUrl, testServer.output);

  const legacyActivityDetail = await json<FindingDetail>(`${baseUrl}/api/findings/finding_legacy`);
  assert.equal(legacyActivityDetail.activity[0]?.body, "Preserve this activity.");
  const navigationDb = new DatabaseSync(path.join(dataDir, "qa.sqlite"));
  try {
    await assertNextOpenFindingNavigation(navigationDb, (identifier) => json<FindingDetail>(`${baseUrl}/api/findings/${identifier}`));
  } finally {
    navigationDb.close();
  }

  const initialSettings = await json<Settings>(`${baseUrl}/api/settings`);
  assert.deepEqual(initialSettings, {
    appBaseUrl: "http://legacy.local",
    reportMissingFeatures: false,
    mcpActivityAvailable: false,
    mcpOauthAvailable: true,
    reproExecutionAvailable: true,
    localAuthBrowserAvailable: true,
    automaticReauthAvailable: false,
    reproTimeoutSeconds: 90,
    linearAppAvailable: true,
    linearConnected: false,
    linearWorkspaceName: "",
    linearTeamId: "",
    linearTeamName: "",
    autoCreateLinearIssues: false,
    githubAppAvailable: true,
    githubConnected: false,
    githubAccount: "",
    githubRepositoryId: null,
    githubRepository: "",
    autoCreateGitHubIssues: false,
    prPreviewUrlTemplate: "",
    slackAppAvailable: true,
    slackConnected: false,
    slackTeamName: "",
    slackChannelId: null,
    slackChannelName: ""
  });
  const hiddenMcpActivity = await fetch(`${baseUrl}/api/mcp-activity`);
  assert.equal(hiddenMcpActivity.status, 404);
  await json(`${baseUrl}/api/settings`, jsonRequest("PATCH", { autoCreateLinearIssues: true }), 400);
  await json(`${baseUrl}/api/settings`, jsonRequest("PATCH", { autoCreateGitHubIssues: true }), 400);
  const featureGapSettings = await json<Settings>(`${baseUrl}/api/settings`, jsonRequest("PATCH", {
    reportMissingFeatures: true
  }));
  assert.equal(featureGapSettings.reportMissingFeatures, true);

  const submittedFeedback = await json<{ id: string; received: true }>(`${baseUrl}/api/agent-feedback`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      feedback: "The validation environment rejected an authenticated mutation.",
      agentName: "codex-cli",
      sourceRunId: "feedback-resolution-check"
    })
  }, 201);
  const feedbackList = await json<{
    feedback: Array<{ id: string; status: string; resolution: string | null; pullRequestUrl: string | null }>;
  }>(`${baseUrl}/api/agent-feedback`);
  assert.deepEqual({
    id: feedbackList.feedback[0]?.id,
    status: feedbackList.feedback[0]?.status,
    resolution: feedbackList.feedback[0]?.resolution,
    pullRequestUrl: feedbackList.feedback[0]?.pullRequestUrl
  }, {
    id: submittedFeedback.id,
    status: "open",
    resolution: null,
    pullRequestUrl: null
  });
  const addressedFeedback = await json<{
    id: string;
    status: string;
    resolution: string | null;
    pullRequestUrl: string | null;
  }>(`${baseUrl}/api/agent-feedback/${submittedFeedback.id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      status: "addressed",
      resolution: "Preserved authenticated discovery state in validation.",
      pullRequestUrl: "https://github.com/SynclyUS/bugspray/pull/127"
    })
  });
  assert.equal(addressedFeedback.status, "addressed");
  assert.equal(addressedFeedback.resolution, "Preserved authenticated discovery state in validation.");
  assert.equal(addressedFeedback.pullRequestUrl, "https://github.com/SynclyUS/bugspray/pull/127");
  assert.deepEqual(
    await json(`${baseUrl}/api/agent-feedback/${submittedFeedback.id}`),
    addressedFeedback
  );
  await json(`${baseUrl}/api/agent-feedback/${submittedFeedback.id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ status: "verified", resolution: "", pullRequestUrl: "not-a-url" })
  }, 400);
  await json(`${baseUrl}/api/agent-feedback/${submittedFeedback.id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ status: "open", pullRequestUrl: "javascript:alert(1)" })
  }, 400);

  await json(`${baseUrl}/api/settings/submission-skill`, undefined, 404);
  const unconfiguredLinear = await json<{ error: string }>(`${baseUrl}/api/findings/finding_legacy/linear`, {
    method: "POST"
  }, 400);
  assert.match(unconfiguredLinear.error, /Settings/);
  const unconfiguredGithub = await json<{ error: string }>(`${baseUrl}/api/findings/finding_legacy/github`, {
    method: "POST"
  }, 400);
  assert.match(unconfiguredGithub.error, /Settings/);

  const installResponse = await fetch(`${baseUrl}/api/integrations/github/install`, { redirect: "manual" });
  assert.equal(installResponse.status, 302);
  const installUrl = new URL(installResponse.headers.get("location") || "");
  assert.equal(installUrl.origin, "https://github.com");
  assert.equal(installUrl.pathname, "/apps/bugspray-test/installations/new");
  const state = installUrl.searchParams.get("state");
  assert.ok(state);
  const callbackResponse = await fetch(
    `${baseUrl}/api/integrations/github/callback?installation_id=123&state=${encodeURIComponent(state)}`,
    { redirect: "manual" }
  );
  assert.equal(callbackResponse.status, 302);
  assert.equal(callbackResponse.headers.get("location"), "/settings?github=connected");
  await json(
    `${baseUrl}/api/integrations/github/callback?installation_id=123&state=${encodeURIComponent(state)}`,
    undefined,
    400
  );
  const repositories = await json<{ repositories: Array<{ id: number; fullName: string; private: boolean }> }>(
    `${baseUrl}/api/integrations/github/repositories`
  );
  assert.deepEqual(repositories.repositories, [{ id: 456, fullName: "acme/widgets", private: true }]);

  const slackInstallResponse = await fetch(`${baseUrl}/api/integrations/slack/install`, { redirect: "manual" });
  assert.equal(slackInstallResponse.status, 302);
  const slackInstallUrl = new URL(slackInstallResponse.headers.get("location") || "");
  assert.equal(slackInstallUrl.origin, "https://slack.com");
  assert.equal(slackInstallUrl.pathname, "/oauth/v2/authorize");
  assert.equal(slackInstallUrl.searchParams.get("scope"), "channels:read,groups:read,chat:write,files:write,users:read,users:read.email");
  assert.equal(slackInstallUrl.searchParams.get("redirect_uri"), `${baseUrl}/api/integrations/slack/callback`);
  const slackState = slackInstallUrl.searchParams.get("state");
  assert.ok(slackState);
  const slackCallbackResponse = await fetch(
    `${baseUrl}/api/integrations/slack/callback?code=slack-code&state=${encodeURIComponent(slackState)}`,
    { redirect: "manual" }
  );
  assert.equal(slackCallbackResponse.status, 302);
  assert.equal(slackCallbackResponse.headers.get("location"), "/settings?slack=connected");
  const slackExchange = slackRequests.find(({ pathname }) => pathname === "/oauth.v2.access");
  assert.equal(slackExchange?.authorization, `Basic ${btoa("123.456:slack-client-secret")}`);
  assert.deepEqual(slackExchange?.body, {
    code: "slack-code",
    redirect_uri: `${baseUrl}/api/integrations/slack/callback`
  });
  await json(
    `${baseUrl}/api/integrations/slack/callback?code=slack-code&state=${encodeURIComponent(slackState)}`,
    undefined,
    400
  );
  const slackChannels = await json<{ channels: Array<{ id: string; name: string }> }>(
    `${baseUrl}/api/integrations/slack/channels`
  );
  assert.deepEqual(slackChannels.channels, [
    { id: "CBUGS", name: "bugs" },
    { id: "CGENERAL", name: "general" }
  ]);

  const configuredSettings = await json<Settings>(`${baseUrl}/api/settings`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      githubRepositoryId: 456,
      slackChannelId: "CBUGS"
    })
  });
  assert.equal(configuredSettings.githubConnected, true);
  assert.equal(configuredSettings.githubAccount, "acme");
  assert.equal(configuredSettings.githubRepositoryId, 456);
  assert.equal(configuredSettings.githubRepository, "acme/widgets");
  assert.equal(configuredSettings.slackConnected, true);
  assert.equal(configuredSettings.slackTeamName, "Test Workspace");
  assert.equal(configuredSettings.slackChannelId, "CBUGS");
  assert.equal(configuredSettings.slackChannelName, "bugs");
  assert.equal("slackAccessToken" in configuredSettings, false);

  const linearSettingsDb = new DatabaseSync(path.join(dataDir, "qa.sqlite"));
  linearSettingsDb.prepare(
    `UPDATE settings
     SET linear_oauth_tokens = ?, linear_workspace_name = 'Acme', linear_team_id = 'team-1', linear_team_name = 'App'
     WHERE id = 1`
  ).run(JSON.stringify({ accessToken: "linear-access", refreshToken: "linear-refresh", expiresAt: Date.now() + 3_600_000 }));
  linearSettingsDb.close();
  const automaticIssueSettings = await json<Settings>(`${baseUrl}/api/settings`, jsonRequest("PATCH", {
    autoCreateLinearIssues: true,
    autoCreateGitHubIssues: true
  }));
  assert.equal(automaticIssueSettings.autoCreateLinearIssues, true);
  assert.equal(automaticIssueSettings.autoCreateGitHubIssues, true);
  const automaticFindingForm = new FormData();
  automaticFindingForm.set("metadata", JSON.stringify({
    title: "Automatic issue finding",
    description: validDescription,
    ...validAnalysisMetadata,
    url: `${baseUrl}/settings`,
    severity: 6,
    reproSteps: ["Open settings", "Observe the finding"],
    tags: ["settings"],
    agentName: "api-self-check"
  }));
  const automaticFinding = await json<{ id: string }>(
    `${baseUrl}/api/findings`,
    { method: "POST", body: automaticFindingForm },
    201
  );
  const linkedAutomaticFinding = await json<{
    linearIssueIdentifier: string | null;
    githubIssueNumber: number | null;
  }>(`${baseUrl}/api/findings/${automaticFinding.id}`);
  assert.equal(linkedAutomaticFinding.linearIssueIdentifier, "APP-1");
  assert.equal(linkedAutomaticFinding.githubIssueNumber, 42);
  const automaticSlackNotification = slackRequests.find(({ pathname, body }) =>
    pathname === "/chat.postMessage" && String(body.text || "").includes("Automatic issue finding")
  );
  assert.match(String(automaticSlackNotification?.body.text), /<https:\/\/linear\.app\/acme\/issue\/APP-1\|Open Linear issue>/);
  const automaticLinearIssueRequest = linearRequests.find(({ body }) =>
    String(body.query).includes("BugsprayCreateIssue") &&
    body.variables?.input?.title === "Automatic issue finding"
  );
  assert.equal(automaticLinearIssueRequest?.authorization, "Bearer linear-access");
  assert.equal(automaticLinearIssueRequest?.body.variables?.input?.priority, 3);
  assert.equal(linearRequests.filter(({ body }) =>
    String(body.query).includes("BugsprayUpdateIssueStatus")
  ).length, 0, "needs-review findings leave Linear's default workflow state unchanged");
  assert.ok(githubRequests.some(({ pathname, body }) =>
    pathname === "/repos/acme/widgets/issues" && (body as { title?: string })?.title === "Automatic issue finding"
  ));
  await json<Settings>(`${baseUrl}/api/settings`, jsonRequest("PATCH", {
    autoCreateLinearIssues: false,
    autoCreateGitHubIssues: false
  }));

  const retryLinkForm = new FormData();
  retryLinkForm.set("metadata", JSON.stringify({
    title: "Retry persisted Linear link",
    description: validDescription,
    ...validAnalysisMetadata,
    url: `${baseUrl}/settings`,
    severity: 5,
    reproSteps: ["Open settings", "Observe the finding"]
  }));
  const retryLinkFinding = await json<{ id: string }>(
    `${baseUrl}/api/findings`,
    { method: "POST", body: retryLinkForm },
    201
  );
  await json(`${baseUrl}/api/findings/${retryLinkFinding.id}`, jsonRequest("PATCH", { status: "open" }));
  const issueCreationsBeforeRetry = linearRequests.filter(({ body }) =>
    String(body.query).includes("BugsprayCreateIssue")
  ).length;
  failedLinearStatusUpdates = 1;
  await json(`${baseUrl}/api/findings/${retryLinkFinding.id}/linear`, { method: "POST" }, 502);
  assert.equal((await json<{ linearIssueIdentifier: string | null }>(
    `${baseUrl}/api/findings/${retryLinkFinding.id}`
  )).linearIssueIdentifier, "APP-1");
  const retriedLink = await json<{ created: boolean }>(
    `${baseUrl}/api/findings/${retryLinkFinding.id}/linear`,
    { method: "POST" }
  );
  assert.equal(retriedLink.created, false);
  assert.equal(linearRequests.filter(({ body }) =>
    String(body.query).includes("BugsprayCreateIssue")
  ).length, issueCreationsBeforeRetry + 1);
  assert.equal(linearRequests.filter(({ body }) =>
    String(body.query).includes("BugsprayUpdateIssueStatus")
  ).at(-1)?.body.variables?.input?.stateId, "state-backlog");
  assert.equal(linearRequests.filter(({ body }) =>
    String(body.query).includes("BugsprayUpdateIssuePriority")
  ).at(-1)?.body.variables?.input?.priority, 3);

  const validationPublishForm = new FormData();
  validationPublishForm.set("metadata", JSON.stringify({
    title: "Publish validated Linear finding",
    description: validDescription,
    ...validAnalysisMetadata,
    url: `${baseUrl}/settings`,
    severity: 5,
    reproSteps: ["Open settings", "Observe the finding"]
  }));
  const validationPublishFinding = await json<{ id: string }>(
    `${baseUrl}/api/findings`,
    { method: "POST", body: validationPublishForm },
    201
  );
  await json(`${baseUrl}/api/findings/${validationPublishFinding.id}/linear`, { method: "POST" }, 201);
  const validationPublishDb = new DatabaseSync(path.join(dataDir, "qa.sqlite"));
  validationPublishDb.prepare("UPDATE findings SET repro_validation_status = 'action_required' WHERE id = ?")
    .run(validationPublishFinding.id);
  validationPublishDb.close();
  linearIssueStateId = "state-started";
  failedLinearStatusUpdates = 100;
  const validationStatusRequests = linearRequests.length;
  await json(
    `${baseUrl}/api/findings/${validationPublishFinding.id}/repro-validation`,
    jsonRequest("POST", {
      reproScript: {
        filename: "publish-validation.spec.ts",
        dataBase64: Buffer.from(replacementScript("reproduced")).toString("base64")
      }
    }),
    202
  );
  let publishedValidation = await json<{ status: string; reproValidationStatus: string }>(
    `${baseUrl}/api/findings/${validationPublishFinding.id}`
  );
  for (let attempt = 0; attempt < 200 && publishedValidation.reproValidationStatus === "pending"; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    publishedValidation = await json<typeof publishedValidation>(
      `${baseUrl}/api/findings/${validationPublishFinding.id}`
    );
  }
  assert.equal(publishedValidation.reproValidationStatus, "passed");
  assert.equal(publishedValidation.status, "open");
  for (let attempt = 0; attempt < 50 && linearRequests.slice(validationStatusRequests).every(({ body }) =>
    !String(body.query).includes("BugsprayUpdateIssueStatus")); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const queuedStatusDb = new DatabaseSync(path.join(dataDir, "qa.sqlite"));
  assert.equal(queuedStatusDb.prepare("SELECT COUNT(*) AS count FROM linear_status_sync_queue WHERE finding_id = ?")
    .get(validationPublishFinding.id)?.count, 1, "failed automatic status sync remains durably queued");
  queuedStatusDb.close();

  server.kill();
  await once(server, "exit");
  testServer = startTestServer(rootDir, serverEnvironment);
  server = testServer.child;
  await waitForServer(server, baseUrl, testServer.output);
  for (let attempt = 0; attempt < 100 && linearRequests.slice(validationStatusRequests).filter(({ body }) =>
    String(body.query).includes("BugsprayUpdateIssueStatus")).length < 2; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const stillQueuedStatusDb = new DatabaseSync(path.join(dataDir, "qa.sqlite"));
  assert.equal(stillQueuedStatusDb.prepare("SELECT COUNT(*) AS count FROM linear_status_sync_queue WHERE finding_id = ?")
    .get(validationPublishFinding.id)?.count, 1, "startup failures preserve queued Linear status work");
  stillQueuedStatusDb.close();

  server.kill();
  await once(server, "exit");
  failedLinearStatusUpdates = 0;
  testServer = startTestServer(rootDir, serverEnvironment);
  server = testServer.child;
  await waitForServer(server, baseUrl, testServer.output);
  for (let attempt = 0; attempt < 100 && linearIssueStateId !== "state-backlog"; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(linearRequests.slice(validationStatusRequests).filter(({ body }) =>
    String(body.query).includes("BugsprayUpdateIssueStatus")
  ).at(-1)?.body.variables?.input?.stateId, "state-backlog");
  const drainedStatusDb = new DatabaseSync(path.join(dataDir, "qa.sqlite"));
  const queuedStatusCount = drainedStatusDb.prepare(
    "SELECT COUNT(*) AS count FROM linear_status_sync_queue WHERE finding_id = ?"
  );
  let remainingQueuedStatus = Number(queuedStatusCount.get(validationPublishFinding.id)?.count);
  for (let attempt = 0; attempt < 100 && remainingQueuedStatus > 0; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    remainingQueuedStatus = Number(queuedStatusCount.get(validationPublishFinding.id)?.count);
  }
  assert.equal(remainingQueuedStatus, 0, "startup retry removes only converged Linear status work");
  drainedStatusDb.close();
  const linearRetryCleanupDb = new DatabaseSync(path.join(dataDir, "qa.sqlite"));
  linearRetryCleanupDb.prepare("DELETE FROM findings WHERE id IN (?, ?)")
    .run(retryLinkFinding.id, validationPublishFinding.id);
  linearRetryCleanupDb.prepare("DELETE FROM ingestion_events WHERE finding_id IN (?, ?)")
    .run(retryLinkFinding.id, validationPublishFinding.id);
  linearRetryCleanupDb.close();

  const templateSettings = await json<Settings>(`${baseUrl}/api/settings`, jsonRequest("PATCH", {
    prPreviewUrlTemplate: "  https://pr-{number}.next.syncly-dev.net  "
  }));
  assert.equal(templateSettings.prPreviewUrlTemplate, "https://pr-{number}.next.syncly-dev.net");
  const clearedTemplateSettings = await json<Settings>(`${baseUrl}/api/settings`, jsonRequest("PATCH", {
    prPreviewUrlTemplate: ""
  }));
  assert.equal(clearedTemplateSettings.prPreviewUrlTemplate, "");

  for (const invalidSettings of [
    { linearApiKey: "lin_api_test-secret" },
    { linearTeamId: "team_test" },
    { linearTeamId: 123 },
    { autoCreateLinearIssues: "true" },
    { autoCreateGitHubIssues: "true" },
    { reportMissingFeatures: "true" },
    { prPreviewUrlTemplate: "https://preview.example.com" },
    { prPreviewUrlTemplate: "https://pr-{pr}.example.com" },
    { prPreviewUrlTemplate: "http://pr-{number}.example.com" },
    { prPreviewUrlTemplate: 42 },
    { githubRepositoryId: "456" },
    { githubRepositoryId: 999 },
    { slackChannelId: 123 },
    { slackChannelId: "CMISSING" }
  ]) {
    await json(`${baseUrl}/api/settings`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(invalidSettings)
    }, 400);
  }

  const resavedSettings = await json<typeof configuredSettings>(`${baseUrl}/api/settings`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ appBaseUrl: "http://localhost:3000" })
  });
  assert.equal(resavedSettings.githubConnected, true);
  assert.equal(resavedSettings.githubRepositoryId, 456);
  assert.equal(resavedSettings.githubRepository, "acme/widgets");
  assert.equal(resavedSettings.slackChannelId, "CBUGS");
  assert.equal(resavedSettings.slackChannelName, "bugs");

  const settingsDb = new DatabaseSync(path.join(dataDir, "qa.sqlite"));
  const storedSettings = settingsDb.prepare(
    `SELECT linear_api_key, github_token, github_installation_id, github_repository_id,
            github_repository, slack_access_token, slack_team_id, slack_team_name, slack_channel_id,
            slack_channel_name, auto_create_linear_issues, auto_create_github_issues,
            pr_preview_url_template, report_missing_features
     FROM settings WHERE id = 1`
  ).get() as Record<string, unknown>;
  settingsDb.exec(`
    INSERT INTO artifacts (id, finding_id, kind, filename, mime_type, size_bytes, storage_path, created_at)
    VALUES ('artifact_original', 'finding_legacy', 'video', 'original.webm', 'video/webm', 1,
            'data/artifacts/original.webm', '2026-01-01T00:00:00.000Z')
  `);
  settingsDb.close();
  assert.equal(storedSettings.linear_api_key, null);
  assert.equal(storedSettings.github_token, null);
  assert.equal(storedSettings.github_installation_id, 123);
  assert.equal(storedSettings.github_repository_id, 456);
  assert.equal(storedSettings.github_repository, "acme/widgets");
  assert.equal(storedSettings.slack_access_token, "xoxb-test-token");
  assert.equal(storedSettings.slack_team_id, "TTEST");
  assert.equal(storedSettings.slack_team_name, "Test Workspace");
  assert.equal(storedSettings.slack_channel_id, "CBUGS");
  assert.equal(storedSettings.slack_channel_name, "bugs");
  assert.equal(storedSettings.auto_create_linear_issues, 0);
  assert.equal(storedSettings.auto_create_github_issues, 0);
  assert.equal(storedSettings.report_missing_features, 1);
  // Cleared to NULL, not to an empty string: the gate reads this column to decide whether it has a
  // preview to derive, and a blank value it treated as configured would be a preview it cannot use.
  assert.equal(storedSettings.pr_preview_url_template, null);
  const legacyDetail = await json<{
    publicNumber: number;
    analysis: string | null;
    analysisConfidence: FindingAnalysisConfidence | null;
    artifacts: Array<{ kind: string }>;
  }>(`${baseUrl}/api/findings/finding_legacy`);
  assert.equal(legacyDetail.analysis, null);
  assert.equal(legacyDetail.analysisConfidence, null);
  assert.deepEqual(legacyDetail.artifacts.map((artifact) => artifact.kind), ["video"]);
  const legacyStatus = await json<Record<string, unknown>>(`${baseUrl}/api/findings/finding_legacy?view=status`);
  assert.equal(legacyStatus.id, "finding_legacy");
  assert.equal(legacyStatus.publicNumber, legacyDetail.publicNumber);
  assert.equal(legacyStatus.reproValidationStatus, "not_required");
  assert.equal("artifacts" in legacyStatus, false);
  assert.equal("reproRuns" in legacyStatus, false);
  assert.equal("description" in legacyStatus, false);
  assert.equal((await fetch(`${baseUrl}/api/findings/finding_legacy?view=history`)).status, 400);

  githubIssueCreationStatus = 410;
  const disabledGithub = await json<{ error: string }>(
    `${baseUrl}/api/findings/finding_legacy/github`, { method: "POST" }, 400
  );
  assert.equal(disabledGithub.error,
    "GitHub Issues are disabled for acme/widgets. Choose a repository with Issues enabled in Bugspray Settings.");
  assert.equal((await json<{ githubIssueUrl: string | null }>(
    `${baseUrl}/api/findings/finding_legacy`
  )).githubIssueUrl, null);
  githubIssueCreationStatus = 201;

  const createdGithub = await json<{ created: boolean; issue: { number: number; url: string } }>(
    `${baseUrl}/api/findings/finding_legacy/github`,
    { method: "POST" },
    201
  );
  assert.deepEqual(createdGithub, {
    created: true,
    issue: { number: 42, url: "https://github.com/acme/widgets/issues/42" }
  });
  const existingGithub = await json<typeof createdGithub>(`${baseUrl}/api/findings/finding_legacy/github`, {
    method: "POST"
  });
  assert.equal(existingGithub.created, false);
  const githubIssueUpdate = githubRequests.filter(({ pathname, method }) =>
    pathname === "/repos/acme/widgets/issues/42" && method === "PATCH"
  ).at(-1);
  assert.deepEqual(githubIssueUpdate?.body, {
    state: "open",
    state_reason: "reopened",
    labels: ["priority: medium"]
  });
  const issueRequest = githubRequests.find(({ pathname, body }) =>
    pathname === "/repos/acme/widgets/issues" && (body as { title?: string })?.title === "Legacy finding"
  );
  assert.equal(issueRequest?.headers.authorization, "Bearer installation-token");
  assert.equal(issueRequest?.headers.accept, "application/vnd.github+json");
  assert.equal(issueRequest?.headers["x-github-api-version"], "2026-03-10");
  assert.deepEqual(issueRequest?.body, {
    title: "Legacy finding",
    body: [
      `Created from bugspray: ${baseUrl}/findings/${legacyDetail.publicNumber}`,
      "## Description",
      "Created before tags existed.",
      "## Repro steps",
      "1. Open page",
      "## Metadata",
      "- Severity: 5",
      "- Status: open",
      "- Agent: unknown"
    ].join("\n")
  });
  const scopedTokenRequest = githubRequests.find(({ pathname, body }) =>
    pathname === "/app/installations/123/access_tokens" && Boolean(body)
  );
  assert.deepEqual(scopedTokenRequest?.body, {
    repository_ids: [456],
    permissions: { issues: "write" }
  });
  const linkedGithub = await json<{ githubIssueNumber: number; githubIssueUrl: string }>(`${baseUrl}/api/findings/finding_legacy`);
  assert.equal(linkedGithub.githubIssueNumber, 42);
  assert.equal(linkedGithub.githubIssueUrl, "https://github.com/acme/widgets/issues/42");
  const githubStatusDb = new DatabaseSync(path.join(dataDir, "qa.sqlite"));
  githubStatusDb.prepare(`INSERT INTO repro_runs
    (id, finding_id, started_at, finished_at, outcome, created_artifacts, verification_pull_request_url)
    VALUES (?, 'finding_legacy', ?, ?, 'not_run', '[]', ?)`
  ).run(
    "repro_github_status",
    "2026-01-01T00:00:00.000Z",
    "2026-01-01T00:00:00.000Z",
    "https://github.com/acme/widgets/pull/7"
  );
  githubStatusDb.close();
  assert.deepEqual(
    await json(`${baseUrl}/api/repro-runs/repro_github_status/pull-request-status`),
    { status: "draft" }
  );
  for (const suffix of ["", "-shm", "-wal"]) {
    const databasePath = path.join(dataDir, `qa.sqlite${suffix}`);
    assert.equal((await stat(databasePath)).mode & 0o777, 0o600);
    assert.equal((await fetch(`${baseUrl}/@fs/${databasePath}`)).status, 403);
  }
  assert.equal((await stat(path.join(dataDir, "auth-profiles"))).mode & 0o777, 0o700);

  const authProfile = await json<AuthProfile>(`${baseUrl}/api/auth-profiles`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: "Dev member",
      loginUrl: `${baseUrl}/login`,
      verifyUrl: `${baseUrl}/settings`
    })
  }, 201);
  assert.equal(authProfile.status, "not_authenticated");
  assert.equal("statePath" in authProfile, false);
  assert.equal((await json<AuthProfile>(`${baseUrl}/api/auth-profiles/${authProfile.id}`)).id, authProfile.id);
  await json(`${baseUrl}/api/auth-profiles/${authProfile.id}/storage-state`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cookies: [] })
  }, 400);
  const authProfileList = await json<{ authProfiles: AuthProfile[] }>(`${baseUrl}/api/auth-profiles`);
  assert.deepEqual(authProfileList.authProfiles.map(({ id }) => id), [authProfile.id]);
  await json(`${baseUrl}/api/auth-profiles`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "dev member", loginUrl: `${baseUrl}/login`, verifyUrl: `${baseUrl}/settings` })
  }, 409);
  await json(`${baseUrl}/api/auth-profiles`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Bad URL", loginUrl: "javascript:alert(1)", verifyUrl: `${baseUrl}/settings` })
  }, 400);
  await json(`${baseUrl}/api/auth-profiles`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Embedded credentials", loginUrl: "https://user:secret@example.com/login", verifyUrl: `${baseUrl}/settings` })
  }, 400);
  const unusedProfile = await json<AuthProfile>(`${baseUrl}/api/auth-profiles`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Unused", loginUrl: `${baseUrl}/login`, verifyUrl: `${baseUrl}/settings` })
  }, 201);
  const unusedStatePath = path.join(dataDir, "auth-profiles", `${unusedProfile.id}.json`);
  await writeFile(unusedStatePath, "{}", { mode: 0o600 });
  assert.equal((await stat(unusedStatePath)).mode & 0o777, 0o600);
  assert.equal((await fetch(`${baseUrl}/@fs/${unusedStatePath}`)).status, 403);
  await json(`${baseUrl}/api/auth-profiles/${unusedProfile.id}`, { method: "DELETE" });
  await assert.rejects(() => stat(unusedStatePath), { code: "ENOENT" });
  const replacementProfile = await json<AuthProfile>(`${baseUrl}/api/auth-profiles`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: "Replacement member",
      loginUrl: `${baseUrl}/login`,
      verifyUrl: `${baseUrl}/settings`
    })
  }, 201);
  const authDb = new DatabaseSync(path.join(dataDir, "qa.sqlite"));
  authDb.prepare("UPDATE auth_profiles SET status = 'ready' WHERE id = ?").run(authProfile.id);
  authDb.close();

  await json<Settings>(`${baseUrl}/api/settings`, jsonRequest("PATCH", { autoCreateGitHubIssues: true }));
  const disconnectedSettings = await json<Settings>(`${baseUrl}/api/integrations/github`, { method: "DELETE" });
  assert.equal(disconnectedSettings.githubConnected, false);
  assert.equal(disconnectedSettings.githubAccount, "");
  assert.equal(disconnectedSettings.githubRepositoryId, null);
  assert.equal(disconnectedSettings.githubRepository, "");
  assert.equal(disconnectedSettings.autoCreateGitHubIssues, false);
  const clearedDb = new DatabaseSync(path.join(dataDir, "qa.sqlite"));
  const clearedKey = clearedDb.prepare(
    "SELECT github_token, github_installation_id FROM settings WHERE id = 1"
  ).get() as Record<string, unknown>;
  clearedDb.close();
  assert.equal(clearedKey.github_token, null);
  assert.equal(clearedKey.github_installation_id, null);

  const initialList = await json<{
    findings: Array<{
      id: string;
      publicNumber: number;
      analysis: string | null;
      analysisConfidence: FindingAnalysisConfidence | null;
      tags: string[];
      hasReproScript: boolean;
      falsePositiveFeedback: string | null;
      requiresAuth: boolean;
      authProfileId: string | null;
      notifySlack: boolean | null;
    }>;
  }>(`${baseUrl}/api/findings`);
  const listedLegacyFinding = initialList.findings.find((finding) => finding.id === "finding_legacy");
  assert.equal(listedLegacyFinding?.publicNumber, legacyDetail.publicNumber);
  assert.equal(listedLegacyFinding?.analysis, null);
  assert.equal(listedLegacyFinding?.analysisConfidence, null);
  assert.deepEqual(listedLegacyFinding?.tags, []);
  assert.equal(listedLegacyFinding?.hasReproScript, false);
  assert.equal(listedLegacyFinding?.falsePositiveFeedback, null);
  assert.equal(listedLegacyFinding?.requiresAuth, false);
  assert.equal(listedLegacyFinding?.authProfileId, null);
  assert.equal(listedLegacyFinding?.notifySlack, null);

  const searchDb = new DatabaseSync(path.join(dataDir, "qa.sqlite"));
  searchDb.prepare(`INSERT INTO findings
    (id, title, description, url, tags, severity, status, repro_steps, created_at, updated_at)
    VALUES
      ('finding_search_exact', 'Account Emails exposes unassociated threads', '', '', '["duplicate"]', 5, 'open', '[]', '2026-01-01', '2026-01-01'),
      ('finding_search_reordered', 'Emails exposes', 'unassociated threads', 'https://example.test/Account', '["duplicate"]', 5, 'open', '[]', '2026-01-02', '2026-01-02'),
      ('finding_search_nine', 'one two three four five six seven eight nine', '', '', '[]', 5, 'open', '[]', '2026-01-03', '2026-01-03')`).run();
  searchDb.close();
  const reorderedSearch = await json<{ findings: Array<{ id: string }> }>(
    `${baseUrl}/api/findings?${new URLSearchParams({ q: "unassociated Emails Account duplicate" })}`
  );
  assert.deepEqual(
    new Set(reorderedSearch.findings.map(({ id }) => id)),
    new Set(["finding_search_exact", "finding_search_reordered"])
  );
  const exactPhraseFirst = await json<{ findings: Array<{ id: string }> }>(
    `${baseUrl}/api/findings?${new URLSearchParams({ q: "Account Emails exposes" })}`
  );
  assert.deepEqual(
    exactPhraseFirst.findings.map(({ id }) => id),
    ["finding_search_exact", "finding_search_reordered"]
  );
  const nineWordExactSearch = await json<{ findings: Array<{ id: string }> }>(
    `${baseUrl}/api/findings?${new URLSearchParams({ q: "one two three four five six seven eight nine" })}`
  );
  assert.deepEqual(nineWordExactSearch.findings.map(({ id }) => id), ["finding_search_nine"]);
  const searchCleanupDb = new DatabaseSync(path.join(dataDir, "qa.sqlite"));
  searchCleanupDb.prepare("DELETE FROM findings WHERE id LIKE 'finding_search_%'").run();
  searchCleanupDb.close();

  const paginationDb = new DatabaseSync(path.join(dataDir, "qa.sqlite"));
  const insertPageFinding = paginationDb.prepare(`INSERT INTO findings
    (id, title, description, severity, status, repro_steps, created_at, updated_at)
    VALUES (?, ?, '', 5, 'open', '[]', ?, ?)`);
  for (let index = 0; index < 51; index += 1) {
    const timestamp = `2025-01-01T00:00:${String(index).padStart(2, "0")}Z`;
    insertPageFinding.run(`finding_page_${index}`, `Pagination finding ${index}`, timestamp, timestamp);
  }
  paginationDb.close();
  const firstPage = await json<{
    findings: Array<{ id: string }>;
    pagination: { page: number; pageSize: number; total: number; totalPages: number };
  }>(`${baseUrl}/api/findings?page=1`);
  const secondPage = await json<typeof firstPage>(`${baseUrl}/api/findings?page=2`);
  assert.deepEqual(firstPage.pagination, {
    page: 1,
    pageSize: 50,
    total: initialList.findings.length + 51,
    totalPages: Math.ceil((initialList.findings.length + 51) / 50)
  });
  assert.equal(firstPage.findings.length, 50);
  assert.equal(secondPage.findings.length, firstPage.pagination.total - 50);
  await json(`${baseUrl}/api/findings?page=0`, undefined, 400);
  const longSearch = await json<{ error: string; details: string[] }>(
    `${baseUrl}/api/findings?${new URLSearchParams({ q: "workflow conversation not found no longer accessible" })}`,
    undefined,
    400
  );
  assert.equal(longSearch.error, "Search query is too long.");
  assert.match(longSearch.details[0], /Use fewer words/);
  const paginationCleanupDb = new DatabaseSync(path.join(dataDir, "qa.sqlite"));
  paginationCleanupDb.prepare("DELETE FROM findings WHERE id LIKE 'finding_page_%'").run();
  paginationCleanupDb.close();

  const form = new FormData();
  form.append("metadata", JSON.stringify({
    title: "Tagged API smoke",
    description: validDescription,
    ...validAnalysisMetadata,
    url: `${baseUrl}/settings`,
    severity: 6.5,
    reproSteps: ["Submit finding", "Search tags"],
    tags: ["settings", "needs\"review", "windows\\path"],
    agentName: "api-self-check",
    requiresAuth: true,
    authProfileId: authProfile.id,
    notifySlack: true
  }));
  form.append("reproScript", new Blob([`import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "@playwright/test";

test("wait for cancellation", async () => {
  const outputDir = process.env.QA_REPRO_OUTPUT_DIR!;
  mkdirSync(outputDir, { recursive: true });
  writeFileSync(path.join(outputDir, "started.txt"), "started");
  await new Promise((resolve) => setTimeout(resolve, 60_000));
});
`], { type: "text/plain" }), "repro.spec.ts");
  const created = await json<{ id: string; publicNumber: number }>(`${baseUrl}/api/findings`, { method: "POST", body: form }, 201);
  await json(`${baseUrl}/api/findings/${created.id}/linear`, { method: "POST" }, 201);
  const rejectedValidationEvidence = new FormData();
  rejectedValidationEvidence.append("metadata", JSON.stringify({
    title: "Rejected agent visual evidence",
    description: validDescription,
    ...validAnalysisMetadata,
    url: `${baseUrl}/settings`,
    severity: 5,
    reproSteps: ["Open settings", "Observe the failure"],
    requiresAuth: false,
    reproValidationRequired: true
  }));
  rejectedValidationEvidence.append(
    "screenshot",
    new Blob(["agent screenshot"], { type: "image/png" }),
    "agent-screenshot.png"
  );
  rejectedValidationEvidence.append(
    "reproScript",
    new Blob(["// deterministic repro"], { type: "text/plain" }),
    "agent-repro.spec.ts"
  );
  const rejectedVisual = await json<{ error: string }>(`${baseUrl}/api/findings`, {
    method: "POST",
    body: rejectedValidationEvidence
  }, 400);
  assert.match(rejectedVisual.error, /cannot include video or screenshot uploads/);
  const rejectedStaticRepro = new FormData();
  rejectedStaticRepro.append("metadata", JSON.stringify({
    title: "Rejected static repro",
    description: validDescription,
    ...validAnalysisMetadata,
    url: `${baseUrl}/settings`,
    severity: 5,
    reproSteps: ["Open settings", "Observe the failure"],
    requiresAuth: false,
    reproValidationRequired: true
  }));
  rejectedStaticRepro.append(
    "reproScript",
    new Blob(["await page.waitForTimeout(2_000)"], { type: "text/plain" }),
    "bad-repro.spec.ts"
  );
  const rejectedStatic = await json<{ error: string; details: string[] }>(`${baseUrl}/api/findings`, {
    method: "POST",
    body: rejectedStaticRepro
  }, 400);
  assert.match(rejectedStatic.error, /failed deterministic preflight/);
  assert.ok(rejectedStatic.details.some((detail) => detail.startsWith("presentation-timeout-too-long at line 1:")));
  const slackNotification = slackRequests.find(({ pathname, body }) =>
    pathname === "/chat.postMessage" && String(body.text || "").includes("Tagged API smoke")
  );
  assert.equal(slackNotification?.authorization, "Bearer xoxb-test-token");
  assert.equal(slackNotification?.body.channel, "CBUGS");
  assert.doesNotMatch(String(slackNotification?.body.text), /Agent:/);
  assert.ok(Number.isSafeInteger(created.publicNumber) && created.publicNumber > 0);
  assert.ok(String(slackNotification?.body.text).includes(`${baseUrl}/findings/${created.publicNumber}`));
  assert.doesNotMatch(String(slackNotification?.body.text), /Open Linear issue/);
  const numberedDetail = await json<FindingDetail>(`${baseUrl}/api/findings/${created.publicNumber}`);
  assert.equal(numberedDetail.id, created.id);
  assert.equal(numberedDetail.publicNumber, created.publicNumber);
  assert.equal(numberedDetail.notifySlack, true);
  assert.equal(numberedDetail.assigneeEmail, null);
  assert.deepEqual(numberedDetail.activity, []);
  const collaborationDb = new DatabaseSync(path.join(dataDir, "qa.sqlite"));
  const memberTimestamp = new Date().toISOString();
  collaborationDb.prepare(
    "INSERT INTO tenant_memberships (email, role, created_at, updated_at) VALUES (?, ?, ?, ?)"
  ).run("reviewer@example.com", "reviewer", memberTimestamp, memberTimestamp);
  collaborationDb.prepare(
    "INSERT INTO tenant_memberships (email, role, created_at, updated_at) VALUES (?, ?, ?, ?)"
  ).run("second-reviewer@example.com", "reviewer", memberTimestamp, memberTimestamp);
  collaborationDb.prepare(
    "INSERT INTO tenant_memberships (email, role, created_at, updated_at) VALUES (?, ?, ?, ?)"
  ).run("reader@example.com", "read_only", memberTimestamp, memberTimestamp);
  collaborationDb.prepare(
    "INSERT INTO tenant_memberships (email, role, created_at, updated_at) VALUES (?, ?, ?, ?)"
  ).run("linear-missing@example.com", "reviewer", memberTimestamp, memberTimestamp);
  collaborationDb.close();
  const memberResponse = await json<{ members: Array<{ email: string; role: string }> }>(`${baseUrl}/api/members`);
  assert.deepEqual(memberResponse.members.map(({ email, role }) => ({ email, role })), [
    { email: "linear-missing@example.com", role: "reviewer" },
    { email: "reader@example.com", role: "read_only" },
    { email: "reviewer@example.com", role: "reviewer" },
    { email: "second-reviewer@example.com", role: "reviewer" }
  ]);
  await json<Settings>(`${baseUrl}/api/settings`, jsonRequest("PATCH", { autoCreateLinearIssues: true }));
  let markIssueCreationStarted!: () => void;
  let releaseIssueCreation!: () => void;
  const issueCreationStarted = new Promise<void>((resolve) => { markIssueCreationStarted = resolve; });
  const issueCreationRelease = new Promise<void>((resolve) => { releaseIssueCreation = resolve; });
  heldLinearIssueCreation = { started: markIssueCreationStarted, release: issueCreationRelease };
  const linkedRaceForm = new FormData();
  linkedRaceForm.set("metadata", JSON.stringify({
    title: "Assignment during Linear issue creation",
    description: validDescription,
    ...validAnalysisMetadata,
    url: `${baseUrl}/settings`,
    severity: 5,
    reproSteps: ["Open settings", "Observe the finding"]
  }));
  const linkedRaceCreation = fetch(`${baseUrl}/api/findings`, { method: "POST", body: linkedRaceForm });
  await issueCreationStarted;
  const linkedRaceDb = new DatabaseSync(path.join(dataDir, "qa.sqlite"));
  const linkedRaceFindingId = String(linkedRaceDb.prepare(
    "SELECT id FROM findings WHERE title = 'Assignment during Linear issue creation'"
  ).get()?.id);
  linkedRaceDb.close();
  await json(`${baseUrl}/api/findings/${linkedRaceFindingId}`,
    jsonRequest("PATCH", { assigneeEmail: "reviewer@example.com" }));
  releaseIssueCreation();
  const linkedRaceResponse = await linkedRaceCreation;
  assert.equal(linkedRaceResponse.status, 201, await linkedRaceResponse.text());
  heldLinearIssueCreation = null;
  assert.equal(
    (await json<{ assigneeEmail: string }>(`${baseUrl}/api/findings/${linkedRaceFindingId}`)).assigneeEmail,
    "reviewer@example.com"
  );
  const linkedRaceAssignment = linearRequests.filter(({ body }) =>
    String(body.query).includes("BugsprayAssignIssue")
  ).at(-1);
  assert.equal(linkedRaceAssignment?.body.variables?.id, "issue-1");
  assert.equal(linkedRaceAssignment?.body.variables?.input?.assigneeId, "linear-user-reviewer");
  await json<Settings>(`${baseUrl}/api/settings`, jsonRequest("PATCH", { autoCreateLinearIssues: false }));
  const assignedLinearFinding = await json<{ assigneeEmail: string }>(
    `${baseUrl}/api/findings/${automaticFinding.id}`,
    jsonRequest("PATCH", { assigneeEmail: "reviewer@example.com" })
  );
  assert.equal(assignedLinearFinding.assigneeEmail, "reviewer@example.com");
  assert.ok(linearRequests.some(({ body }) =>
    String(body.query).includes("BugsprayLinearUser") && body.variables?.email === "reviewer@example.com"
  ));
  assert.ok(linearRequests.some(({ body }) =>
    String(body.query).includes("BugsprayAssignIssue") &&
    body.variables?.id === "issue-1" &&
    body.variables?.input?.assigneeId === "linear-user-reviewer"
  ));
  await json(`${baseUrl}/api/findings/${automaticFinding.id}`, jsonRequest("PATCH", { assigneeEmail: null }));
  assert.ok(linearRequests.some(({ body }) =>
    String(body.query).includes("BugsprayAssignIssue") && body.variables?.input?.assigneeId === null
  ));
  await json(`${baseUrl}/api/findings/${automaticFinding.id}`, jsonRequest("PATCH", { status: "fixed" }));
  assert.equal(linearRequests.filter(({ body }) =>
    String(body.query).includes("BugsprayUpdateIssueStatus")
  ).at(-1)?.body.variables?.input?.stateId, "state-completed");
  await json(`${baseUrl}/api/findings/${automaticFinding.id}`, jsonRequest("PATCH", { status: "open" }));
  assert.equal(linearRequests.filter(({ body }) =>
    String(body.query).includes("BugsprayUpdateIssueStatus")
  ).at(-1)?.body.variables?.input?.stateId, "state-backlog");
  await json(`${baseUrl}/api/findings/${automaticFinding.id}`, jsonRequest("PATCH", { status: "needs_review" }));
  linearIssueStateId = "state-started";
  const statusFailureDb = new DatabaseSync(path.join(dataDir, "qa.sqlite"));
  statusFailureDb.exec(`CREATE TRIGGER fail_status_update
    BEFORE UPDATE OF status ON findings
    BEGIN SELECT RAISE(ABORT, 'Injected status write failure'); END`);
  await json(
    `${baseUrl}/api/findings/${automaticFinding.id}`,
    jsonRequest("PATCH", { status: "fixed" }),
    500
  );
  statusFailureDb.exec("DROP TRIGGER fail_status_update");
  assert.equal(statusFailureDb.prepare("SELECT status FROM findings WHERE id = ?")
    .get(automaticFinding.id)?.status, "needs_review");
  statusFailureDb.close();
  assert.equal(linearRequests.filter(({ body }) =>
    String(body.query).includes("BugsprayUpdateIssueStatus")
  ).at(-1)?.body.variables?.input?.stateId, "state-started", "a failed local write restores Linear's exact prior state");
  lostLinearStatusMutationResponses = 1;
  await json(
    `${baseUrl}/api/findings/${automaticFinding.id}`,
    jsonRequest("PATCH", { status: "fixed" }),
    500
  );
  assert.equal(linearIssueStateId, "state-started", "a lost mutation response restores Linear's exact prior state");
  assert.equal((await json<{ status: string }>(`${baseUrl}/api/findings/${automaticFinding.id}`)).status, "needs_review");
  await json(`${baseUrl}/api/findings/${automaticFinding.id}`, jsonRequest("PATCH", { status: "open" }));
  const assignmentFailureDb = new DatabaseSync(path.join(dataDir, "qa.sqlite"));
  assignmentFailureDb.exec(`CREATE TRIGGER fail_assignment_update
    BEFORE UPDATE OF assignee_email ON findings
    BEGIN SELECT RAISE(ABORT, 'Injected assignment write failure'); END`);
  await json(
    `${baseUrl}/api/findings/${automaticFinding.id}`,
    jsonRequest("PATCH", { assigneeEmail: "reviewer@example.com" }),
    500
  );
  assignmentFailureDb.exec("DROP TRIGGER fail_assignment_update");
  assert.equal(assignmentFailureDb.prepare("SELECT assignee_email FROM findings WHERE id = ?")
    .get(automaticFinding.id)?.assignee_email, null);
  assignmentFailureDb.close();
  assert.equal(linearRequests.filter(({ body }) =>
    String(body.query).includes("BugsprayAssignIssue")
  ).at(-1)?.body.variables?.input?.assigneeId, null, "a failed local write restores Linear ownership");
  await json(
    `${baseUrl}/api/findings/${automaticFinding.id}`,
    jsonRequest("PATCH", { assigneeEmail: "linear-missing@example.com" }),
    502
  );
  assert.equal(
    (await json<{ assigneeEmail: string | null }>(`${baseUrl}/api/findings/${automaticFinding.id}`)).assigneeEmail,
    null
  );
  const heldCombinedUpdate = linearAssignmentGate("linear-user-reviewer");
  heldLinearAssignment = heldCombinedUpdate.gate;
  const combinedUpdate = fetch(
    `${baseUrl}/api/findings/${automaticFinding.id}`,
    jsonRequest("PATCH", { assigneeEmail: "reviewer@example.com", severity: 8 })
  );
  await heldCombinedUpdate.started;
  await json(
    `${baseUrl}/api/findings/${automaticFinding.id}`,
    jsonRequest("PATCH", { severity: 7 })
  );
  heldCombinedUpdate.release();
  const combinedUpdateResponse = await combinedUpdate;
  const combinedUpdateBody = await combinedUpdateResponse.json() as { severity: number };
  assert.equal(combinedUpdateResponse.status, 200, JSON.stringify(combinedUpdateBody));
  assert.equal(combinedUpdateBody.severity, 8);
  heldLinearAssignment = null;
  const activityDb = new DatabaseSync(path.join(dataDir, "qa.sqlite"));
  assert.deepEqual(activityDb.prepare(`SELECT from_value, to_value FROM finding_activity
    WHERE finding_id = ? AND kind = 'severity_changed' ORDER BY rowid DESC LIMIT 2`)
    .all(automaticFinding.id).map((row) => ({ ...row })), [
    { from_value: "7.0", to_value: "8.0" },
    { from_value: "6.0", to_value: "7.0" }
  ]);
  await json(`${baseUrl}/api/findings/${automaticFinding.id}`, jsonRequest("PATCH", { severity: 9 }));
  assert.equal(linearRequests.filter(({ body }) =>
    String(body.query).includes("BugsprayUpdateIssuePriority")
  ).at(-1)?.body.variables?.input?.priority, 1);
  const priorityUpdatesBeforeSameValue = linearRequests.filter(({ body }) =>
    String(body.query).includes("BugsprayUpdateIssuePriority")
  ).length;
  await json(`${baseUrl}/api/findings/${automaticFinding.id}`, jsonRequest("PATCH", { severity: 9 }));
  assert.ok(linearRequests.filter(({ body }) =>
    String(body.query).includes("BugsprayUpdateIssuePriority")
  ).length > priorityUpdatesBeforeSameValue, "a same-value severity update repairs Linear priority");
  activityDb.close();
  const heldAssignment = linearAssignmentGate("linear-user-reviewer");
  heldLinearAssignment = heldAssignment.gate;
  const firstConcurrentAssignment = fetch(
    `${baseUrl}/api/findings/${automaticFinding.id}`,
    jsonRequest("PATCH", { assigneeEmail: "reviewer@example.com" })
  );
  await heldAssignment.started;
  const winningAssignment = await json<{ assigneeEmail: string }>(
    `${baseUrl}/api/findings/${automaticFinding.id}`,
    jsonRequest("PATCH", { assigneeEmail: "second-reviewer@example.com" })
  );
  assert.equal(winningAssignment.assigneeEmail, "second-reviewer@example.com");
  heldAssignment.release();
  assert.equal((await firstConcurrentAssignment).status, 409);
  heldLinearAssignment = null;
  assert.equal(
    (await json<{ assigneeEmail: string }>(`${baseUrl}/api/findings/${automaticFinding.id}`)).assigneeEmail,
    "second-reviewer@example.com"
  );
  const lastLinearAssignment = linearRequests.filter(({ body }) =>
    String(body.query).includes("BugsprayAssignIssue")
  ).at(-1);
  assert.equal(lastLinearAssignment?.body.variables?.input?.assigneeId, "linear-user-second-reviewer");
  const assigned = await json<{ assigneeEmail: string }>(`${baseUrl}/api/findings/${created.id}`,
    jsonRequest("PATCH", { assigneeEmail: "REVIEWER@example.com" })
  );
  assert.equal(assigned.assigneeEmail, "reviewer@example.com");
  await json(`${baseUrl}/api/findings/${created.id}`, jsonRequest("PATCH", { assigneeEmail: "reader@example.com" }), 400);
  await json(`${baseUrl}/api/findings/${created.id}`, jsonRequest("PATCH", { assigneeEmail: "missing@example.com" }), 400);
  await json(`${baseUrl}/api/findings/${created.id}/comments`, jsonRequest("POST", {}), 400);
  await json(`${baseUrl}/api/findings/${created.id}/comments`, jsonRequest("POST", { body: "   " }), 400);
  await json(`${baseUrl}/api/findings/${created.id}/comments`, jsonRequest("POST", { body: "x".repeat(10_001) }), 400);
  const comment = await json<{ kind: string; body: string; actorName: string }>(
    `${baseUrl}/api/findings/${created.id}/comments`,
    jsonRequest("POST", { body: "  I am investigating this now.  " }),
    201
  );
  assert.equal(comment.kind, "comment");
  assert.equal(comment.body, "I am investigating this now.");
  assert.equal(comment.actorName, "Local user");
  const collaborationDetail = await json<FindingDetail>(`${baseUrl}/api/findings/${created.id}`);
  assert.equal(collaborationDetail.activity[0].body, "I am investigating this now.");
  assert.deepEqual(collaborationDetail.activity[1], {
    ...collaborationDetail.activity[1],
    kind: "assignee_changed",
    actorType: "user",
    actorId: "local-user",
    actorName: "Local user",
    fromValue: null,
    toValue: "reviewer@example.com",
    body: null
  });
  const severityActivityCount = collaborationDetail.activity
    .filter(({ kind }) => kind === "severity_changed").length;
  const severityUpdated = await json<{ severity: number }>(`${baseUrl}/api/findings/${created.id}`,
    jsonRequest("PATCH", { severity: 8 })
  );
  assert.equal(severityUpdated.severity, 8);
  const severityActivity = (await json<FindingDetail>(`${baseUrl}/api/findings/${created.id}`)).activity
    .filter(({ kind }) => kind === "severity_changed");
  assert.equal(severityActivity.length, severityActivityCount + 1);
  assert.equal(severityActivity[0].fromValue, findingSeverityScoreLabel(numberedDetail.severity));
  assert.equal(severityActivity[0].toValue, "8.0");
  assert.equal(severityActivity[0].actorName, "Local user");
  await json(`${baseUrl}/api/findings/${created.id}`, jsonRequest("PATCH", { severity: 8 }));
  assert.equal(
    (await json<FindingDetail>(`${baseUrl}/api/findings/${created.id}`)).activity
      .filter(({ kind }) => kind === "severity_changed").length,
    severityActivityCount + 1,
    "a no-op severity update does not create duplicate activity"
  );
  await json(`${baseUrl}/api/findings/${created.id}`,
    jsonRequest("PATCH", { severity: numberedDetail.severity })
  );
  const numberedStatus = await json<{ id: string; publicNumber: number }>(
    `${baseUrl}/api/findings/${created.publicNumber}?view=status`
  );
  assert.equal(numberedStatus.id, created.id);
  assert.equal(numberedStatus.publicNumber, created.publicNumber);

  const slackPostCount = slackRequests.filter(({ pathname }) => pathname === "/chat.postMessage").length;
  const mutedForm = new FormData();
  mutedForm.append("metadata", JSON.stringify({
    title: "Muted Slack finding",
    description: validDescription,
    ...validAnalysisMetadata,
    url: `${baseUrl}/settings`,
    severity: 5,
    reproSteps: ["Submit the finding"],
    notifySlack: false
  }));
  const mutedFinding = await json<{ id: string }>(
    `${baseUrl}/api/findings`,
    { method: "POST", body: mutedForm },
    201
  );
  assert.equal((await json<FindingDetail>(`${baseUrl}/api/findings/${mutedFinding.id}`)).notifySlack, false);
  assert.equal(slackRequests.filter(({ pathname }) => pathname === "/chat.postMessage").length, slackPostCount);
  assert.deepEqual(
    await json(`${baseUrl}/api/findings/${mutedFinding.id}/slack`, { method: "POST" }, 201),
    { sent: true },
    "an explicit send posts a finding that its agent muted"
  );
  assert.ok(slackRequests.some(({ pathname, body }) =>
    pathname === "/chat.postMessage" && String(body.text || "").includes("Muted Slack finding")));
  await json(`${baseUrl}/api/findings/finding_missing/slack`, { method: "POST" }, 404);
  const mutedCleanupDb = new DatabaseSync(path.join(dataDir, "qa.sqlite"));
  mutedCleanupDb.prepare("DELETE FROM findings WHERE id = ?").run(mutedFinding.id);
  mutedCleanupDb.prepare("DELETE FROM ingestion_events WHERE finding_id = ?").run(mutedFinding.id);
  mutedCleanupDb.close();

  const sortDb = new DatabaseSync(path.join(dataDir, "qa.sqlite"));
  sortDb.prepare(`INSERT INTO findings
    (id, title, description, severity, status, repro_steps, created_at, updated_at)
    VALUES ('finding_sort_older', 'Older repro', '', 5, 'open', '[]', '2026-01-02', '2026-01-02')`).run();
  sortDb.prepare(`INSERT INTO findings
    (id, title, description, severity, status, repro_steps, created_at, updated_at)
    VALUES ('finding_updated_older', 'Updated sort sample', '', 5, 'open', '[]', '2026-01-04', '2026-02-01')`).run();
  sortDb.prepare(`INSERT INTO findings
    (id, title, description, severity, status, repro_steps, created_at, updated_at)
    VALUES ('finding_updated_newer', 'Updated sort sample', '', 5, 'open', '[]', '2026-01-03', '2026-03-01')`).run();
  seedSeverityFilterFindings(sortDb);
  sortDb.prepare(`INSERT INTO repro_runs (id, finding_id, started_at, runner_status)
    VALUES ('repro_sort_older', 'finding_sort_older', '2026-02-01', 'running')`).run();
  sortDb.prepare(`INSERT INTO repro_runs (id, finding_id, started_at, runner_status)
    VALUES ('repro_sort_newer', ?, '2026-03-01', 'running')`).run(created.id);
  sortDb.prepare(`INSERT INTO repro_runs (id, finding_id, started_at, runner_status)
    VALUES ('repro_sort_tied_older', ?, '2026-04-01', 'running')`).run(created.id);
  sortDb.prepare(`INSERT INTO repro_runs (id, finding_id, started_at, runner_status)
    VALUES ('repro_sort_tied_newer', ?, '2026-04-01', 'running')`).run(created.id);
  sortDb.prepare("UPDATE findings SET last_repro_run_id = 'repro_sort_older' WHERE id = 'finding_sort_older'").run();
  sortDb.prepare("UPDATE findings SET last_repro_run_id = 'repro_sort_newer' WHERE id = ?").run(created.id);
  sortDb.close();
  const tiedRunDetail = await json<FindingDetail>(`${baseUrl}/api/findings/${created.id}`);
  assert.deepEqual(
    tiedRunDetail.reproRuns.slice(0, 2).map(({ id }) => id),
    ["repro_sort_tied_newer", "repro_sort_tied_older"]
  );
  const newestRepros = await json<{ findings: Array<{ id: string; latestReproAt: string | null; latestRunnerStatus: string | null }> }>(`${baseUrl}/api/findings?sort=lastRepro&direction=desc`);
  const oldestRepros = await json<{ findings: Array<{ id: string; latestReproAt: string | null }> }>(`${baseUrl}/api/findings?sort=lastRepro&direction=asc`);
  assert.deepEqual(newestRepros.findings.slice(0, 2).map(({ id }) => id), [created.id, "finding_sort_older"]);
  assert.deepEqual(oldestRepros.findings.slice(0, 2).map(({ id }) => id), ["finding_sort_older", created.id]);
  assert.equal(newestRepros.findings[0].latestReproAt, "2026-03-01");
  assert.equal(newestRepros.findings[0].latestRunnerStatus, "running");
  assert.ok(oldestRepros.findings.findIndex(({ id }) => id === "finding_legacy") > 1, "findings without repros stay last");
  const recentlyUpdated = await json<{ findings: Array<{ id: string }> }>(
    `${baseUrl}/api/findings?q=Updated%20sort%20sample&sort=updatedAt&direction=desc`
  );
  assert.deepEqual(recentlyUpdated.findings.map(({ id }) => id), ["finding_updated_newer", "finding_updated_older"]);
  const filteredPage = await json<{ findings: Array<{ id: string }>; pagination: { total: number } }>(
    `${baseUrl}/api/findings?${new URLSearchParams({
      page: "1",
      severityLevel: "Medium",
      includeTag: "settings",
      lastRepro: "running"
    })}`
  );
  assert.deepEqual(filteredPage.findings.map(({ id }) => id), [created.id]);
  assert.equal(filteredPage.pagination.total, 1);
  await assertSeverityFilters((params) => json(`${baseUrl}/api/findings?${params}`));

  const missingUrlForm = new FormData();
  missingUrlForm.append("metadata", JSON.stringify({
    title: "Missing URL",
    description: validDescription,
    ...validAnalysisMetadata,
    severity: 5,
    reproSteps: ["Open the page"]
  }));
  const missingUrl = await json<{ details: string[] }>(`${baseUrl}/api/findings`, {
    method: "POST",
    body: missingUrlForm
  }, 400);
  assert.deepEqual(missingUrl.details, ["metadata.url is required and must be a non-empty string."]);

  const unassignedProfileForm = new FormData();
  unassignedProfileForm.append("metadata", JSON.stringify({
    title: "Unassigned profile",
    description: validDescription,
    ...validAnalysisMetadata,
    url: `${baseUrl}/settings`,
    severity: 5,
    reproSteps: ["Open Settings"],
    requiresAuth: true
  }));
  const unassignedProfile = await json<{ details: string[] }>(`${baseUrl}/api/findings`, {
    method: "POST",
    body: unassignedProfileForm
  }, 400);
  assert.deepEqual(unassignedProfile.details, [
    "metadata.authProfileId is required when metadata.requiresAuth is true."
  ]);

  const missingProfileForm = new FormData();
  missingProfileForm.append("metadata", JSON.stringify({
    title: "Missing profile",
    description: validDescription,
    ...validAnalysisMetadata,
    url: `${baseUrl}/settings`,
    severity: 5,
    reproSteps: ["Open Settings"],
    requiresAuth: true,
    authProfileId: "auth_missing"
  }));
  const missingProfile = await json<{ error: string }>(`${baseUrl}/api/findings`, {
    method: "POST",
    body: missingProfileForm
  }, 400);
  assert.match(missingProfile.error, /configured authentication profile/);

  const list = await json<{
    findings: Array<{
      id: string;
      analysis: string | null;
      analysisConfidence: FindingAnalysisConfidence | null;
      hasReproScript: boolean;
    }>;
  }>(`${baseUrl}/api/findings`);
  const listedFinding = list.findings.find((finding) => finding.id === created.id);
  assert.equal(listedFinding?.hasReproScript, true);
  assert.equal(listedFinding?.analysis, null);
  assert.equal(listedFinding?.analysisConfidence, null);

  const detail = await json<{
    tags: string[];
    analysis: string | null;
    analysisConfidence: FindingAnalysisConfidence | null;
    requiresAuth: boolean;
    authProfileId: string | null;
  }>(`${baseUrl}/api/findings/${created.id}`);
  assert.deepEqual(detail.tags, ["settings", "needs\"review", "windows\\path"]);
  assert.equal(detail.analysis, validAnalysisMetadata.analysis);
  assert.equal(detail.analysisConfidence, validAnalysisMetadata.analysisConfidence);
  assert.equal(detail.requiresAuth, true);
  assert.equal(detail.authProfileId, authProfile.id);
  await json(`${baseUrl}/api/auth-profiles/${authProfile.id}`, { method: "DELETE" }, 409);
  const assignedProfile = await json<AuthProfile>(`${baseUrl}/api/auth-profiles/${authProfile.id}`);
  assert.equal(assignedProfile.activeFindingCount, 1);
  await json(
    `${baseUrl}/api/auth-profiles/${authProfile.id}`,
    jsonRequest("DELETE", { replacementProfileId: authProfile.id }),
    400
  );
  const replacedProfile = await json<{ deleted: boolean; reassignedFindingCount: number }>(
    `${baseUrl}/api/auth-profiles/${authProfile.id}`,
    jsonRequest("DELETE", { replacementProfileId: replacementProfile.id })
  );
  assert.deepEqual(replacedProfile, { deleted: true, reassignedFindingCount: 1 });
  assert.equal(
    (await json<{ authProfileId: string }>(`${baseUrl}/api/findings/${created.id}`)).authProfileId,
    replacementProfile.id
  );
  assert.equal(
    (await json<AuthProfile>(`${baseUrl}/api/auth-profiles/${replacementProfile.id}`)).activeFindingCount,
    1
  );
  await json(
    `${baseUrl}/api/findings/${created.id}`,
    jsonRequest("PATCH", { authProfileId: replacementProfile.id }),
    400
  );
  await json(
    `${baseUrl}/api/findings/${created.id}`,
    jsonRequest("PATCH", { requiresAuth: true, authProfileId: null }),
    400
  );
  await json(`${baseUrl}/api/findings/${created.id}`, jsonRequest("PATCH", { authProfileId: "auth_missing" }), 400);
  const loggedOut = await json<{ requiresAuth: boolean; authProfileId: string | null }>(
    `${baseUrl}/api/findings/${created.id}`,
    jsonRequest("PATCH", { requiresAuth: false })
  );
  assert.equal(loggedOut.requiresAuth, false);
  assert.equal(loggedOut.authProfileId, null);

  const cancellationDb = new DatabaseSync(path.join(dataDir, "qa.sqlite"));
  cancellationDb.exec(`
    INSERT INTO repro_runs (id, finding_id, started_at, created_artifacts)
    VALUES ('repro_cancel_self_check', '${created.id}', '2026-01-02T00:00:00.000Z', '[]');
    UPDATE findings SET last_repro_run_id = 'repro_cancel_self_check' WHERE id = '${created.id}';
  `);
  cancellationDb.close();
  assert.deepEqual(await json(`${baseUrl}/api/repro-runs/repro_cancel_self_check`, { method: "DELETE" }), { cancelled: true });
  const cancelledRun = await json<ReproRun>(`${baseUrl}/api/repro-runs/repro_cancel_self_check`);
  assert.equal(cancelledRun.outcome, "cancelled");
  assert.equal(cancelledRun.summary, "Stopped by user.");
  assert.ok(cancelledRun.finishedAt);
  assert.deepEqual(await json(`${baseUrl}/api/repro-runs/repro_cancel_self_check`, { method: "DELETE" }), { cancelled: true });

  const startedRepro = await json<{ reproRunId: string }>(`${baseUrl}/api/findings/${created.id}/repro`, { method: "POST" }, 202);
  const markerPath = path.join(dataDir, "artifacts", "runs", startedRepro.reproRunId, "playwright-output", "started.txt");
  let processStarted = false;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      await stat(markerPath);
      processStarted = true;
      break;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  assert.equal(processStarted, true, "the repro process should start before cancellation");
  assert.deepEqual(await json(`${baseUrl}/api/repro-runs/${startedRepro.reproRunId}`, { method: "DELETE" }), { cancelled: true });
  let stoppedRun = await json<ReproRun>(`${baseUrl}/api/repro-runs/${startedRepro.reproRunId}`);
  for (let attempt = 0; attempt < 100 && !stoppedRun.artifacts?.some((artifact) => artifact.kind === "stderr"); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    stoppedRun = await json<ReproRun>(`${baseUrl}/api/repro-runs/${startedRepro.reproRunId}`);
  }
  assert.equal(stoppedRun.outcome, "cancelled");
  assert.ok(stoppedRun.artifacts?.some((artifact) => artifact.kind === "stderr"), "the cancelled process should exit and record its signal");

  const findingBeforeFix = await json<{
    status: string;
    reproValidationStatus: string;
    activeReproScriptArtifactId: string | null;
    lastReproRunId: string | null;
    artifacts: Array<{ id: string; kind: string }>;
  }>(`${baseUrl}/api/findings/${created.id}`);
  const canonicalScriptArtifactId = findingBeforeFix.activeReproScriptArtifactId;
  assert.ok(canonicalScriptArtifactId);
  assert.ok(findingBeforeFix.artifacts.some((artifact) => artifact.id === canonicalScriptArtifactId));
  const driftDb = new DatabaseSync(path.join(dataDir, "qa.sqlite"));
  const insertDriftRun = driftDb.prepare(`INSERT INTO repro_runs
    (id, finding_id, started_at, finished_at, outcome, summary, error, created_artifacts, repro_script_artifact_id)
    VALUES (?, ?, ?, ?, 'inconclusive', 'Could not verify the settled state.', 'Timed out waiting for locator.', '[]', ?)`);
  insertDriftRun.run("repro_drift_1", created.id, "2099-07-30T12:00:00.000Z", "2099-07-30T12:00:10.000Z", canonicalScriptArtifactId);
  insertDriftRun.run("repro_drift_2", created.id, "2099-07-30T12:01:00.000Z", "2099-07-30T12:01:10.000Z", canonicalScriptArtifactId);
  driftDb.close();
  const pausedRepro = await json<{ error: string }>(
    `${baseUrl}/api/findings/${created.id}/repro`,
    { method: "POST" },
    409
  );
  assert.match(pausedRepro.error, /paused after two consecutive identical inconclusive results/);

  const failedReplacement = await json<{
    reproRunId: string;
    candidateReproScriptArtifactId: string;
    expectedOutcome: string;
  }>(
    `${baseUrl}/api/findings/${created.id}/repro-script`,
    jsonRequest("POST", {
      reproScript: {
        filename: "failed-replacement.spec.ts",
        dataBase64: Buffer.from(replacementScript()).toString("base64")
      }
    }),
    202
  );
  assert.equal(failedReplacement.expectedOutcome, "reproduced");
  const failedReplacementDetail = await waitForReplacement(baseUrl, created.id, "rejected");
  assert.equal(failedReplacementDetail.activeReproScriptArtifactId, canonicalScriptArtifactId);
  assert.equal(failedReplacementDetail.lastReproRunId, findingBeforeFix.lastReproRunId);
  assert.equal(failedReplacementDetail.latestReproRun?.id, findingBeforeFix.lastReproRunId);
  assert.equal(failedReplacementDetail.reproValidationStatus, findingBeforeFix.reproValidationStatus);
  const failedReplacementRuns = failedReplacementDetail.reproRuns.filter((run) =>
    run.validationPurpose === "replacement" &&
    run.reproScriptArtifactId === failedReplacement.candidateReproScriptArtifactId
  );
  assert.equal(failedReplacementRuns.length, 1);
  assert.deepEqual(failedReplacementRuns.map((run) => run.platformRetry), [0]);

  const linkedFix = await json<{ reproRunId: string; status: string }>(
    `${baseUrl}/api/findings/${created.id}/fix-verifications`,
    jsonRequest("POST", {
      pullRequestUrl: "https://github.com/SynclyUS/bugspray/pull/122",
      commitSha: "1123456789abcdef0123456789abcdef01234567"
    }),
    202
  );
  assert.equal(linkedFix.status, "not_run");
  const linkedFixRun = await json<ReproRun>(`${baseUrl}/api/repro-runs/${linkedFix.reproRunId}`);
  assert.equal(linkedFixRun.outcome, "not_run");
  assert.ok(linkedFixRun.finishedAt);
  assert.equal(linkedFixRun.summary, "PR submitted without verification.");
  assert.equal(linkedFixRun.verificationPullRequestUrl, "https://github.com/SynclyUS/bugspray/pull/122");
  assert.equal(linkedFixRun.verificationCommitSha, "1123456789abcdef0123456789abcdef01234567");
  assert.equal(linkedFixRun.verificationTargetUrl, null);
  assert.deepEqual(linkedFixRun.artifacts, []);
  const findingAfterLink = await json<{
    status: string;
    lastReproRunId: string | null;
    latestReproRun: { id: string } | null;
  }>(
    `${baseUrl}/api/findings/${created.id}`
  );
  assert.equal(findingAfterLink.status, findingBeforeFix.status);
  assert.equal(findingAfterLink.lastReproRunId, failedReplacementDetail.lastReproRunId);
  assert.equal(findingAfterLink.latestReproRun?.id, failedReplacementDetail.lastReproRunId);

  const canonicalFix = await json<{ reproRunId: string; status: string }>(
    `${baseUrl}/api/findings/${created.id}/fix-verifications`,
    jsonRequest("POST", {
      pullRequestUrl: "https://github.com/SynclyUS/bugspray/pull/124",
      commitSha: "2123456789abcdef0123456789abcdef01234567",
      targetUrl: baseUrl
    }),
    202
  );
  assert.equal(canonicalFix.status, "queued");
  const canonicalFixRun = await json<ReproRun>(`${baseUrl}/api/repro-runs/${canonicalFix.reproRunId}`);
  assert.equal(canonicalFixRun.reproScriptArtifactId, canonicalScriptArtifactId);
  assert.deepEqual(await json(`${baseUrl}/api/repro-runs/${canonicalFix.reproRunId}`, { method: "DELETE" }), { cancelled: true });

  const fixScript = `import { expect, test } from "@playwright/test";
import { writeFileSync } from "node:fs";

test("verify proposed fix", async ({ page }) => {
  let healthyVisible = false;
  const bug = page.getByText("Bug");
  const healthy = page.getByText("ok");
  await test.step("Repro 1", async () => {
    await page.goto(new URL("/api/health", process.env.APP_BASE_URL).href);
    const terminal = bug.or(healthy).first();
    await expect(terminal).toBeVisible();
    healthyVisible = await healthy.isVisible();
  });
  await test.step("Repro 2", async () => {
    const terminal = bug.or(healthy).first();
    await terminal.scrollIntoViewIfNeeded();
    await expect(terminal).toBeInViewport({ ratio: 1 });
    const bugVisible = false;
    if (bugVisible) {
      writeFileSync(process.env.QA_REPRO_RESULT_PATH!, JSON.stringify({ outcome: "reproduced" }));
    } else if (healthyVisible) {
      writeFileSync(process.env.QA_REPRO_RESULT_PATH!, JSON.stringify({
        outcome: "not_reproduced",
        summary: "The proposed fix passed."
      }));
    }
  });
});
`;
  const submittedFix = await json<{ reproRunId: string; status: string }>(
    `${baseUrl}/api/findings/${created.id}/fix-verifications`,
    jsonRequest("POST", {
      pullRequestUrl: "https://github.com/SynclyUS/bugspray/pull/123",
      commitSha: "0123456789abcdef0123456789abcdef01234567",
      targetUrl: baseUrl,
      reproScript: {
        filename: "fix-verification.spec.ts",
        dataBase64: Buffer.from(fixScript).toString("base64")
      }
    }),
    202
  );
  assert.equal(submittedFix.status, "queued");
  let completedFix = await json<ReproRun>(`${baseUrl}/api/repro-runs/${submittedFix.reproRunId}`);
  for (let attempt = 0; attempt < 200 && !completedFix.finishedAt; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    completedFix = await json<ReproRun>(`${baseUrl}/api/repro-runs/${submittedFix.reproRunId}`);
  }
  assert.equal(completedFix.outcome, "not_reproduced");
  assert.equal(completedFix.verificationPullRequestUrl, "https://github.com/SynclyUS/bugspray/pull/123");
  assert.equal(completedFix.verificationCommitSha, "0123456789abcdef0123456789abcdef01234567");
  assert.equal(completedFix.verificationTargetUrl, baseUrl);
  assert.ok(completedFix.artifacts?.some((artifact) => artifact.kind === "video" && artifact.sizeBytes > 0));
  assert.ok(completedFix.artifacts?.some((artifact) => artifact.kind === "repro_script" && artifact.findingId === null));
  assert.ok(completedFix.artifacts?.some((artifact) => artifact.kind === "repro_step_timing"));
  assert.deepEqual(completedFix.reproStepTimings?.map(({ index }) => index), [1, 2]);
  assert.equal((await json<{ status: string }>(`${baseUrl}/api/findings/${created.id}`)).status, "fixed");
  await waitForLinearStatus("state-completed");
  await json(`${baseUrl}/api/findings/${created.id}`, jsonRequest("PATCH", { status: findingBeforeFix.status }));

  const reproducedReplacement = await json<{
    candidateReproScriptArtifactId: string;
    expectedOutcome: string;
  }>(
    `${baseUrl}/api/findings/${created.id}/repro-script`,
    jsonRequest("POST", {
      reproScript: {
        filename: "reproduced-replacement.spec.ts",
        dataBase64: Buffer.from(replacementScript("reproduced")).toString("base64")
      }
    }),
    202
  );
  assert.equal(reproducedReplacement.expectedOutcome, "reproduced");
  const reproducedReplacementDetail = await waitForReplacement(baseUrl, created.id, "passed");
  assert.equal(
    reproducedReplacementDetail.activeReproScriptArtifactId,
    reproducedReplacement.candidateReproScriptArtifactId
  );
  assert.equal(reproducedReplacementDetail.reproRuns.filter((run) =>
    run.validationPurpose === "replacement" &&
    run.reproScriptArtifactId === reproducedReplacement.candidateReproScriptArtifactId
  ).length, 2);
  assert.equal(reproducedReplacementDetail.lastReproRunId, reproducedReplacementDetail.latestReproReplacementRun?.id);
  assert.equal(reproducedReplacementDetail.status, findingBeforeFix.status);
  await json(`${baseUrl}/api/findings/${created.id}`, jsonRequest("PATCH", { status: "in_progress" }));
  const reproducedRun = await json<{ reproRunId: string }>(
    `${baseUrl}/api/findings/${created.id}/repro`,
    { method: "POST" },
    202
  );
  let completedReproducedRun = await json<ReproRun>(`${baseUrl}/api/repro-runs/${reproducedRun.reproRunId}`);
  for (let attempt = 0; attempt < 200 && !completedReproducedRun.finishedAt; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    completedReproducedRun = await json<ReproRun>(`${baseUrl}/api/repro-runs/${reproducedRun.reproRunId}`);
  }
  assert.equal(completedReproducedRun.outcome, "reproduced");
  assert.equal((await json<{ status: string }>(`${baseUrl}/api/findings/${created.id}`)).status, "in_progress");
  const regressionGithubDb = new DatabaseSync(path.join(dataDir, "qa.sqlite"));
  regressionGithubDb.prepare("UPDATE settings SET github_installation_id = 123 WHERE id = 1").run();
  regressionGithubDb.close();
  const verifiedRemediation = await json<{ reproRunId: string }>(
    `${baseUrl}/api/findings/${created.id}/fix-verifications`,
    jsonRequest("POST", {
      pullRequestUrl: "https://github.com/SynclyUS/bugspray/pull/125",
      commitSha: "3123456789abcdef0123456789abcdef01234567",
      targetUrl: baseUrl,
      reproScript: {
        filename: "verified-remediation.spec.ts",
        dataBase64: Buffer.from(fixScript).toString("base64")
      }
    }),
    202
  );
  let completedRemediation = await json<ReproRun>(`${baseUrl}/api/repro-runs/${verifiedRemediation.reproRunId}`);
  for (let attempt = 0; attempt < 200 && !completedRemediation.finishedAt; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    completedRemediation = await json<ReproRun>(`${baseUrl}/api/repro-runs/${verifiedRemediation.reproRunId}`);
  }
  assert.equal(completedRemediation.outcome, "not_reproduced");
  assert.equal((await json<{ status: string }>(`${baseUrl}/api/findings/${created.id}`)).status, "fixed");
  const slackRequestsBeforeRegression = slackRequests.length;
  const regressionNotifications = () => slackRequests.slice(slackRequestsBeforeRegression).filter(({ pathname, body }) =>
    pathname === "/files.completeUploadExternal" && /Bugspray regression detected/i.test(String(body.initial_comment))
  );
  const postVerificationRepro = await json<{ reproRunId: string }>(
    `${baseUrl}/api/findings/${created.id}/repro`,
    { method: "POST" },
    202
  );
  let completedPostVerificationRepro = await json<ReproRun>(`${baseUrl}/api/repro-runs/${postVerificationRepro.reproRunId}`);
  for (let attempt = 0; attempt < 200 && !completedPostVerificationRepro.finishedAt; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    completedPostVerificationRepro = await json<ReproRun>(`${baseUrl}/api/repro-runs/${postVerificationRepro.reproRunId}`);
  }
  assert.equal(completedPostVerificationRepro.outcome, "reproduced");
  assert.equal(
    (await json<{ status: string }>(`${baseUrl}/api/findings/${created.id}`)).status,
    "fixed",
    "a canonical repro does not reopen a fix whose pull request is still open"
  );
  assert.equal(regressionNotifications().length, 0);
  regressionPullRequestAvailable = false;
  const unavailableRegressionRepro = await json<{ reproRunId: string }>(
    `${baseUrl}/api/findings/${created.id}/repro`,
    { method: "POST" },
    202
  );
  let completedUnavailableRegression = await json<ReproRun>(
    `${baseUrl}/api/repro-runs/${unavailableRegressionRepro.reproRunId}`
  );
  for (let attempt = 0; attempt < 200 && !completedUnavailableRegression.finishedAt; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    completedUnavailableRegression = await json<ReproRun>(
      `${baseUrl}/api/repro-runs/${unavailableRegressionRepro.reproRunId}`
    );
  }
  assert.equal(completedUnavailableRegression.outcome, "reproduced");
  assert.equal(
    (await json<{ status: string }>(`${baseUrl}/api/findings/${created.id}`)).status,
    "fixed",
    "an unavailable merge check does not reopen a verified fix"
  );
  assert.equal(regressionNotifications().length, 0);
  regressionPullRequestAvailable = true;
  regressionPullRequestMerged = true;
  const linearStatusUpdatesBeforeRegression = linearRequests.filter(({ body }) =>
    String(body.query).includes("BugsprayUpdateIssueStatus")
  ).length;
  const mergedRegressionRepro = await json<{ reproRunId: string }>(
    `${baseUrl}/api/findings/${created.id}/repro`,
    { method: "POST" },
    202
  );
  let completedMergedRegression = await json<ReproRun>(
    `${baseUrl}/api/repro-runs/${mergedRegressionRepro.reproRunId}`
  );
  for (let attempt = 0; attempt < 200 && !completedMergedRegression.finishedAt; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    completedMergedRegression = await json<ReproRun>(
      `${baseUrl}/api/repro-runs/${mergedRegressionRepro.reproRunId}`
    );
  }
  assert.equal(completedMergedRegression.outcome, "reproduced");
  assert.equal(
    (await json<{ status: string }>(`${baseUrl}/api/findings/${created.id}`)).status,
    "in_progress",
    "a canonical repro reopens a verified fix after its pull request merges"
  );
  for (let attempt = 0; attempt < 50 && linearRequests.filter(({ body }) =>
    String(body.query).includes("BugsprayUpdateIssueStatus")
  ).length < linearStatusUpdatesBeforeRegression + 1; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(linearRequests.filter(({ body }) =>
    String(body.query).includes("BugsprayUpdateIssueStatus")
  ).length, linearStatusUpdatesBeforeRegression + 1, "automatic lifecycle changes sync through the durable queue");
  assert.equal(linearRequests.filter(({ body }) =>
    String(body.query).includes("BugsprayUpdateIssueStatus")
  ).at(-1)?.body.variables?.input?.stateId, "state-started");
  for (let attempt = 0; attempt < 100 && regressionNotifications().length === 0; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const [regressionNotification] = regressionNotifications();
  assert.equal(regressionNotifications().length, 1);
  assert.match(String(regressionNotification?.body.initial_comment), /Bugspray regression detected/i);
  assert.match(String(regressionNotification?.body.initial_comment), new RegExp(`findings/${created.publicNumber}`));

  const oppositeOutcomeReplacement = await json<{
    candidateReproScriptArtifactId: string;
    expectedOutcome: string;
  }>(
    `${baseUrl}/api/findings/${created.id}/repro-script`,
    jsonRequest("POST", {
      reproScript: {
        filename: "opposite-outcome-replacement.spec.ts",
        dataBase64: Buffer.from(replacementScript("not_reproduced")).toString("base64")
      }
    }),
    202
  );
  assert.equal(oppositeOutcomeReplacement.expectedOutcome, "reproduced");
  const oppositeOutcomeReplacementDetail = await waitForReplacement(baseUrl, created.id, "passed");
  assert.equal(
    oppositeOutcomeReplacementDetail.activeReproScriptArtifactId,
    oppositeOutcomeReplacement.candidateReproScriptArtifactId
  );
  assert.equal(oppositeOutcomeReplacementDetail.reproRuns.filter((run) =>
    run.validationPurpose === "replacement" &&
    run.reproScriptArtifactId === oppositeOutcomeReplacement.candidateReproScriptArtifactId
  ).length, 2);
  assert.equal(oppositeOutcomeReplacementDetail.status, "in_progress");

  await json(`${baseUrl}/api/findings/${created.id}`, jsonRequest("PATCH", { status: "fixed" }));
  const fixedReplacement = await json<{
    candidateReproScriptArtifactId: string;
    expectedOutcome: string;
  }>(
    `${baseUrl}/api/findings/${created.id}/repro-script`,
    jsonRequest("POST", {
      reproScript: {
        filename: "fixed-replacement.spec.ts",
        dataBase64: Buffer.from(replacementScript("not_reproduced")).toString("base64")
      }
    }),
    202
  );
  assert.equal(fixedReplacement.expectedOutcome, "not_reproduced");
  const fixedReplacementDetail = await waitForReplacement(baseUrl, created.id, "passed");
  assert.equal(fixedReplacementDetail.activeReproScriptArtifactId, fixedReplacement.candidateReproScriptArtifactId);
  assert.equal(fixedReplacementDetail.status, "fixed");

  await json(`${baseUrl}/api/findings/${created.id}`, jsonRequest("PATCH", { status: "in_progress" }));
  const repeatedPasses: ReproRun[] = [];
  for (let run = 0; run < 3; run += 1) {
    const started = await json<{ reproRunId: string }>(
      `${baseUrl}/api/findings/${created.id}/repro`,
      { method: "POST" },
      202
    );
    let completed = await json<ReproRun>(`${baseUrl}/api/repro-runs/${started.reproRunId}`);
    for (let attempt = 0; attempt < 200 && !completed.finishedAt; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      completed = await json<ReproRun>(`${baseUrl}/api/repro-runs/${started.reproRunId}`);
    }
    repeatedPasses.push(completed);
  }
  assert.equal(repeatedPasses[0].outcome, "not_reproduced");
  assert.ok(repeatedPasses[0].artifacts?.some((artifact) => artifact.kind === "video"));
  assert.ok(repeatedPasses[0].artifacts?.some((artifact) => artifact.kind === "screenshot"));
  assert.equal(repeatedPasses[1].outcome, "not_reproduced");
  assert.equal(repeatedPasses[1].artifacts?.some((artifact) => artifact.kind === "video"), false);
  assert.equal(repeatedPasses[1].artifacts?.some((artifact) => artifact.kind === "screenshot"), false);
  assert.equal(repeatedPasses[2].outcome, "not_reproduced");
  assert.equal(repeatedPasses[2].artifacts?.some((artifact) => artifact.kind === "video"), false);
  assert.equal(repeatedPasses[2].artifacts?.some((artifact) => artifact.kind === "screenshot"), false);
  assert.equal((await json<{ status: string }>(`${baseUrl}/api/findings/${created.id}`)).status, "fixed");
  await waitForLinearStatus("state-completed");

  const videoForm = new FormData();
  videoForm.append("metadata", JSON.stringify({
    title: "Video download API smoke",
    description: validDescription,
    ...validAnalysisMetadata,
    url: `${baseUrl}/video`,
    severity: 5,
    agentName: "api-self-check",
    reproSteps: ["Upload a WebM video"]
  }));
  videoForm.append("video", new Blob(["webm source"], { type: "video/webm" }), "capture.webm");
  const videoFinding = await json<{ id: string; publicNumber: number }>(
    `${baseUrl}/api/findings`,
    { method: "POST", body: videoForm },
    201
  );
  const uploadTicket = slackRequests.find(({ pathname, body }) =>
    pathname === "/files.getUploadURLExternal" && body.filename === "capture.webm"
  );
  const videoUpload = slackRequests.find(({ pathname, body }) =>
    pathname === "/upload/v1/video" && body.content === "webm source"
  );
  const completedUpload = slackRequests.find(({ pathname, body }) =>
    pathname === "/files.completeUploadExternal" &&
    String(body.initial_comment).includes(`findings/${videoFinding.publicNumber}`)
  );
  assert.deepEqual(uploadTicket?.body, { filename: "capture.webm", length: "11" });
  assert.equal(videoUpload?.body.content, "webm source");
  assert.deepEqual(completedUpload?.body.files, [{ id: "FVIDEO" }]);
  assert.equal(completedUpload?.body.channel_id, "CBUGS");
  assert.match(
    String(completedUpload?.body.initial_comment),
    new RegExp(`${baseUrl}/findings/${videoFinding.publicNumber}`)
  );
  assert.doesNotMatch(String(completedUpload?.body.initial_comment), /Agent:/);
  failSlackUploads = true;
  await postFindingToSlack(
    `http://127.0.0.1:${slackPort}`,
    "xoxb-test-token",
    "CBUGS",
    { title: "Fallback finding", severity: 5, url: null },
    `${baseUrl}/findings/fallback`,
    { filename: "fallback.webm", sizeBytes: 1, mimeType: "video/webm", body: () => new Blob(["x"]) }
  );
  assert.match(String(slackRequests.at(-1)?.body.text), /findings\/fallback/);
  failSlackUploads = false;
  const videoDetail = await json<{ artifacts: Array<{ kind: string; filename: string; mimeType: string; storagePath: string; url: string }> }>(
    `${baseUrl}/api/findings/${videoFinding.id}`
  );
  assert.deepEqual(videoDetail.artifacts.map(({ kind }) => kind), ["video", "download_video"]);
  const playbackVideo = videoDetail.artifacts.find(({ kind }) => kind === "video");
  const downloadVideo = videoDetail.artifacts.find(({ kind }) => kind === "download_video");
  assert.equal(playbackVideo?.filename, "capture.webm");
  assert.equal(downloadVideo?.filename, "capture.mp4");
  assert.equal(downloadVideo?.mimeType, "video/mp4");
  assert.equal((await stat(path.resolve(rootDir, downloadVideo!.storagePath))).size, 11);
  const downloadResponse = await fetch(`${baseUrl}${downloadVideo?.url}?download=1`);
  const downloadedVideo = await downloadResponse.text();
  assert.equal(downloadResponse.status, 200, downloadedVideo);
  assert.match(downloadResponse.headers.get("content-type") || "", /^video\/mp4/);
  assert.match(downloadResponse.headers.get("content-disposition") || "", /attachment; filename="capture\.mp4"/);
  assert.equal(downloadedVideo, "webm source");
  const ffmpegArgs = await readFile(ffmpegArgsPath, "utf8");
  assert.match(ffmpegArgs, /libx264/);
  assert.doesNotMatch(ffmpegArgs, /libvpx|mpdecimate/);

  failSlackPosts = true;
  const failedSlackForm = new FormData();
  failedSlackForm.append("metadata", JSON.stringify({
    title: "Slack failure does not reject ingestion",
    description: validDescription,
    ...validAnalysisMetadata,
    url: `${baseUrl}/settings`,
    severity: 5,
    reproSteps: ["Upload a screenshot"]
  }));
  failedSlackForm.append("screenshot", new Blob(["png"], { type: "image/png" }), "failure.png");
  await json(`${baseUrl}/api/findings`, { method: "POST", body: failedSlackForm }, 201);

  for (const query of ["needs\"review", "windows\\path", "#settings"]) {
    const result = await json<{ findings: Array<{ id: string }> }>(
      `${baseUrl}/api/findings?${new URLSearchParams({ q: query })}`
    );
    assert.equal(result.findings.some((finding) => finding.id === created.id), true);
  }

  const updated = await json<{ tags: string[] }>(`${baseUrl}/api/findings/${created.id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tags: [" updated "] })
  });
  assert.deepEqual(updated.tags, ["updated"]);

  const statusActivityCount = (await json<FindingDetail>(`${baseUrl}/api/findings/${created.id}`)).activity
    .filter(({ kind }) => kind === "status_changed").length;
  const inProgress = await json<{ id: string; status: string }>(
    `${baseUrl}/api/findings/${created.publicNumber}`,
    jsonRequest("PATCH", { status: "in_progress" })
  );
  assert.equal(inProgress.id, created.id);
  assert.equal(inProgress.status, "in_progress");
  const statusActivity = (await json<FindingDetail>(`${baseUrl}/api/findings/${created.id}`)).activity
    .filter(({ kind }) => kind === "status_changed");
  assert.equal(statusActivity.length, statusActivityCount + 1);
  assert.equal(statusActivity[0].fromValue, "fixed");
  assert.equal(statusActivity[0].toValue, "in_progress");
  assert.equal(statusActivity[0].actorName, "Local user");
  await json(`${baseUrl}/api/findings/${created.id}`, jsonRequest("PATCH", { status: "in_progress" }));
  assert.equal(
    (await json<FindingDetail>(`${baseUrl}/api/findings/${created.id}`)).activity
      .filter(({ kind }) => kind === "status_changed").length,
    statusActivityCount + 1,
    "a no-op status update does not create duplicate activity"
  );
  const numericMutationDb = new DatabaseSync(path.join(dataDir, "qa.sqlite"));
  assert.equal(numericMutationDb.prepare("SELECT status FROM findings WHERE id = ?").get(created.id)?.status, "in_progress");
  numericMutationDb.close();

  const dismissedWithoutFeedback = await json<{ status: string; falsePositiveFeedback: string | null }>(`${baseUrl}/api/findings/${created.id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ status: "dismissed" })
  });
  assert.equal(dismissedWithoutFeedback.status, "dismissed");
  assert.equal(dismissedWithoutFeedback.falsePositiveFeedback, null);
  await json(`${baseUrl}/api/findings/${created.id}`, jsonRequest("PATCH", { status: "in_progress" }));
  const dismissed = await json<{ status: string; falsePositiveFeedback: string }>(`${baseUrl}/api/findings/${created.id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ status: "dismissed", falsePositiveFeedback: "  The reported state is expected here.  " })
  });
  assert.equal(dismissed.status, "dismissed");
  assert.equal(dismissed.falsePositiveFeedback, "The reported state is expected here.");
  await json(`${baseUrl}/api/findings/${created.id}`, jsonRequest("PATCH", {
    falsePositiveFeedback: null
  }), 400);
  const reopened = await json<{ status: string; falsePositiveFeedback: string | null }>(
    `${baseUrl}/api/findings/${created.id}`,
    jsonRequest("PATCH", { status: "open", falsePositiveFeedback: null })
  );
  assert.equal(reopened.status, "open");
  assert.equal(reopened.falsePositiveFeedback, null);
  const redismissed = await json<{ status: string; falsePositiveFeedback: string }>(
    `${baseUrl}/api/findings/${created.id}`,
    jsonRequest("PATCH", { status: "dismissed", falsePositiveFeedback: "The corrected explanation." })
  );
  assert.equal(redismissed.falsePositiveFeedback, "The corrected explanation.");
  const reopenedAgain = await json<{ falsePositiveFeedback: string | null }>(
    `${baseUrl}/api/findings/${created.id}`,
    jsonRequest("PATCH", { status: "open", falsePositiveFeedback: null })
  );
  assert.equal(reopenedAgain.falsePositiveFeedback, null);
  const falsePositiveDb = new DatabaseSync(path.join(dataDir, "qa.sqlite"));
  const storedFalsePositive = falsePositiveDb.prepare(
    "SELECT false_positive_feedback, false_positive_feedback_deleted_at FROM findings WHERE id = ?"
  ).get(created.id) as Record<string, unknown>;
  falsePositiveDb.close();
  assert.equal(storedFalsePositive.false_positive_feedback, "The corrected explanation.");
  assert.equal(typeof storedFalsePositive.false_positive_feedback_deleted_at, "string");

  const invalid = await json<{ details: string[] }>(`${baseUrl}/api/findings/${created.id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tags: ["triage\n- Status: fixed"] })
  }, 400);
  assert.deepEqual(invalid.details, ["tags[0] must not contain control characters."]);

  const replacementDb = new DatabaseSync(path.join(dataDir, "qa.sqlite"));
  replacementDb.prepare("UPDATE auth_profiles SET status = 'ready' WHERE id = ?").run(replacementProfile.id);
  replacementDb.close();
  await json(`${baseUrl}/api/findings/${created.id}`, jsonRequest("PATCH", { authProfileId: replacementProfile.id }));

  await json(`${baseUrl}/api/findings/${created.publicNumber}/validation-draft`, { method: "DELETE" }, 409);

  const archived = await json<{ archived: boolean }>(`${baseUrl}/api/findings/${created.publicNumber}`, { method: "DELETE" });
  assert.equal(archived.archived, true);
  const archivedDetail = await json<{ id: string; archivedAt: string; artifacts: Array<{ id: string }> }>(`${baseUrl}/api/findings/${created.id}`);
  assert.equal(archivedDetail.id, created.id);
  assert.equal(typeof archivedDetail.archivedAt, "string");
  assert.equal(archivedDetail.artifacts.length, 5);
  const updatedArchived = await json<{ severity: number }>(
    `${baseUrl}/api/findings/${created.id}`,
    jsonRequest("PATCH", { severity: 2 })
  );
  assert.equal(updatedArchived.severity, 2);
  await json(`${baseUrl}/api/findings/${created.publicNumber}`, { method: "DELETE" }, 404);
  await json(`${baseUrl}/api/auth-profiles/${replacementProfile.id}`, { method: "DELETE" });
  const afterArchive = await json<{ findings: Array<{ id: string }> }>(`${baseUrl}/api/findings`);
  assert.equal(afterArchive.findings.some((finding) => finding.id === created.id), false);
  const archiveDb = new DatabaseSync(path.join(dataDir, "qa.sqlite"));
  const archivedRow = archiveDb.prepare("SELECT archived_at, requires_auth, auth_profile_id FROM findings WHERE id = ?").get(created.id) as Record<string, unknown>;
  const archivedArtifactCount = archiveDb.prepare("SELECT COUNT(*) AS count FROM artifacts WHERE finding_id = ?").get(created.id) as Record<string, unknown>;
  archiveDb.close();
  assert.equal(typeof archivedRow.archived_at, "string");
  assert.equal(archivedRow.requires_auth, 1);
  assert.equal(archivedRow.auth_profile_id, null);
  assert.equal(archivedArtifactCount.count, 5);

  const disconnectedSlack = await json<Settings>(`${baseUrl}/api/integrations/slack`, { method: "DELETE" });
  assert.equal(disconnectedSlack.slackConnected, false);
  assert.equal(disconnectedSlack.slackTeamName, "");
  assert.equal(disconnectedSlack.slackChannelId, null);
  assert.equal(disconnectedSlack.slackChannelName, "");
  const slackDb = new DatabaseSync(path.join(dataDir, "qa.sqlite"));
  const disconnectedToken = slackDb.prepare("SELECT slack_access_token FROM settings WHERE id = 1").get();
  slackDb.close();
  assert.equal(disconnectedToken?.slack_access_token, null);

  // Repair a legacy platform-error draft atomically with revised ordered steps.
  const repairForm = new FormData();
  repairForm.set("metadata", JSON.stringify({
    title: "Local legacy replay repair",
    description: validDescription,
    ...validAnalysisMetadata,
    url: `${baseUrl}/settings`,
    severity: 5,
    reproSteps: ["Old combined step"],
    notifySlack: false
  }));
  const localRepairDraft = await json<{ id: string }>(`${baseUrl}/api/findings`, { method: "POST", body: repairForm }, 201);
  const localRepairDb = new DatabaseSync(path.join(dataDir, "qa.sqlite"));
  localRepairDb.prepare("UPDATE findings SET repro_validation_status = 'platform_error', status = 'needs_review', active_repro_script_artifact_id = NULL WHERE id = ?")
    .run(localRepairDraft.id);
  const localRepairSteps = ["Open Settings", "Observe the disabled control"];
  const localRepairInput = {
    reproSteps: localRepairSteps,
    reproScript: { filename: "repaired.spec.ts", dataBase64: Buffer.from(replacementScript("reproduced")).toString("base64") }
  };
  const localRepairUrl = `${baseUrl}/api/findings/${localRepairDraft.id}/repro-validation`;
  for (const rejectedRepair of [
    { reproSteps: localRepairSteps },
    { ...localRepairInput, reproSteps: [] },
    { ...localRepairInput, reproSteps: ["Only one marker"] }
  ]) {
    await json(localRepairUrl, jsonRequest("POST", rejectedRepair), 400);
    const row = localRepairDb.prepare("SELECT repro_steps, repro_validation_status FROM findings WHERE id = ?").get(localRepairDraft.id)!;
    assert.equal(row.repro_validation_status, "platform_error");
    assert.deepEqual(JSON.parse(String(row.repro_steps)), ["Old combined step"]);
  }
  const repairArtifactsBeforeFailure = localRepairDb.prepare("SELECT COUNT(*) AS count FROM artifacts WHERE finding_id = ?").get(localRepairDraft.id)?.count;
  localRepairDb.exec(`CREATE TABLE failed_repair_fixture (finding_id TEXT PRIMARY KEY);
    CREATE TRIGGER fail_local_repair BEFORE INSERT ON repro_runs
    WHEN EXISTS (SELECT 1 FROM failed_repair_fixture WHERE finding_id = NEW.finding_id)
    BEGIN SELECT RAISE(ABORT, 'Injected repair persistence failure'); END;`);
  localRepairDb.prepare("INSERT INTO failed_repair_fixture VALUES (?)").run(localRepairDraft.id);
  await json(localRepairUrl, jsonRequest("POST", localRepairInput), 500);
  const rejectedRepairRow = localRepairDb.prepare("SELECT repro_steps, repro_validation_status FROM findings WHERE id = ?").get(localRepairDraft.id)!;
  assert.equal(rejectedRepairRow.repro_validation_status, "platform_error");
  assert.deepEqual(JSON.parse(String(rejectedRepairRow.repro_steps)), ["Old combined step"]);
  assert.equal(localRepairDb.prepare("SELECT COUNT(*) AS count FROM artifacts WHERE finding_id = ?").get(localRepairDraft.id)?.count, repairArtifactsBeforeFailure);
  localRepairDb.exec("DROP TRIGGER fail_local_repair; DROP TABLE failed_repair_fixture;");
  const localRepairResult = await json<{ reproRunId: string; validationAttempt: number }>(localRepairUrl, jsonRequest("POST", localRepairInput), 202);
  assert.equal(localRepairResult.validationAttempt, 1);
  assert.deepEqual(JSON.parse(String(localRepairDb.prepare("SELECT repro_steps FROM findings WHERE id = ?").get(localRepairDraft.id)?.repro_steps)), localRepairSteps);
  let localRepairStatus = await json<FindingDetail>(`${baseUrl}/api/findings/${localRepairDraft.id}`);
  for (let attempt = 0; attempt < 200 && localRepairStatus.reproValidationStatus === "pending"; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    localRepairStatus = await json<FindingDetail>(`${baseUrl}/api/findings/${localRepairDraft.id}`);
  }
  assert.equal(localRepairStatus.reproValidationStatus, "passed");
  assert.equal(localRepairStatus.notifySlack, false);
  assert.equal(localRepairDb.prepare("SELECT COUNT(*) AS count FROM repro_runs WHERE finding_id = ? AND outcome = 'reproduced'").get(localRepairDraft.id)?.count, 2);
  await json(localRepairUrl, jsonRequest("POST", localRepairInput), 409);
  localRepairDb.close();
  console.log("api self-check passed");
} finally {
  if (server.exitCode === null && server.signalCode === null) {
    server.kill();
    await once(server, "exit");
  }
  await new Promise<void>((resolve, reject) => githubServer.close((error) => error ? reject(error) : resolve()));
  await new Promise<void>((resolve, reject) => slackServer.close((error) => error ? reject(error) : resolve()));
  await new Promise<void>((resolve, reject) => linearServer.close((error) => error ? reject(error) : resolve()));
  await rm(dataDir, { recursive: true, force: true });
}

function linearAssignmentGate(assigneeId: string) {
  let markStarted!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  const releasePromise = new Promise<void>((resolve) => { release = resolve; });
  return {
    gate: { assigneeId, started: markStarted, release: releasePromise },
    release,
    started
  };
}

function replacementScript(outcome?: "reproduced" | "not_reproduced") {
  const writeResult = outcome
    ? `writeFileSync(resultPath, JSON.stringify({ outcome: ${JSON.stringify(outcome)}, summary: "Replacement settled." }));`
    : "void resultPath;";
  return `import { expect, test } from "@playwright/test";
import { writeFileSync } from "node:fs";

type Outcome = "reproduced" | "not_reproduced";
const resultPath = process.env.QA_REPRO_RESULT_PATH!;
const supportedOutcomes: Outcome[] = ["reproduced", "not_reproduced"];
void supportedOutcomes;

test("replacement validation", async ({ page }, testInfo) => {
  const bug = page.getByText("Bug");
  const healthy = page.getByText("Healthy");
  await test.step("Repro 1", async () => {
    await page.setContent("<main data-testid='settled'>${outcome === "not_reproduced" ? "Healthy" : "Bug"}</main>");
  });
  await test.step("Repro 2", async () => {
    const terminal = bug.or(healthy).first();
    await expect(terminal).toBeVisible();
    await terminal.scrollIntoViewIfNeeded();
    await expect(terminal).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: testInfo.outputPath("final-state.png") });
    ${writeResult}
  });
});
`;
}

// Repro completion queues provider synchronization; the provider callback follows it.
async function waitForLinearStatus(expected: string) {
  const latest = () => linearRequests.filter(({ body }) =>
    String(body.query).includes("BugsprayUpdateIssueStatus")
  ).at(-1)?.body.variables?.input?.stateId;
  const deadline = Date.now() + 5_000;
  while (latest() !== expected && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(latest(), expected, "Queued Linear status synchronization must complete");
}

async function waitForReplacement(
  baseUrl: string,
  findingId: string,
  expectedStatus: FindingDetail["reproReplacementStatus"]
) {
  let status = await json<Pick<FindingDetail, "reproReplacementStatus">>(
    `${baseUrl}/api/findings/${findingId}?view=status`
  );
  for (let attempt = 0; attempt < 400 && status.reproReplacementStatus === "pending"; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    status = await json<typeof status>(`${baseUrl}/api/findings/${findingId}?view=status`);
  }
  assert.equal(status.reproReplacementStatus, expectedStatus);
  return json<FindingDetail>(`${baseUrl}/api/findings/${findingId}`);
}

async function json<T>(url: string, init?: RequestInit, expectedStatus = 200) {
  const response = await fetch(url, init);
  const body = await response.json() as T;
  assert.equal(response.status, expectedStatus, JSON.stringify(body));
  return body;
}

function seedLegacyDatabase(dbPath: string) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE findings (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      url TEXT,
      severity REAL NOT NULL,
      status TEXT NOT NULL,
      repro_steps TEXT NOT NULL,
      agent_name TEXT,
      source_run_id TEXT,
      app_base_url TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      last_repro_run_id TEXT
    );
    INSERT INTO findings
      (id, title, description, severity, status, repro_steps, created_at, updated_at)
    VALUES
      ('finding_legacy', 'Legacy finding', 'Created before tags existed.', 5, 'open', '["Open page"]',
       '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');

    CREATE TABLE settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      app_base_url TEXT NOT NULL DEFAULT '',
      trusted_repro_execution INTEGER NOT NULL DEFAULT 1,
      repro_timeout_seconds INTEGER NOT NULL DEFAULT 120,
      linear_api_key TEXT
    );
    INSERT INTO settings
      (id, app_base_url, trusted_repro_execution, repro_timeout_seconds, linear_api_key)
    VALUES
      (1, 'http://legacy.local', 0, 90, 'lin_api_legacy-secret');
  `);
  db.exec(readFileSync(path.join(rootDir, "migrations/0038_finding_collaboration.sql"), "utf8"));
  db.prepare(`INSERT INTO finding_activity
    (id, finding_id, kind, actor_type, actor_id, actor_name, body, created_at)
    VALUES ('activity_legacy', 'finding_legacy', 'comment', 'user', 'legacy@example.com', 'Legacy user',
            'Preserve this activity.', '2026-01-01T00:00:00.000Z')`).run();
  db.close();
}
