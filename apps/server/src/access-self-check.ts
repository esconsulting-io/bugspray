import { videoFixture } from "./catalog-video-self-check.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import express from "express";
import { strict as assert } from "node:assert";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import type { Settings } from "../../shared/types.js";
import {
  createAccessControl,
  createArtifactDownloadUrl,
  createMcpArtifactDownloadUrl,
  requestHasReadAccess
} from "./access.js";
import { expectedRemoteMcpToolNames } from "./mcp-tools.fixture.js";
import { TenantMembershipRequiredError } from "./cloudflare-access.js";
import { availablePort, jsonRequest, startTestServer, waitForServer } from "./self-check-utils.js";

const rootDir = path.resolve(import.meta.dirname, "../../..");
const dataDir = await mkdtemp(path.join(tmpdir(), "bugspray-access-check-"));
const port = await availablePort();
const baseUrl = `http://127.0.0.1:${port}`;
const apiToken = "test-service-token-that-is-at-least-32-characters";
const adminPassword = "correct horse battery staple";
await verifyServiceTokenMiddleware(apiToken);
const testServer = startTestServer(rootDir, {
  BUGSPRAY_URL: baseUrl,
  BUGSPRAY_ADMIN_PASSWORD: adminPassword,
  BUGSPRAY_ENABLE_HOSTED_MCP_SETUP: "1",
  HOST: "127.0.0.1",
  NODE_ENV: "production",
  PORT: String(port),
  QA_SUITE_API_ONLY: "1",
  QA_SUITE_DATA_DIR: dataDir,
  QA_SUITE_PUBLIC_URL: "https://syncly.bugspray.io",
  QA_SUITE_TOKEN: apiToken
});
const server = testServer.child;

try {
  await waitForServer(server, baseUrl, testServer.output);

  const health = await fetch(`${baseUrl}/api/health`);
  assert.equal(health.status, 200);
  assert.equal(health.headers.get("x-powered-by"), null);
  assert.equal(health.headers.get("cache-control"), "no-store");
  assert.equal(health.headers.get("x-content-type-options"), "nosniff");
  assert.match(health.headers.get("content-security-policy") || "", /default-src 'self'/);
  assert.match(health.headers.get("strict-transport-security") || "", /max-age=31536000/);

  assert.deepEqual(await responseJson(`${baseUrl}/api/session`), {
    accessControl: true,
    authenticated: false
  });
  await responseJson(`${baseUrl}/api/settings`, undefined, 401);
  await responseJson(`${baseUrl}/api/settings`, {
    headers: { Authorization: "Bearer wrong-token" }
  }, 401);

  const badLogin = await responseJson<{ error: string }>(`${baseUrl}/api/session`, jsonRequest("POST", {
    password: "incorrect password"
  }), 401);
  assert.match(badLogin.error, /Incorrect password/);

  const loginResponse = await fetch(`${baseUrl}/api/session`, jsonRequest("POST", { password: adminPassword }));
  assert.equal(loginResponse.status, 200);
  const setCookie = loginResponse.headers.get("set-cookie") || "";
  assert.match(setCookie, /^bugspray_session=/);
  assert.match(setCookie, /HttpOnly/i);
  assert.match(setCookie, /SameSite=Strict/i);
  assert.match(setCookie, /Secure/i);
  const cookie = setCookie.split(";", 1)[0];
  assert.equal(await requestHasReadAccess(new Request(baseUrl, { headers: { Cookie: cookie } }), adminPassword, apiToken), true);
  assert.equal(await requestHasReadAccess(new Request(baseUrl), adminPassword, apiToken), false);

  assert.deepEqual(await responseJson(`${baseUrl}/api/session`, { headers: { Cookie: cookie } }), {
    accessControl: true,
    authenticated: true
  });
  const browserSettings = await responseJson<Settings>(`${baseUrl}/api/settings`, { headers: { Cookie: cookie } });
  assert.equal(browserSettings.mcpOauthAvailable, false);
  assert.equal(browserSettings.reproExecutionAvailable, false);
  assert.equal(browserSettings.localAuthBrowserAvailable, false);
  assert.equal(browserSettings.automaticReauthAvailable, false);
  await responseJson(`${baseUrl}/api/settings`, {
    ...jsonRequest("PATCH", { appBaseUrl: "https://app.example.com" }),
    headers: { "Content-Type": "application/json", Cookie: cookie }
  }, 403);
  const updatedSettings = await responseJson<Settings>(`${baseUrl}/api/settings`, {
    ...jsonRequest("PATCH", { appBaseUrl: "https://app.example.com" }),
    headers: {
      "Content-Type": "application/json",
      Cookie: cookie,
      Origin: "https://syncly.bugspray.io"
    }
  });
  assert.equal(updatedSettings.appBaseUrl, "https://app.example.com");

  await responseJson(`${baseUrl}/api/settings`, {
    headers: { Authorization: `Bearer ${apiToken}` }
  }, 403);
  const serviceSchema = await responseJson<{ endpoint: string }>(`${baseUrl}/api/findings/schema`, {
    headers: { Authorization: `Bearer ${apiToken}` }
  });
  assert.equal(serviceSchema.endpoint, "POST /api/findings");
  const seededForm = new FormData();
  seededForm.append("metadata", JSON.stringify({
    title: "Access self-check finding",
    description: [
      "What happened:\nSave opened an empty modal.",
      "Expected behavior:\nThe modal explains the save result.",
      "Actual behavior:\nThe modal was empty.",
      "User impact:\nUsers cannot confirm the save.",
      "Evidence:\nThe settled state was inspected."
    ].join("\n\n"),
    analysis: "The settled modal contradicts the documented save result. The implementation path was not inspected, so the root cause remains unknown.",
    analysisConfidence: "medium",
    url: "https://app.example.com/settings",
    severity: 5,
    reproSteps: ["Open Settings", "Click Save", "Observe the empty modal"],
    requiresAuth: false,
    reproValidationRequired: false
  }));
  seededForm.append("screenshot", new Blob(["verified screenshot"], { type: "image/png" }), "final-state.png");
  const seededFinding = await responseJson<{ id: string }>(`${baseUrl}/api/findings`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiToken}` },
    body: seededForm
  }, 201);
  const catalogHeaders = { "Content-Type": "application/json", Authorization: `Bearer ${apiToken}` };
  const catalogPost = <T>(route: string, body: unknown, status = 201) => responseJson<T>(`${baseUrl}/api${route}`, { method: "POST", headers: catalogHeaders, body: JSON.stringify(body) }, status);
  const product = await catalogPost<{ result: { id: string } }>("/products", { requestId: "access-video-p", name: "Video access fixture" });
  const area = await catalogPost<{ result: { id: string } }>(`/products/${product.result.id}/areas`, { requestId: "access-video-a", name: "References" });
  const workflow = await catalogPost<{ result: { id: string } }>(`/product-areas/${area.result.id}/workflows`, { requestId: "access-video-w", name: "Synthetic access video", behavior: "Open", expectedResult: "Visible" });
  const videoRoute = `/product-workflows/${workflow.result.id}/videos`;
  await catalogPost(videoRoute, { requestId: "access-video-attach", expectedVersion: 1, title: "Synthetic access reference", video: await videoFixture() }, 200);
  const videos = await responseJson<{ items: { artifactId: string; url: string }[] }>(`${baseUrl}/api${videoRoute}`, { headers: catalogHeaders });
  await responseJson(`${baseUrl}${videos.items[0].url}`, undefined, 401);
  const videoDownload = await catalogPost<{ downloadUrl: string }>(`${videoRoute}/${videos.items[0].artifactId}/download`, {}, 200);
  const signedVideo = new URL(videoDownload.downloadUrl);
  const localSignedVideo = `${baseUrl}${signedVideo.pathname}${signedVideo.search}`;
  assert.equal((await fetch(localSignedVideo)).status, 200);
  assert.equal((await fetch(localSignedVideo, { method: "HEAD", headers: { Range: "bytes=0-15" } })).status, 206);
  signedVideo.searchParams.set("signature", "invalid");
  assert.equal((await fetch(`${baseUrl}${signedVideo.pathname}${signedVideo.search}`)).status, 401);
  const accessDb = new DatabaseSync(path.join(dataDir, "qa.sqlite"));
  const memberTimestamp = new Date().toISOString();
  accessDb.prepare(
    "INSERT INTO tenant_memberships (email, role, created_at, updated_at) VALUES (?, ?, ?, ?)"
  ).run("reviewer@example.com", "reviewer", memberTimestamp, memberTimestamp);
  accessDb.close();
  const invalidFeedback = await responseJson<{ details: string[] }>(`${baseUrl}/api/agent-feedback`, {
    ...jsonRequest("POST", { feedback: "" }),
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiToken}` }
  }, 400);
  assert.match(invalidFeedback.details[0], /feedback must not be empty/);

  const missingMcpToken = await fetch(`${baseUrl}/mcp`, { method: "POST" });
  assert.equal(missingMcpToken.status, 401);
  assert.equal(missingMcpToken.headers.get("www-authenticate"), "Bearer");
  await responseJson(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiToken}`,
      Origin: "https://attacker.example"
    }
  }, 403);

  const mcpClient = new Client({ name: "bugspray-http-self-check", version: "1.0.0" });
  try {
    await mcpClient.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${apiToken}` } }
    }));
    const tools = await mcpClient.listTools();
    assert.deepEqual(tools.tools.map((tool) => tool.name).sort(), expectedRemoteMcpToolNames);
    const submitTool = tools.tools.find((tool) => tool.name === "submit_finding");
    const submitSchema = JSON.stringify(submitTool?.inputSchema);
    assert.match(submitSchema, /source/);
    assert.match(submitTool?.description || "", /Unless the current user explicitly requests a Slack override/i);
    assert.match(submitSchema, /suppressSlackNotification/);
    assert.doesNotMatch(submitSchema, /notifySlack/);
    assert.doesNotMatch(submitSchema, /screenshots|visualEvidence|screenshotPaths|reproScriptPath|not_automatable/);
    const preflightTool = tools.tools.find((tool) => tool.name === "validate_repro_script");
    const preflightSchema = JSON.stringify(preflightTool?.inputSchema);
    assert.match(preflightSchema, /source/);
    assert.doesNotMatch(preflightSchema, /dataBase64/);
    const fixVerificationTool = tools.tools.find((tool) => tool.name === "submit_fix_verification");
    const fixVerificationSchema = JSON.stringify(fixVerificationTool?.inputSchema);
    assert.match(fixVerificationSchema, /reproScript/);
    assert.match(fixVerificationSchema, /source/);
    assert.doesNotMatch(fixVerificationSchema, /dataBase64|reproScriptPath/);
    for (const toolName of ["replace_repro_script", "retry_repro_validation"]) {
      const schema = JSON.stringify(tools.tools.find((tool) => tool.name === toolName)?.inputSchema);
      assert.match(schema, /source/);
      assert.doesNotMatch(schema, /dataBase64/);
    }
    assert.ok(!fixVerificationTool?.inputSchema.required?.includes("targetUrl"));
    assert.ok(!fixVerificationTool?.inputSchema.required?.includes("reproScript"));
    assert.match(fixVerificationTool?.description || "", /without requiring a deployment/i);
    const reportingGuide = await mcpClient.callTool({ name: "get_reporting_guide", arguments: {} });
    assert.match(JSON.stringify(reportingGuide.content), /https:\/\/syncly\.bugspray\.io/);
    assert.match(JSON.stringify(reportingGuide.content), /Never suppress Slack merely because the user did not request a notification/i);
    const feedback = await mcpClient.callTool({
      name: "submit_feedback",
      arguments: {
        feedback: "The authentication error should suggest checking the profile status.",
        agentName: "http-self-check"
      }
    });
    assert.match(JSON.stringify(feedback.content), /feedback_/);

    const legacyBase64Script = await mcpClient.callTool({
      name: "submit_finding",
      arguments: remoteSubmission({
        automation: {
          status: "attached",
          reproScript: {
            filename: "remote-repro.spec.ts",
            dataBase64: Buffer.from("// deterministic remote repro").toString("base64")
          }
        }
      })
    });
    assert.equal(legacyBase64Script.isError, true);
    assert.match(JSON.stringify(legacyBase64Script.content), /source/);

    const pathLikeFilename = await mcpClient.callTool({
      name: "submit_finding",
      arguments: remoteSubmission({
        automation: {
          status: "attached",
          reproScript: {
            filename: "../remote-repro.spec.ts",
            source: "// deterministic remote repro"
          }
        }
      })
    });
    assert.equal(pathLikeFilename.isError, true);
    assert.match(JSON.stringify(pathLikeFilename.content), /filename must not contain a path/);

    const unavailableSubmission = await mcpClient.callTool({
      name: "submit_finding",
      arguments: remoteSubmission()
    });
    assert.equal(unavailableSubmission.isError, true);
    assert.match(JSON.stringify(unavailableSubmission.content), /validation is unavailable/i);

    const stored = await mcpClient.callTool({ name: "get_finding", arguments: { id: seededFinding.id } });
    assert.match(JSON.stringify(stored.content), /final-state\.png/);
    const unverifiedRetest = await mcpClient.callTool({
      name: "retest_slack_finding",
      arguments: {
        findingId: seededFinding.id,
        slackMessage: { team_id: "TUNVERIFIED", channel_id: "CUNVERIFIED", message_ts: "123.456" }
      }
    });
    assert.equal(unverifiedRetest.isError, true);
    assert.match(JSON.stringify(unverifiedRetest.content), /No verified Slack request matches/);
    const assigned = await mcpClient.callTool({
      name: "assign_finding",
      arguments: { findingId: seededFinding.id, assigneeEmail: "REVIEWER@example.com" }
    });
    assert.match(JSON.stringify(assigned.content), /reviewer@example\.com/);
    const artifactId = String((stored.structuredContent as {
      artifacts: Array<{ id: string }>;
    }).artifacts[0].id);
    const mcpSignedDownload = createMcpArtifactDownloadUrl(baseUrl, artifactId, apiToken);
    const mcpSignedResponse = await fetch(mcpSignedDownload.downloadUrl);
    assert.equal(mcpSignedResponse.status, 200);
    assert.equal(mcpSignedResponse.headers.get("cache-control"), "no-store");
    assert.match(mcpSignedResponse.headers.get("content-disposition") || "", /attachment/);
    assert.equal(await mcpSignedResponse.text(), "verified screenshot");
    const mcpHeadResponse = await fetch(mcpSignedDownload.downloadUrl, { method: "HEAD" });
    assert.equal(mcpHeadResponse.status, 200);
    assert.equal(mcpHeadResponse.headers.get("cache-control"), "no-store");
    assert.equal(await mcpHeadResponse.text(), "");
    const expiredMcpDownload = createMcpArtifactDownloadUrl(
      baseUrl,
      artifactId,
      apiToken,
      Date.now() - 5 * 60 * 1000 - 1
    );
    assert.equal((await fetch(expiredMcpDownload.downloadUrl)).status, 401);
    const signedDownload = createArtifactDownloadUrl(baseUrl, artifactId, apiToken);
    const signedResponse = await fetch(signedDownload.downloadUrl);
    assert.equal(signedResponse.status, 200);
    assert.match(signedResponse.headers.get("content-disposition") || "", /attachment/);
    const tamperedUrl = new URL(signedDownload.downloadUrl);
    tamperedUrl.searchParams.set("signature", "tampered");
    assert.equal((await fetch(tamperedUrl)).status, 401);
    const reboundUrl = new URL(signedDownload.downloadUrl);
    reboundUrl.pathname = "/api/artifacts/artifact_other";
    assert.equal((await fetch(reboundUrl)).status, 401);
    assert.equal(await requestHasReadAccess(
      new Request(signedDownload.downloadUrl),
      adminPassword,
      "different-tenant-token"
    ), false);
    const expiredDownload = createArtifactDownloadUrl(
      baseUrl,
      artifactId,
      apiToken,
      Date.now() - 5 * 60 * 1000 - 1
    );
    assert.equal((await fetch(expiredDownload.downloadUrl)).status, 401);
    const inProgress = await mcpClient.callTool({
      name: "update_finding_status",
      arguments: { findingId: seededFinding.id, status: "in_progress" }
    });
    assert.match(JSON.stringify(inProgress.content), /in_progress/);
    const fixed = await mcpClient.callTool({
      name: "update_finding_status",
      arguments: { findingId: seededFinding.id, status: "fixed" }
    });
    assert.match(JSON.stringify(fixed.content), /fixed/);
  } finally {
    await mcpClient.close();
  }

  const unsupportedMcpMethod = await fetch(`${baseUrl}/mcp`, {
    headers: { Authorization: `Bearer ${apiToken}` }
  });
  assert.equal(unsupportedMcpMethod.status, 405);
  assert.equal(unsupportedMcpMethod.headers.get("allow"), "POST");

  await responseJson(`${baseUrl}/api/session`, { method: "DELETE", headers: { Cookie: cookie } });
  assert.equal((await responseJson<{ authenticated: boolean }>(`${baseUrl}/api/session`)).authenticated, false);

  for (let attempt = 0; attempt < 5; attempt += 1) {
    await responseJson(`${baseUrl}/api/session`, jsonRequest("POST", { password: "still incorrect" }), 401);
  }
  const limited = await fetch(`${baseUrl}/api/session`, jsonRequest("POST", { password: "still incorrect" }));
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get("retry-after")) > 0);

  console.log("access self-check passed");
} finally {
  if (server.exitCode === null && server.signalCode === null) {
    server.kill("SIGTERM");
    await once(server, "exit");
  }
  await rm(dataDir, { recursive: true, force: true });
}

async function responseJson<T = unknown>(url: string, init?: RequestInit, expectedStatus = 200) {
  const response = await fetch(url, init);
  const text = await response.text();
  assert.equal(response.status, expectedStatus, text);
  return JSON.parse(text) as T;
}

function remoteSubmission(overrides: Record<string, unknown> = {}) {
  return {
    title: "Remote MCP self-check finding",
    description: [
      "What happened:\nSave opened an empty modal.",
      "Expected behavior:\nThe modal explains the save result.",
      "Actual behavior:\nThe modal was empty.",
      "User impact:\nUsers cannot confirm the save.",
      "Evidence:\nThe settled failure was inspected before scripting the repro."
    ].join("\n\n"),
    analysis: "The settled modal contradicts the documented save result. The implementation path was not inspected, so the root cause remains unknown.",
    analysisConfidence: "medium",
    url: "https://app.example.com/settings",
    severity: 5,
    modelName: "GPT-5.6 Sol",
    reasoningEffort: "xhigh",
    reproSteps: ["Open Settings", "Click Save", "Observe the empty modal"],
    duplicateCheck: {
      confirmed: true,
      queries: ["settings empty modal", "save modal blank"],
      result: "No matching findings returned."
    },
    finalStateVerified: true,
    automation: {
      status: "attached",
      reproScript: {
        filename: "remote-repro.spec.ts",
        source: `import { expect, test } from "@playwright/test";
import { writeFileSync } from "node:fs";
const resultPath = process.env.QA_REPRO_RESULT_PATH!;
test("checks both outcomes", async ({ page }) => {
  const bug = page.getByText("Bug");
  const healthy = page.getByText("Healthy");
  await test.step("Repro 1", async () => {
    await page.setContent("<main>Bug</main>");
  });
  await test.step("Repro 2", async () => {
    const terminal = bug.or(healthy).first();
    await expect(terminal).toBeVisible();
    await terminal.scrollIntoViewIfNeeded();
    await expect(terminal).toBeInViewport({ ratio: 1 });
  });
  await test.step("Repro 3", async () => {
    const bugVisible = await bug.isVisible();
    const healthyVisible = await healthy.isVisible();
    if (bugVisible) {
      writeFileSync(resultPath, JSON.stringify({ outcome: "reproduced" }));
    } else if (healthyVisible) {
      writeFileSync(resultPath, JSON.stringify({ outcome: "not_reproduced" }));
    }
  });
});`
      }
    },
    authentication: { mode: "none" },
    ...overrides
  };
}

async function verifyServiceTokenMiddleware(apiToken: string) {
  const app = express();
  app.use(express.json());
  const protectedAccess = createAccessControl({
    enabled: false,
    adminPassword: "",
    apiToken,
    publicOrigin: "",
    secureCookie: false
  });
  const openAccess = createAccessControl({
    enabled: false,
    adminPassword: "",
    apiToken: "",
    publicOrigin: "",
    secureCookie: false
  });
  const apiAccess = createAccessControl({
    enabled: true,
    adminPassword: "test admin password",
    apiToken,
    publicOrigin: "https://syncly.bugspray.io",
    secureCookie: true,
    serviceTokenVerifier: async (token, method, pathname) =>
      token === "managed-submit-token-that-is-at-least-32-characters" && method === "POST" &&
        ["/api/uploads", "/api/findings/finding_1/comments"].includes(pathname)
        ? { id: "token-managed", name: "Managed submit token" }
        : null
  });
  const cloudflareAccess = createAccessControl({
    enabled: true,
    adminPassword: "",
    apiToken,
    publicOrigin: "https://tenant.bugspray.io",
    secureCookie: true,
    workspaceName: "Example workspace",
    workspaceDomain: "bugspray.io",
    accessJwtVerifier: async (assertion) => {
      if (assertion === "verified-nonmember") throw new TenantMembershipRequiredError("outsider@example.com");
      if (assertion === "membership-store-unavailable") throw new Error("Membership lookup failed");
      if (assertion !== "valid-access-jwt") throw new Error("invalid assertion");
      return { id: "user-1", email: "owner@example.com", name: "Tenant Owner" };
    }
  });
  app.get("/protected", protectedAccess.requireServiceToken, (_req, res) => res.json({ ok: true }));
  app.get("/open", openAccess.requireServiceToken, (_req, res) => res.json({ ok: true }));
  app.post("/api/uploads", apiAccess.requireApiAccess, (_req, res) => res.json({ ok: true }));
  app.post("/api/agent-feedback", apiAccess.requireApiAccess, (_req, res) => res.json({ ok: true }));
  app.all("/api/slack-retests", apiAccess.requireApiAccess, (_req, res) => res.json({ ok: true }));
  app.get("/api/agent-feedback/feedback_1", apiAccess.requireApiAccess, (_req, res) => res.json({ ok: true }));
  app.put("/api/uploads/upload_1/parts/1", apiAccess.requireApiAccess, (_req, res) => res.json({ ok: true }));
  app.post("/api/uploads/upload_1/complete", apiAccess.requireApiAccess, (_req, res) => res.json({ ok: true }));
  app.post("/api/findings/finding_1/repro-validation", apiAccess.requireApiAccess, (_req, res) => res.json({ ok: true }));
  app.post("/api/findings/finding_1/repro-script", apiAccess.requireApiAccess, (_req, res) => res.json({ ok: true }));
  app.delete("/api/findings/finding_1/validation-draft", apiAccess.requireApiAccess, (_req, res) => res.json({ ok: true }));
  app.patch("/api/findings/finding_1", apiAccess.requireApiAccess, (_req, res) => res.json({ ok: true }));
  app.post("/api/findings/finding_1/comments", apiAccess.requireApiAccess, (_req, res) => res.json({
    actor: res.locals.bugsprayActor,
    serviceToken: res.locals.bugsprayServiceToken
  }));
  app.patch("/api/settings", apiAccess.requireApiAccess, (_req, res) => res.json({ ok: true }));
  app.get("/access/session", cloudflareAccess.sessionStatus);
  app.post("/access/session", cloudflareAccess.login);
  app.delete("/access/session", cloudflareAccess.logout);
  app.patch("/access/settings", cloudflareAccess.requireApiAccess, (_req, res) => res.json({ ok: true }));
  app.get("/access/human", cloudflareAccess.requireHumanAccess, (_req, res) => res.json({ ok: true }));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  try {
    assert.equal((await fetch(`http://127.0.0.1:${address.port}/protected`)).status, 401);
    assert.equal((await fetch(`http://127.0.0.1:${address.port}/protected`, {
      headers: { Authorization: `Bearer ${apiToken}` }
    })).status, 200);
    assert.equal((await fetch(`http://127.0.0.1:${address.port}/open`)).status, 200);
    for (const [method, pathname] of [
      ["POST", "/api/agent-feedback"],
      ["POST", "/api/slack-retests"],
      ["GET", "/api/agent-feedback/feedback_1"],
      ["POST", "/api/uploads"],
      ["PUT", "/api/uploads/upload_1/parts/1"],
      ["POST", "/api/uploads/upload_1/complete"],
      ["POST", "/api/findings/finding_1/repro-validation"],
      ["POST", "/api/findings/finding_1/repro-script"],
      ["DELETE", "/api/findings/finding_1/validation-draft"]
    ]) {
      assert.equal((await fetch(`http://127.0.0.1:${address.port}${pathname}`, {
        method,
        headers: { Authorization: `Bearer ${apiToken}` }
      })).status, 200);
    }
    assert.equal((await fetch(`http://127.0.0.1:${address.port}/api/slack-retests`, {
      method: "POST"
    })).status, 401);
    assert.equal((await fetch(`http://127.0.0.1:${address.port}/api/slack-retests`, {
      headers: { Authorization: `Bearer ${apiToken}` }
    })).status, 403);
    assert.equal((await fetch(`http://127.0.0.1:${address.port}/api/uploads`, {
      method: "POST",
      headers: { Authorization: "Bearer managed-submit-token-that-is-at-least-32-characters" }
    })).status, 200);
    assert.deepEqual(await responseJson(`http://127.0.0.1:${address.port}/api/findings/finding_1/comments`, {
      method: "POST",
      headers: { Authorization: "Bearer managed-submit-token-that-is-at-least-32-characters" }
    }), {
      actor: "service-token:token-managed",
      serviceToken: { id: "token-managed", name: "Managed submit token" }
    });
    assert.equal((await fetch(`http://127.0.0.1:${address.port}/api/settings`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${apiToken}` }
    })).status, 403);
    assert.equal((await fetch(`http://127.0.0.1:${address.port}/api/findings/finding_1`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiToken}` },
      body: JSON.stringify({ status: "in_progress" })
    })).status, 200);
    assert.equal((await fetch(`http://127.0.0.1:${address.port}/api/findings/finding_1`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiToken}` },
      body: JSON.stringify({ assigneeEmail: "reviewer@example.com", status: "in_progress" })
    })).status, 403);
    assert.equal((await fetch(`http://127.0.0.1:${address.port}/api/findings/finding_1`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiToken}` },
      body: JSON.stringify({ title: "Agent edit" })
    })).status, 403);
    assert.deepEqual(await responseJson(`http://127.0.0.1:${address.port}/access/session`, {
      headers: { "Cf-Access-Jwt-Assertion": "valid-access-jwt" }
    }), {
      accessControl: true,
      authenticated: true,
      authMode: "cloudflare-access",
      user: { email: "owner@example.com", name: "Tenant Owner" }
    });
    for (const assertion of ["verified-nonmember", "invalid-access-jwt", "membership-store-unavailable", ""]) {
      const headers = {
        "Cf-Access-Jwt-Assertion": assertion,
        "Cf-Access-Authenticated-User-Email": "unverified@example.com"
      };
      const sessionResponse: Response = await fetch(`http://127.0.0.1:${address.port}/access/session`, { headers });
      assert.equal(sessionResponse.headers.get("cache-control"), "no-store");
      assert.deepEqual(await sessionResponse.json(), {
        accessControl: true,
        authenticated: false,
        authMode: "cloudflare-access",
        user: null,
        recovery: {
          email: assertion === "verified-nonmember" ? "outsider@example.com" : null,
          workspaceName: "Example workspace",
          workspaceDomain: "bugspray.io"
        }
      }, `only a verified membership rejection can expose an email: ${assertion || "missing assertion"}`);
      assert.equal((await fetch(`http://127.0.0.1:${address.port}/access/settings`, {
        method: "PATCH", headers: { ...headers, Origin: "https://tenant.bugspray.io" }
      })).status, 401);
      assert.equal((await fetch(`http://127.0.0.1:${address.port}/access/human`, { headers })).status, 401);
    }
    await responseJson(`http://127.0.0.1:${address.port}/access/session`, jsonRequest("POST", {
      password: "not-used"
    }), 409);
    assert.equal((await fetch(`http://127.0.0.1:${address.port}/access/settings`, {
      method: "PATCH",
      headers: {
        "Cf-Access-Jwt-Assertion": "valid-access-jwt",
        Origin: "https://tenant.bugspray.io"
      }
    })).status, 200);
    assert.deepEqual(await responseJson(`http://127.0.0.1:${address.port}/access/session`, {
      method: "DELETE",
      headers: { "Cf-Access-Jwt-Assertion": "valid-access-jwt" }
    }), { authenticated: false, logoutUrl: "/cdn-cgi/access/logout" });
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}
