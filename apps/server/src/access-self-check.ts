import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import express from "express";
import { strict as assert } from "node:assert";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import type { Settings } from "../../shared/types.js";
import { createAccessControl, requestHasReadAccess } from "./access.js";
import { availablePort, jsonRequest, startTestServer, waitForServer } from "./self-check-utils.js";

const rootDir = path.resolve(import.meta.dirname, "../../..");
const dataDir = await mkdtemp(path.join(rootDir, "apps", "server", "access-check-"));
const port = await availablePort();
const baseUrl = `http://127.0.0.1:${port}`;
const apiToken = "test-service-token-that-is-at-least-32-characters";
const adminPassword = "correct horse battery staple";
await verifyServiceTokenMiddleware(apiToken);
const testServer = startTestServer(rootDir, {
  BUGSPRAY_URL: baseUrl,
  BUGSPRAY_ADMIN_PASSWORD: adminPassword,
  HOST: "127.0.0.1",
  NODE_ENV: "production",
  PORT: String(port),
  QA_SUITE_API_ONLY: "1",
  QA_SUITE_DATA_DIR: dataDir,
  QA_SUITE_PUBLIC_URL: "https://www.bugspray.io",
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
  assert.equal(browserSettings.reproExecutionAvailable, false);
  assert.equal(browserSettings.localAuthBrowserAvailable, false);
  assert.equal(browserSettings.automaticReauthAvailable, false);
  assert.equal(browserSettings.trustedReproExecution, false);
  await responseJson(`${baseUrl}/api/settings`, {
    ...jsonRequest("PATCH", { appBaseUrl: "https://app.example.com" }),
    headers: { "Content-Type": "application/json", Cookie: cookie }
  }, 403);
  const updatedSettings = await responseJson<Settings>(`${baseUrl}/api/settings`, {
    ...jsonRequest("PATCH", { appBaseUrl: "https://app.example.com" }),
    headers: {
      "Content-Type": "application/json",
      Cookie: cookie,
      Origin: "https://www.bugspray.io"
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
    assert.deepEqual(tools.tools.map((tool) => tool.name).sort(), [
      "get_finding",
      "get_ingestion_stats",
      "get_reporting_guide",
      "list_auth_profiles",
      "retry_repro_validation",
      "search_findings",
      "submit_feedback",
      "submit_finding",
      "update_finding_status"
    ]);
    const submitTool = tools.tools.find((tool) => tool.name === "submit_finding");
    const submitSchema = JSON.stringify(submitTool?.inputSchema);
    assert.match(submitSchema, /dataBase64/);
    assert.match(submitSchema, /screenshots/);
    assert.doesNotMatch(submitSchema, /screenshotPaths|reproScriptPath/);
    const reportingGuide = await mcpClient.callTool({ name: "get_reporting_guide", arguments: {} });
    assert.match(JSON.stringify(reportingGuide.content), /https:\/\/www\.bugspray\.io/);
    const feedback = await mcpClient.callTool({
      name: "submit_feedback",
      arguments: {
        feedback: "The authentication error should suggest checking the profile status.",
        agentName: "http-self-check"
      }
    });
    assert.match(JSON.stringify(feedback.content), /feedback_/);

    const invalidInlineArtifact = await mcpClient.callTool({
      name: "submit_finding",
      arguments: remoteSubmission({
        visualEvidence: {
          basis: "static",
          screenshots: [{ filename: "final-state.png", dataBase64: "not base64" }]
        }
      })
    });
    assert.equal(invalidInlineArtifact.isError, true);
    assert.match(JSON.stringify(invalidInlineArtifact.content), /valid padded base64/);

    const pathLikeFilename = await mcpClient.callTool({
      name: "submit_finding",
      arguments: remoteSubmission({
        visualEvidence: {
          basis: "static",
          screenshots: [{
            filename: "../final-state.png",
            dataBase64: Buffer.from("verified remote screenshot").toString("base64")
          }]
        }
      })
    });
    assert.equal(pathLikeFilename.isError, true);
    assert.match(JSON.stringify(pathLikeFilename.content), /filename must not contain a path/);

    const submission = await mcpClient.callTool({
      name: "submit_finding",
      arguments: remoteSubmission({
        automation: {
          status: "blocked",
          omissionReason: "This deployment intentionally disables repro execution for the access self-check."
        }
      })
    });
    assert.match(JSON.stringify(submission.content), /needs_review/);
    const result = JSON.parse(String((submission.content as Array<{ text?: string }>)[0]?.text)) as { id: string };
    const stored = await mcpClient.callTool({ name: "get_finding", arguments: { id: result.id } });
    assert.match(JSON.stringify(stored.content), /remote-final-state\.png/);
    const inProgress = await mcpClient.callTool({
      name: "update_finding_status",
      arguments: { findingId: result.id, status: "in_progress" }
    });
    assert.match(JSON.stringify(inProgress.content), /in_progress/);
    const fixed = await mcpClient.callTool({
      name: "update_finding_status",
      arguments: { findingId: result.id, status: "fixed" }
    });
    assert.match(JSON.stringify(fixed.content), /fixed/);

    const temporalSubmission = await mcpClient.callTool({
      name: "submit_finding",
      arguments: remoteSubmission({
        title: "Remote temporal MCP self-check finding",
        visualEvidence: {
          basis: "temporal",
          video: {
            filename: "remote-interaction.webm",
            dataBase64: Buffer.from("verified remote video").toString("base64")
          },
          videoReviewed: true,
          observedSequence: "The dialog opens, closes without input, and the original form remains visible.",
          screenshots: [{
            filename: "remote-temporal-final-state.png",
            dataBase64: Buffer.from("verified remote final state").toString("base64")
          }]
        },
        automation: {
          status: "blocked",
          omissionReason: "The third-party test environment is unavailable."
        }
      })
    });
    const temporalResult = JSON.parse(String((temporalSubmission.content as Array<{ text?: string }>)[0]?.text)) as { id: string };
    const storedTemporal = await mcpClient.callTool({ name: "get_finding", arguments: { id: temporalResult.id } });
    assert.match(JSON.stringify(storedTemporal.content), /remote-interaction\.webm/);
    assert.match(JSON.stringify(storedTemporal.content), /remote-temporal-final-state\.png/);
    assert.match(JSON.stringify(storedTemporal.content), /Temporal evidence review/);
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
      "Evidence:\nSee remote-final-state.png."
    ].join("\n\n"),
    url: "https://app.example.com/settings",
    severity: 5,
    reproSteps: ["Open Settings", "Click Save", "Observe the empty modal"],
    finalStateVerified: true,
    visualEvidence: {
      basis: "static",
      screenshots: [{
        filename: "remote-final-state.png",
        dataBase64: Buffer.from("verified remote screenshot").toString("base64")
      }]
    },
    automation: {
      status: "attached",
      reproScript: {
        filename: "remote-repro.spec.ts",
        dataBase64: Buffer.from("// deterministic remote repro").toString("base64")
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
    publicOrigin: "https://www.bugspray.io",
    secureCookie: true,
    serviceTokenVerifier: async (token, method, pathname) =>
      token === "managed-submit-token-that-is-at-least-32-characters" && method === "POST" && pathname === "/api/uploads"
        ? { id: "token-managed", name: "Managed submit token" }
        : null
  });
  const cloudflareAccess = createAccessControl({
    enabled: true,
    adminPassword: "",
    apiToken,
    publicOrigin: "https://tenant.bugspray.io",
    secureCookie: true,
    accessJwtVerifier: async (assertion) => {
      if (assertion !== "valid-access-jwt") throw new Error("invalid assertion");
      return { id: "user-1", email: "owner@example.com", name: "Tenant Owner" };
    }
  });
  app.get("/protected", protectedAccess.requireServiceToken, (_req, res) => res.json({ ok: true }));
  app.get("/open", openAccess.requireServiceToken, (_req, res) => res.json({ ok: true }));
  app.post("/api/uploads", apiAccess.requireApiAccess, (_req, res) => res.json({ ok: true }));
  app.post("/api/agent-feedback", apiAccess.requireApiAccess, (_req, res) => res.json({ ok: true }));
  app.put("/api/uploads/upload_1/parts/1", apiAccess.requireApiAccess, (_req, res) => res.json({ ok: true }));
  app.post("/api/uploads/upload_1/complete", apiAccess.requireApiAccess, (_req, res) => res.json({ ok: true }));
  app.post("/api/findings/finding_1/repro-validation", apiAccess.requireApiAccess, (_req, res) => res.json({ ok: true }));
  app.patch("/api/findings/finding_1", apiAccess.requireApiAccess, (_req, res) => res.json({ ok: true }));
  app.patch("/api/settings", apiAccess.requireApiAccess, (_req, res) => res.json({ ok: true }));
  app.get("/access/session", cloudflareAccess.sessionStatus);
  app.post("/access/session", cloudflareAccess.login);
  app.delete("/access/session", cloudflareAccess.logout);
  app.patch("/access/settings", cloudflareAccess.requireApiAccess, (_req, res) => res.json({ ok: true }));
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
      ["POST", "/api/uploads"],
      ["PUT", "/api/uploads/upload_1/parts/1"],
      ["POST", "/api/uploads/upload_1/complete"],
      ["POST", "/api/findings/finding_1/repro-validation"]
    ]) {
      assert.equal((await fetch(`http://127.0.0.1:${address.port}${pathname}`, {
        method,
        headers: { Authorization: `Bearer ${apiToken}` }
      })).status, 200);
    }
    assert.equal((await fetch(`http://127.0.0.1:${address.port}/api/uploads`, {
      method: "POST",
      headers: { Authorization: "Bearer managed-submit-token-that-is-at-least-32-characters" }
    })).status, 200);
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
