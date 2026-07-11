import { strict as assert } from "node:assert";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import type { Settings } from "../../shared/types.js";
import { availablePort, jsonRequest, startTestServer, waitForServer } from "./self-check-utils.js";

const rootDir = path.resolve(import.meta.dirname, "../../..");
const dataDir = await mkdtemp(path.join(rootDir, "apps", "server", "access-check-"));
const port = await availablePort();
const baseUrl = `http://127.0.0.1:${port}`;
const apiToken = "test-service-token-that-is-at-least-32-characters";
const adminPassword = "correct horse battery staple";
const testServer = startTestServer(rootDir, {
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

  assert.deepEqual(await responseJson(`${baseUrl}/api/session`, { headers: { Cookie: cookie } }), {
    accessControl: true,
    authenticated: true
  });
  const browserSettings = await responseJson<Settings>(`${baseUrl}/api/settings`, { headers: { Cookie: cookie } });
  assert.equal(browserSettings.reproExecutionAvailable, false);
  assert.equal(browserSettings.localAuthBrowserAvailable, false);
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
