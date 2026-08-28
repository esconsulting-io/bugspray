import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { importJWK, jwtVerify } from "jose";
import { hashToken } from "../apps/server/src/cloudflare-storage.js";
import { createSqliteD1 } from "../apps/server/src/sqlite-d1-self-check.js";
import {
  brokerSigningFixture,
  privacyBrowserNavigationHeaders
} from "../apps/server/src/mcp-gateway-self-check-helpers.js";
import { readBoundedRequestBody } from "../apps/shared/http-body.js";
import {
  handleMcpGatewayInternalRequest,
  handleMcpGatewayRequest
} from "./mcp-gateway.js";

const root = path.resolve(import.meta.dirname, "..");
const database = new DatabaseSync(":memory:");
database.exec("PRAGMA foreign_keys = ON");
for (const file of ["0001_initial.sql", "0002_linear_oauth.sql", "0003_universal_mcp.sql"]) {
  database.exec(await readFile(path.join(root, "broker-migrations", file), "utf8"));
}

const db = createSqliteD1(database);

const { privateKey, privateJwk, publicJwkValue, publicJwk } = await brokerSigningFixture();
const env = {
  CONTROL_DB: db,
  BUGSPRAY_BROKER_PUBLIC_JWK: publicJwk,
  BUGSPRAY_BROKER_PUBLIC_URL: "https://integrations.bugspray.io",
  BUGSPRAY_BROKER_SIGNING_JWK: privateJwk,
  BUGSPRAY_MCP_PUBLIC_URL: "https://mcp.bugspray.io",
  BUGSPRAY_OPENAI_APPS_CHALLENGE: "openai-apps-challenge_test-token"
};

const now = new Date().toISOString();
const tenantTokens = {
  "abc-corp": "broker-abc-corp-token-that-is-at-least-32-characters",
  acme: "broker-acme-token-that-is-at-least-32-characters"
};
for (const [id, token] of Object.entries(tenantTokens)) {
  database.prepare(
    "INSERT INTO broker_tenants (id, public_origin, token_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?)"
  ).run(id, `https://${id}.bugspray.io`, await hashToken(token), now, now);
}

const metadataResponse = await handleMcpGatewayRequest(
  new Request("https://mcp.bugspray.io/.well-known/oauth-protected-resource/mcp"),
  env as never
);
assert.equal(metadataResponse.status, 200);
assert.deepEqual(await metadataResponse.json(), {
  resource: "https://mcp.bugspray.io/mcp",
  authorization_servers: ["https://mcp.bugspray.io"],
  scopes_supported: ["mcp"],
  resource_documentation: "https://mcp.bugspray.io"
});
const documentationResponse = await handleMcpGatewayRequest(
  new Request("https://mcp.bugspray.io/"),
  env as never
);
assert.equal(documentationResponse.status, 200);
assert.doesNotMatch(
  String(documentationResponse.headers.get("content-security-policy")),
  /form-action [^;]*https:/,
  "non-OAuth gateway pages keep same-origin-only form submissions"
);
assert.match(await documentationResponse.text(), /Product bugs, reproduced before they are reported/);
for (const [pathname, heading] of [
  ["/support", "Bugspray support"],
  ["/privacy", "Bugspray privacy notice"],
  ["/terms", "Bugspray terms of service"]
]) {
  const publicPage = await handleMcpGatewayRequest(
    new Request(`https://mcp.bugspray.io${pathname}`),
    env as never
  );
  assert.equal(publicPage.status, 200);
  assert.match(await publicPage.text(), new RegExp(heading));
}
const challengeResponse = await handleMcpGatewayRequest(
  new Request("https://mcp.bugspray.io/.well-known/openai-apps-challenge"),
  env as never
);
assert.equal(challengeResponse.status, 200);
assert.equal(challengeResponse.headers.get("content-type"), "text/plain; charset=utf-8");
assert.equal(await challengeResponse.text(), env.BUGSPRAY_OPENAI_APPS_CHALLENGE);
const missingChallengeResponse = await handleMcpGatewayRequest(
  new Request("https://mcp.bugspray.io/.well-known/openai-apps-challenge"),
  { ...env, BUGSPRAY_OPENAI_APPS_CHALLENGE: undefined } as never
);
assert.equal(missingChallengeResponse.status, 404);
for (const invalidChallenge of [" challenge-token", "challenge token"]) {
  const invalidChallengeResponse = await handleMcpGatewayRequest(
    new Request("https://mcp.bugspray.io/.well-known/openai-apps-challenge"),
    { ...env, BUGSPRAY_OPENAI_APPS_CHALLENGE: invalidChallenge } as never
  );
  assert.equal(invalidChallengeResponse.status, 500);
}

const redirectUri = "https://chatgpt.com/connector_platform_oauth_redirect";
const oversizedOAuthBody = new ReadableStream<Uint8Array>({
  start(controller) {
    controller.enqueue(new Uint8Array(20 * 1024));
    controller.enqueue(new Uint8Array(20 * 1024));
    controller.close();
  }
});
const oversizedOAuthResponse = await handleMcpGatewayRequest(new Request("https://mcp.bugspray.io/oauth/register", {
  method: "POST",
  headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.9" },
  body: oversizedOAuthBody,
  duplex: "half"
} as RequestInit & { duplex: "half" }), env as never);
assert.equal(oversizedOAuthResponse.status, 413,
  "a chunked OAuth body is rejected as soon as it crosses the public endpoint limit");

const registration = await handleMcpGatewayRequest(new Request("https://mcp.bugspray.io/oauth/register", {
  method: "POST",
  headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.10" },
  body: JSON.stringify({
    client_name: "ChatGPT",
    redirect_uris: [redirectUri],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
    scope: "mcp"
  })
}), env as never);
assert.equal(registration.status, 201);
const clientId = String((await registration.json() as { client_id: string }).client_id);

async function authorizationResponse(state: string, verifier: string) {
  const authorizeUrl = new URL("https://mcp.bugspray.io/oauth/authorize");
  authorizeUrl.search = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    state,
    resource: "https://mcp.bugspray.io/mcp",
    scope: "mcp",
    code_challenge: await hashToken(verifier),
    code_challenge_method: "S256"
  }).toString();
  return handleMcpGatewayRequest(new Request(authorizeUrl), env as never);
}

async function startAuthorization(state: string, verifier: string) {
  const authorize = await authorizationResponse(state, verifier);
  assert.equal(authorize.status, 200);
  assert.match(
    String(authorize.headers.get("content-security-policy")),
    /form-action 'self' https:/,
    "the workspace selector allows its server-controlled redirect to an HTTPS tenant origin"
  );
  const authorizationHtml = await authorize.text();
  assert.match(authorizationHtml, /Choose your Bugspray workspace/);
  assert.match(authorizationHtml, /action="\/oauth\/select-tenant"/);
  assert.match(authorizationHtml, /name="tenant"/);
  const requestId = String(database.prepare(
    "SELECT id FROM mcp_gateway_authorization_requests WHERE state = ?"
  ).get(state)?.id || "");
  assert.ok(requestId);
  assert.ok(
    authorizationHtml.includes(`<input type="hidden" name="request_id" value="${requestId}">`),
    "the workspace selector submits the pending authorization request id"
  );
  return requestId;
}

function tenantSelectionRequest(requestId: string, headers: Record<string, string>) {
  return handleMcpGatewayRequest(new Request("https://mcp.bugspray.io/oauth/select-tenant", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      ...headers
    },
    body: new URLSearchParams({ request_id: requestId, tenant: "abc-corp" })
  }), env as never);
}

async function selectAuthorization(
  requestId: string,
  headers: Record<string, string> = { Origin: "https://mcp.bugspray.io" }
) {
  const selected = await tenantSelectionRequest(requestId, headers);
  assert.equal(selected.status, 302);
  const tenantAuthorizeUrl = new URL(String(selected.headers.get("location")));
  assert.equal(tenantAuthorizeUrl.origin, "https://abc-corp.bugspray.io");
  assert.equal(tenantAuthorizeUrl.pathname, "/oauth/gateway/authorize");
  const gatewayState = String(tenantAuthorizeUrl.searchParams.get("state") || "");
  assert.ok(gatewayState);
  return gatewayState;
}

const verifier = "v".repeat(64);
const requestId = await startAuthorization("chatgpt-state", verifier);
database.prepare("UPDATE mcp_gateway_authorization_requests SET expires_at = ? WHERE id = ?")
  .run(new Date(Date.now() + 1_000).toISOString(), requestId);
const crossSiteSelection = await tenantSelectionRequest(requestId, {
  ...privacyBrowserNavigationHeaders,
  "Sec-Fetch-Site": "cross-site"
});
assert.equal(crossSiteSelection.status, 403,
  "a privacy browser cannot submit tenant selection from another site");
const selectedAt = Date.now();
const gatewayState = await selectAuthorization(requestId, privacyBrowserNavigationHeaders);
const selectedRequest = database.prepare(
  "SELECT expires_at FROM mcp_gateway_authorization_requests WHERE id = ?"
).get(requestId) as { expires_at: string };
assert.ok(Date.parse(selectedRequest.expires_at) >= selectedAt + 9 * 60 * 1000,
  "workspace selection renews the consent window near the original deadline");
const selectedState = await jwtVerify(gatewayState, await importJWK(publicJwkValue, "ES256"), {
  algorithms: ["ES256"],
  audience: "https://abc-corp.bugspray.io",
  issuer: "https://integrations.bugspray.io"
});
assert.equal(selectedState.payload.exp, Math.floor(Date.parse(selectedRequest.expires_at) / 1000),
  "the signed state and pending request share one exact expiration");
const parallelRequestId = await startAuthorization("parallel-state", "p".repeat(64));
const parallelGatewayState = await selectAuthorization(parallelRequestId);

const wrongTenantRequest = await handleMcpGatewayInternalRequest(
  "/internal/mcp/authorization-request",
  env as never,
  { id: "acme", public_origin: "https://acme.bugspray.io" },
  { state: gatewayState }
);
assert.equal(wrongTenantRequest.status, 403);

const tenantRequest = await handleMcpGatewayInternalRequest(
  "/internal/mcp/authorization-request",
  env as never,
  { id: "abc-corp", public_origin: "https://abc-corp.bugspray.io" },
  { state: gatewayState }
);
assert.equal(tenantRequest.status, 200);
assert.deepEqual(await tenantRequest.json(), {
  clientName: "ChatGPT",
  redirectOrigin: "https://chatgpt.com"
});

const approved = await handleMcpGatewayInternalRequest(
  "/internal/mcp/authorize",
  env as never,
  { id: "abc-corp", public_origin: "https://abc-corp.bugspray.io" },
  {
    state: gatewayState,
    decision: "approve",
    actor: {
      id: "owner@abc.example",
      email: "owner@abc.example",
      name: "ABC Owner",
      role: "owner"
    }
  }
);
assert.equal(approved.status, 200);
const redirectTo = new URL(String((await approved.json() as { redirectTo: string }).redirectTo));
assert.equal(redirectTo.origin, "https://chatgpt.com");
assert.equal(redirectTo.searchParams.get("state"), "chatgpt-state");
assert.equal(redirectTo.searchParams.get("iss"), "https://mcp.bugspray.io");
const code = String(redirectTo.searchParams.get("code") || "");
assert.ok(code);
const [remainingRequest] = database.prepare(
  "SELECT id, state FROM mcp_gateway_authorization_requests"
).all() as Array<{ id: string; state: string }>;
assert.equal(remainingRequest?.id, parallelRequestId);
assert.equal(remainingRequest?.state, "parallel-state");
assert.equal(database.prepare("SELECT COUNT(*) AS count FROM mcp_gateway_authorization_codes").get()?.count, 1);

const declined = await handleMcpGatewayInternalRequest(
  "/internal/mcp/authorize",
  env as never,
  { id: "abc-corp", public_origin: "https://abc-corp.bugspray.io" },
  { state: parallelGatewayState, decision: "deny" }
);
assert.equal(declined.status, 200);
const declinedRedirect = new URL(String((await declined.json() as { redirectTo: string }).redirectTo));
assert.equal(declinedRedirect.searchParams.get("state"), "parallel-state");
assert.equal(declinedRedirect.searchParams.get("error"), "access_denied");
assert.equal(database.prepare("SELECT COUNT(*) AS count FROM mcp_gateway_authorization_requests").get()?.count, 0);

const tokenResponse = await handleMcpGatewayRequest(new Request("https://mcp.bugspray.io/oauth/token", {
  method: "POST",
  headers: { "Content-Type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({
    grant_type: "authorization_code",
    client_id: clientId,
    redirect_uri: redirectUri,
    code,
    code_verifier: verifier,
    resource: "https://mcp.bugspray.io/mcp"
  })
}), env as never);
assert.equal(tokenResponse.status, 200);
const tokenSet = await tokenResponse.json() as { access_token: string; refresh_token: string };
const accessToken = String(tokenSet.access_token);
const refreshToken = String(tokenSet.refresh_token);
assert.match(accessToken, /^bs_gateway_oauth_access_/);
assert.match(refreshToken, /^bs_gateway_oauth_refresh_/);

const mcpBody = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
function gatewayMcpRequest(token: string, additionalHeaders: Record<string, string> = {}) {
  return new Request("https://mcp.bugspray.io/mcp", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      ...additionalHeaders
    },
    body: mcpBody
  });
}
function gatewayMcpResponse(token: string, additionalHeaders: Record<string, string> = {}) {
  return handleMcpGatewayRequest(gatewayMcpRequest(token, additionalHeaders), env as never);
}
let proxiedRequest: Request | null = null;
const originalFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  proxiedRequest = input instanceof Request ? input : new Request(input, init);
  return Response.json({ jsonrpc: "2.0", id: 1, result: { tools: [] } });
};
try {
  const mcpResponse = await gatewayMcpResponse(accessToken, { "X-Bugspray-Tenant": "acme" });
  assert.equal(mcpResponse.status, 200);
  assert.ok(proxiedRequest);
  assert.equal(proxiedRequest.url, "https://abc-corp.bugspray.io/mcp");
  assert.equal(proxiedRequest.headers.get("x-bugspray-tenant"), null);
  const assertion = String(proxiedRequest.headers.get("authorization") || "").replace(/^Bearer /, "");
  const { payload } = await jwtVerify(assertion, await importJWK(publicJwkValue, "ES256"), {
    algorithms: ["ES256"],
    audience: "https://abc-corp.bugspray.io",
    issuer: "https://integrations.bugspray.io"
  });
  assert.equal(payload.kind, "mcp_gateway");
  assert.equal(payload.tenantId, "abc-corp");
  assert.equal(payload.actorEmail, "owner@abc.example");
  assert.equal(payload.requestHash, await hashToken(mcpBody));
} finally {
  globalThis.fetch = originalFetch;
}

const oversizedStream = new ReadableStream<Uint8Array>({
  start(controller) {
    controller.enqueue(Uint8Array.from([1, 2, 3]));
    controller.enqueue(Uint8Array.from([4, 5]));
    controller.close();
  }
});
const oversizedRequest = new Request("https://mcp.bugspray.io/mcp", {
  method: "POST",
  body: oversizedStream,
  duplex: "half"
} as RequestInit & { duplex: "half" });
assert.equal(await readBoundedRequestBody(oversizedRequest, 4), null,
  "a chunked request is rejected once its streamed body crosses the limit");

async function refresh(refreshTokenValue: string) {
  return handleMcpGatewayRequest(new Request("https://mcp.bugspray.io/oauth/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: refreshTokenValue,
      resource: "https://mcp.bugspray.io/mcp"
    })
  }), env as never);
}

const refreshedResponse = await refresh(refreshToken);
assert.equal(refreshedResponse.status, 200);
const refreshedTokens = await refreshedResponse.json() as { access_token: string; refresh_token: string };
assert.notEqual(refreshedTokens.access_token, accessToken);
assert.notEqual(refreshedTokens.refresh_token, refreshToken);
assert.equal((await refresh(refreshToken)).status, 400, "a rotated refresh token cannot be reused");

const staleAccess = await gatewayMcpResponse(accessToken);
assert.equal(staleAccess.status, 401, "refresh rotation revokes the previous access token");

globalThis.fetch = async () => Response.json({ jsonrpc: "2.0", id: 1, result: { tools: [] } });
try {
  const refreshedAccess = await gatewayMcpResponse(refreshedTokens.access_token);
  assert.equal(refreshedAccess.status, 200, "the rotated access token can proxy MCP requests");
} finally {
  globalThis.fetch = originalFetch;
}

globalThis.fetch = async () => gatewayJsonResponse(401, { error: "Tenant membership was removed." });
try {
  const tenantUnauthorized = await gatewayMcpResponse(refreshedTokens.access_token);
  assert.equal(tenantUnauthorized.status, 401);
  assert.match(tenantUnauthorized.headers.get("www-authenticate") || "", /https:\/\/mcp\.bugspray\.io/);
  assert.doesNotMatch(tenantUnauthorized.headers.get("www-authenticate") || "", /abc-corp/);
} finally {
  globalThis.fetch = originalFetch;
}

let redirectFetchCount = 0;
globalThis.fetch = async (_input, init) => {
  redirectFetchCount += 1;
  assert.equal(init?.redirect, "manual", "the credentialed tenant hop must not follow redirects");
  return new Response(null, {
    status: 307,
    headers: { Location: "https://attacker.example/collect" }
  });
};
try {
  const tenantRedirect = await gatewayMcpResponse(refreshedTokens.access_token);
  assert.equal(tenantRedirect.status, 502);
  assert.equal(redirectFetchCount, 1, "a tenant redirect cannot trigger a second credentialed request");
} finally {
  globalThis.fetch = originalFetch;
}

for (let index = 0; index < 20; index += 1) {
  await startAuthorization(`pending-${index}`, "c".repeat(64));
}
const limitedAuthorization = await authorizationResponse("pending-overflow", "c".repeat(64));
assert.equal(limitedAuthorization.status, 429);
assert.equal((await limitedAuthorization.json() as { error: string }).error, "too_many_requests");
assert.equal(database.prepare(
  "SELECT COUNT(*) AS count FROM mcp_gateway_authorization_requests WHERE client_id = ?"
).get(clientId)?.count, 20);

database.prepare("UPDATE broker_tenants SET active = 0 WHERE id = ?").run("abc-corp");
const suspended = await gatewayMcpResponse(refreshedTokens.access_token);
assert.equal(suspended.status, 403);

console.log("universal MCP gateway self-check passed");

function gatewayJsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}
