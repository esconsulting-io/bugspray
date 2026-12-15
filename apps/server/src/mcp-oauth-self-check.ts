import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  OAuthMetadataSchema,
  OAuthProtectedResourceMetadataSchema,
  OAuthTokensSchema
} from "@modelcontextprotocol/sdk/shared/auth.js";
import { hashToken, type BugsprayBindings, type SqlValue } from "./cloudflare-storage.js";
import {
  authenticateMcpOAuthToken,
  isMcpOAuthPath,
  mcpOAuthChallenge,
  pruneExpiredMcpOAuthGrants
} from "./mcp-oauth.js";
import { createWorkerApp, createWorkerMcpApiRequest } from "./worker-app.js";

const publicOrigin = "https://syncly.bugspray.io";
const resource = `${publicOrigin}/mcp`;
const rootDir = path.resolve(import.meta.dirname, "../../..");
const database = new DatabaseSync(":memory:");
database.exec("PRAGMA foreign_keys = ON");
for (const file of (await readdir(path.join(rootDir, "migrations"))).filter((name) => name.endsWith(".sql")).sort()) {
  database.exec(await readFile(path.join(rootDir, "migrations", file), "utf8"));
}

function boundStatement(sql: string, values: SqlValue[]) {
  const prepared = database.prepare(sql);
  return {
    first: async () => (prepared.get(...values) as Record<string, unknown> | undefined) || null,
    all: async () => ({ results: prepared.all(...values) as Record<string, unknown>[], success: true }),
    run: async () => {
      const result = prepared.run(...values);
      return { success: true, meta: { changes: Number(result.changes) }, results: [] };
    }
  };
}

let failBatchAfterStatements: number | null = null;
let beforeNextBatch: (() => void) | null = null;
const db = {
  prepare(sql: string) {
    return { bind: (...values: SqlValue[]) => boundStatement(sql, values) };
  },
  async batch(statements: Array<ReturnType<typeof boundStatement>>) {
    if (beforeNextBatch) {
      const callback = beforeNextBatch;
      beforeNextBatch = null;
      callback();
    }
    database.exec("BEGIN");
    try {
      const results = [];
      for (const statement of statements) {
        results.push(await statement.run());
        if (failBatchAfterStatements !== null && results.length >= failBatchAfterStatements) {
          failBatchAfterStatements = null;
          throw new Error("Injected D1 batch failure");
        }
      }
      database.exec("COMMIT");
      return results;
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
  }
};

const bindings = {
  ARTIFACTS: {},
  DB: db,
  REPRO_QUEUE: { async send() {} },
  BUGSPRAY_ADMIN_PASSWORD: "local-cloudflare-password",
  BUGSPRAY_DATA_KEY: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
  BUGSPRAY_HUMAN_AUTH_MODE: "password",
  BUGSPRAY_TENANT_ID: "syncly",
  BUGSPRAY_TENANT_NAME: "Syncly",
  QA_SUITE_PUBLIC_URL: publicOrigin,
  QA_SUITE_TOKEN: "local-cloudflare-token-at-least-32-characters"
} as unknown as BugsprayBindings;

assert.equal(isMcpOAuthPath("/.well-known/oauth-protected-resource"), true);
assert.equal(isMcpOAuthPath("/.well-known/oauth-authorization-server"), true);
assert.equal(isMcpOAuthPath("/oauth/register"), true);
assert.equal(isMcpOAuthPath("/oauth/authorize"), true);
assert.equal(isMcpOAuthPath("/oauth/authorization-request"), true);
assert.equal(isMcpOAuthPath("/oauth/token"), true);
assert.equal(isMcpOAuthPath("/findings"), false);
assert.equal(
  mcpOAuthChallenge(bindings),
  'Bearer resource_metadata="https://syncly.bugspray.io/.well-known/oauth-protected-resource/mcp", scope="mcp"'
);

const app = createWorkerApp(bindings, async () => {});
const server = app.listen(0, "127.0.0.1");
await once(server, "listening");
const address = server.address();
assert.ok(address && typeof address === "object");
const baseUrl = `http://127.0.0.1:${address.port}`;

try {
  const protectedResource = await responseJson(`${baseUrl}/.well-known/oauth-protected-resource`);
  assert.equal(OAuthProtectedResourceMetadataSchema.safeParse(protectedResource).success, true);
  assert.deepEqual(protectedResource, {
    resource,
    authorization_servers: [publicOrigin],
    scopes_supported: ["mcp"],
    resource_documentation: `${publicOrigin}/settings`
  });

  const authorizationServer = await responseJson(`${baseUrl}/.well-known/oauth-authorization-server`);
  assert.equal(OAuthMetadataSchema.safeParse(authorizationServer).success, true);
  assert.equal(authorizationServer.issuer, publicOrigin);
  assert.equal(authorizationServer.authorization_endpoint, `${publicOrigin}/oauth/authorize`);
  assert.equal(authorizationServer.token_endpoint, `${publicOrigin}/oauth/token`);
  assert.equal(authorizationServer.registration_endpoint, `${publicOrigin}/oauth/register`);
  assert.deepEqual(authorizationServer.code_challenge_methods_supported, ["S256"]);
  assert.deepEqual(authorizationServer.grant_types_supported, ["authorization_code", "refresh_token"]);

  const preflight = await fetch(`${baseUrl}/oauth/token`, { method: "OPTIONS" });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), "*");

  const invalidClient = await responseJson(`${baseUrl}/oauth/register`, jsonRequest("POST", {
    client_name: "Attacker",
    redirect_uris: ["https://attacker.example/callback#token-leak"],
    token_endpoint_auth_method: "none"
  }), 400);
  assert.equal(invalidClient.error, "invalid_redirect_uri");

  const confidentialClient = await responseJson(`${baseUrl}/oauth/register`, jsonRequest("POST", {
    client_name: "Confidential client",
    redirect_uris: ["https://client.example/callback"],
    token_endpoint_auth_method: "client_secret_post"
  }), 400);
  assert.equal(confidentialClient.error, "invalid_client_metadata");

  const registeredRedirectUri = "http://127.0.0.1/callback/bugspray";
  const redirectUri = "http://127.0.0.1:4567/callback/bugspray";
  const client = await responseJson(`${baseUrl}/oauth/register`, jsonRequest("POST", {
    client_name: "Codex",
    redirect_uris: [registeredRedirectUri],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none"
  }), 201);
  assert.match(String(client.client_id), /^client_/);
  assert.equal(client.token_endpoint_auth_method, "none");
  assert.deepEqual(client.redirect_uris, [registeredRedirectUri]);

  const login = await fetch(`${baseUrl}/api/session`, jsonRequest("POST", {
    password: bindings.BUGSPRAY_ADMIN_PASSWORD
  }));
  assert.equal(login.status, 200);
  const cookie = login.headers.get("set-cookie")?.split(";", 1)[0];
  assert.ok(cookie);

  const verifier = randomBytes(48).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const authorizeUrl = new URL(`${baseUrl}/oauth/authorize`);
  authorizeUrl.search = new URLSearchParams({
    response_type: "code",
    client_id: String(client.client_id),
    redirect_uri: redirectUri,
    state: "codex-state",
    code_challenge: challenge,
    code_challenge_method: "S256",
    scope: "mcp",
    resource
  }).toString();

  const unauthenticated = await fetch(authorizeUrl, { redirect: "manual" });
  assert.equal(unauthenticated.status, 302);
  const signInLocation = new URL(unauthenticated.headers.get("location")!, publicOrigin);
  assert.equal(signInLocation.pathname, "/");
  assert.equal(signInLocation.searchParams.get("oauth_return"), `${authorizeUrl.pathname}${authorizeUrl.search}`);

  const requestsBeforeInvalidRedirect = Number(database.prepare(
    "SELECT COUNT(*) AS count FROM mcp_oauth_authorization_requests"
  ).get()?.count || 0);
  for (const invalidRedirectUri of [
    "https://attacker.example/callback",
    "http://127.0.0.1:4567/different-path"
  ]) {
    const invalidRedirectAuthorizeUrl = new URL(authorizeUrl);
    invalidRedirectAuthorizeUrl.searchParams.set("redirect_uri", invalidRedirectUri);
    const invalidRedirectResponse: Response = await fetch(invalidRedirectAuthorizeUrl, { headers: { Cookie: cookie } });
    assert.equal(invalidRedirectResponse.status, 400);
    assert.equal((await invalidRedirectResponse.json() as Record<string, unknown>).error, "invalid_redirect_uri");
  }
  assert.equal(Number(database.prepare(
    "SELECT COUNT(*) AS count FROM mcp_oauth_authorization_requests"
  ).get()?.count || 0), requestsBeforeInvalidRedirect);

  const invalidScopeUrl = new URL(authorizeUrl);
  invalidScopeUrl.searchParams.set("scope", "findings");
  const invalidScope = await fetch(invalidScopeUrl, { headers: { Cookie: cookie }, redirect: "manual" });
  assert.equal(invalidScope.status, 302);
  const invalidScopeLocation = new URL(invalidScope.headers.get("location")!);
  assert.equal(invalidScopeLocation.searchParams.get("error"), "invalid_scope");
  assert.equal(invalidScopeLocation.searchParams.get("state"), "codex-state");

  const consent = await fetch(authorizeUrl, { headers: { Cookie: cookie }, redirect: "manual" });
  assert.equal(consent.status, 302);
  const consentLocation = new URL(consent.headers.get("location")!, baseUrl);
  assert.equal(consentLocation.pathname, "/oauth/consent");
  const requestId = consentLocation.searchParams.get("request_id");
  assert.match(requestId || "", /^oauth_request_/);
  assert.deepEqual(await responseJson(
    `${baseUrl}/oauth/authorization-request?request_id=${encodeURIComponent(requestId!)}`,
    { headers: { Cookie: cookie } }
  ), {
    requestId,
    clientName: "Codex",
    redirectOrigin: "http://127.0.0.1:4567",
    actorName: "password-admin",
    actorRole: "owner",
    tenantName: "Syncly"
  });

  const denied = await fetch(`${baseUrl}/oauth/authorize`, formRequest({
    request_id: requestId!,
    decision: "deny"
  }, cookie));
  assert.equal(denied.status, 302);
  const deniedLocation = new URL(denied.headers.get("location")!);
  assert.equal(deniedLocation.searchParams.get("error"), "access_denied");
  assert.equal(deniedLocation.searchParams.get("state"), "codex-state");

  const secondConsent = await fetch(authorizeUrl, { headers: { Cookie: cookie }, redirect: "manual" });
  const secondConsentLocation = new URL(secondConsent.headers.get("location")!, baseUrl);
  const approvedRequestId = secondConsentLocation.searchParams.get("request_id");
  assert.ok(approvedRequestId);
  const crossOriginApproval = await fetch(`${baseUrl}/oauth/authorize`, {
    method: "POST",
    redirect: "manual",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Cookie: cookie,
      Origin: "https://attacker.example"
    },
    body: new URLSearchParams({ request_id: approvedRequestId, decision: "approve" })
  });
  assert.equal(crossOriginApproval.status, 403);
  failBatchAfterStatements = 1;
  const interruptedApproval = await responseJson(`${baseUrl}/oauth/authorize`, formRequest({
    request_id: approvedRequestId,
    decision: "approve"
  }, cookie), 500);
  assert.equal(interruptedApproval.error, "server_error");
  const approved = await fetch(`${baseUrl}/oauth/authorize`, formRequest({
    request_id: approvedRequestId,
    decision: "approve"
  }, cookie));
  assert.equal(approved.status, 302);
  const approvedLocation = new URL(approved.headers.get("location")!);
  assert.equal(approvedLocation.searchParams.get("state"), "codex-state");
  const code = approvedLocation.searchParams.get("code");
  assert.ok(code);

  const wrongVerifier = randomBytes(48).toString("base64url");
  const rejectedPkce = await responseJson(`${baseUrl}/oauth/token`, formRequest({
    grant_type: "authorization_code",
    client_id: String(client.client_id),
    code,
    redirect_uri: redirectUri,
    code_verifier: wrongVerifier,
    resource
  }), 400);
  assert.equal(rejectedPkce.error, "invalid_grant");

  failBatchAfterStatements = 1;
  const interruptedTokenExchange = await responseJson(`${baseUrl}/oauth/token`, formRequest({
    grant_type: "authorization_code",
    client_id: String(client.client_id),
    code,
    redirect_uri: redirectUri,
    code_verifier: verifier,
    resource
  }), 500);
  assert.equal(interruptedTokenExchange.error, "server_error");

  const token = await responseJson(`${baseUrl}/oauth/token`, formRequest({
    grant_type: "authorization_code",
    client_id: String(client.client_id),
    code,
    redirect_uri: redirectUri,
    code_verifier: verifier,
    resource
  }));
  assert.equal(token.token_type, "Bearer");
  assert.equal(token.scope, "mcp");
  assert.equal(token.expires_in, 3600);
  assert.match(String(token.access_token), /^bs_oauth_access_/);
  assert.match(String(token.refresh_token), /^bs_oauth_refresh_/);
  assert.equal(OAuthTokensSchema.safeParse(token).success, true);

  const passwordIdentity = await authenticateMcpOAuthToken(bindings, String(token.access_token));
  assert.match(passwordIdentity?.id || "", new RegExp(`^oauth:${client.client_id}:password-admin:`));
  assert.equal(passwordIdentity?.email, "");
  assert.equal(passwordIdentity?.name, "password-admin via Codex");
  assert.equal(passwordIdentity?.role, "owner");

  const replay = await responseJson(`${baseUrl}/oauth/token`, formRequest({
    grant_type: "authorization_code",
    client_id: String(client.client_id),
    code,
    redirect_uri: redirectUri,
    code_verifier: verifier,
    resource
  }), 400);
  assert.equal(replay.error, "invalid_grant");

  database.prepare("UPDATE mcp_oauth_access_tokens SET expires_at = ? WHERE token_hash = ?").run(
    new Date(Date.now() - 1_000).toISOString(),
    await hashToken(String(token.access_token))
  );
  database.prepare(
    `INSERT INTO mcp_oauth_clients
      (client_id, client_name, redirect_uris, grant_types, response_types, last_used_at, created_at)
     VALUES ('client_abandoned', 'Abandoned client', '["https://abandoned.example/callback"]',
             '["authorization_code"]', '["code"]', ?, ?)`
  ).run(
    new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString(),
    new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString()
  );
  await pruneExpiredMcpOAuthGrants(bindings);
  assert.equal(database.prepare(
    "SELECT COUNT(*) AS count FROM mcp_oauth_access_tokens WHERE token_hash = ?"
  ).get(await hashToken(String(token.access_token)))?.count, 0);
  assert.equal(database.prepare(
    "SELECT COUNT(*) AS count FROM mcp_oauth_refresh_tokens WHERE token_hash = ?"
  ).get(await hashToken(String(token.refresh_token)))?.count, 1);
  assert.equal(database.prepare(
    "SELECT COUNT(*) AS count FROM mcp_oauth_clients WHERE client_id = 'client_abandoned'"
  ).get()?.count, 0);

  failBatchAfterStatements = 2;
  const interruptedRefresh = await responseJson(`${baseUrl}/oauth/token`, formRequest({
    grant_type: "refresh_token",
    client_id: String(client.client_id),
    refresh_token: String(token.refresh_token),
    scope: "mcp",
    resource
  }), 500);
  assert.equal(interruptedRefresh.error, "server_error");

  const concurrentRefreshes = await Promise.all(Array.from({ length: 2 }, () =>
    fetch(`${baseUrl}/oauth/token`, formRequest({
      grant_type: "refresh_token",
      client_id: String(client.client_id),
      refresh_token: String(token.refresh_token),
      scope: "mcp",
      resource
    }))
  ));
  assert.deepEqual(concurrentRefreshes.map((response) => response.status).sort(), [200, 400]);
  const refreshed = await concurrentRefreshes.find((response) => response.status === 200)!.json() as Record<string, unknown>;
  const concurrentReplay = await concurrentRefreshes.find((response) => response.status === 400)!.json() as Record<string, unknown>;
  assert.equal(concurrentReplay.error, "invalid_grant");
  assert.notEqual(refreshed.access_token, token.access_token);
  assert.notEqual(refreshed.refresh_token, token.refresh_token);
  assert.equal(await authenticateMcpOAuthToken(bindings, String(token.access_token)), null);
  assert.ok(await authenticateMcpOAuthToken(bindings, String(refreshed.access_token)));
  bindings.BUGSPRAY_ADMIN_PASSWORD = "rotated-local-cloudflare-password";
  assert.equal(await authenticateMcpOAuthToken(bindings, String(refreshed.access_token)), null);
  bindings.BUGSPRAY_ADMIN_PASSWORD = "local-cloudflare-password";
  assert.ok(await authenticateMcpOAuthToken(bindings, String(refreshed.access_token)));

  const refreshReplay = await responseJson(`${baseUrl}/oauth/token`, formRequest({
    grant_type: "refresh_token",
    client_id: String(client.client_id),
    refresh_token: String(token.refresh_token),
    resource
  }), 400);
  assert.equal(refreshReplay.error, "invalid_grant");

  const memberAccessToken = "bs_oauth_access_member_1234567890123456789012345678901234567890";
  const timestamp = new Date().toISOString();
  database.prepare(
    "INSERT INTO tenant_memberships (email, role, created_at, updated_at) VALUES (?, 'reviewer', ?, ?)"
  ).run("reviewer@example.com", timestamp, timestamp);
  database.prepare(
    `INSERT INTO mcp_oauth_access_tokens
      (token_hash, grant_hash, client_id, actor_id, actor_email, actor_name, resource, scope, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'mcp', ?, ?)`
  ).run(
    await hashToken(memberAccessToken),
    await hashToken("member-authorization-grant"),
    String(client.client_id),
    "access-reviewer",
    "reviewer@example.com",
    "Review User",
    resource,
    new Date(Date.now() + 60_000).toISOString(),
    timestamp
  );
  const memberIdentity = await authenticateMcpOAuthToken(bindings, memberAccessToken);
  assert.deepEqual(memberIdentity, {
    id: `oauth:${client.client_id}:access-reviewer`,
    email: "reviewer@example.com",
    name: "Review User via Codex",
    role: "reviewer"
  });
  const reviewerApi = createWorkerMcpApiRequest(bindings, undefined, memberIdentity!.role);
  await reviewerApi("/ingestion-stats");
  await assert.rejects(
    () => reviewerApi("/discovery-sessions", { method: "POST", body: "{}" }),
    /reviewer bugspray role cannot perform POST \/api\/discovery-sessions/
  );
  const link = (githubUserId: unknown) => fetch(`${baseUrl}/api/members/reviewer%40example.com/github`, {
    method: "PUT", headers: { Cookie: cookie, Origin: publicOrigin, "Content-Type": "application/json" },
    body: JSON.stringify({ githubUserId })
  });
  const linked = () => database.prepare("SELECT github_user_id FROM preflight_members WHERE workspace_id='syncly'").get()?.github_user_id;
  assert.equal((await link("untrusted-login")).status, 400);
  assert.equal((await link(42)).status, 200);
  assert.equal(linked(), 42);
  assert.equal((await link(null)).status, 200);
  assert.equal(linked(), undefined);
  assert.equal((await link(43)).status, 200);
  const deleteMember = await fetch(`${baseUrl}/api/members/reviewer%40example.com`, {
    method: "DELETE",
    headers: { Cookie: cookie, Origin: publicOrigin }
  });
  assert.equal(deleteMember.status, 200, await deleteMember.clone().text());
  assert.equal(linked(), undefined, "rejoining must not restore a previous GitHub link");
  assert.equal(await authenticateMcpOAuthToken(bindings, memberAccessToken), null);
  const readdedAt = new Date().toISOString();
  database.prepare(
    "INSERT INTO tenant_memberships (email, role, created_at, updated_at) VALUES (?, 'reviewer', ?, ?)"
  ).run("reviewer@example.com", readdedAt, readdedAt);
  assert.equal(await authenticateMcpOAuthToken(bindings, memberAccessToken), null);

  const codeOnlyClient = await responseJson(`${baseUrl}/oauth/register`, jsonRequest("POST", {
    client_name: "Code-only client",
    redirect_uris: ["http://127.0.0.1/callback/code-only"],
    grant_types: ["authorization_code"],
    response_types: ["code"],
    token_endpoint_auth_method: "none"
  }), 201);
  const codeOnlyVerifier = randomBytes(48).toString("base64url");
  const codeOnlyChallenge = createHash("sha256").update(codeOnlyVerifier).digest("base64url");
  const codeOnlyCode = "bs_oauth_code_code_only_123456789012345678901234567890123456";
  const codeOnlyRedirect = "http://127.0.0.1:7777/callback/code-only";
  database.prepare(
    `INSERT INTO mcp_oauth_authorization_codes
      (code_hash, client_id, actor_id, actor_email, actor_name, redirect_uri, resource, scope,
       code_challenge, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'mcp', ?, ?, ?)`
  ).run(
    await hashToken(codeOnlyCode),
    String(codeOnlyClient.client_id),
    "access-reviewer",
    "reviewer@example.com",
    "Review User",
    codeOnlyRedirect,
    resource,
    codeOnlyChallenge,
    new Date(Date.now() + 60_000).toISOString(),
    readdedAt
  );
  const codeOnlyResponses = await Promise.all(Array.from({ length: 2 }, () =>
    fetch(`${baseUrl}/oauth/token`, formRequest({
      grant_type: "authorization_code",
      client_id: String(codeOnlyClient.client_id),
      code: codeOnlyCode,
      redirect_uri: codeOnlyRedirect,
      code_verifier: codeOnlyVerifier,
      resource
    }))
  ));
  assert.deepEqual(codeOnlyResponses.map((response) => response.status).sort(), [200, 400]);
  const codeOnlyToken = await codeOnlyResponses.find((response) => response.status === 200)!.json() as Record<string, unknown>;
  assert.equal(codeOnlyToken.refresh_token, undefined);
  assert.equal(
    (await codeOnlyResponses.find((response) => response.status === 400)!.json() as Record<string, unknown>).error,
    "invalid_grant"
  );
  assert.equal((await authenticateMcpOAuthToken(bindings, String(codeOnlyToken.access_token)))?.role, "reviewer");

  const racedCode = "bs_oauth_code_membership_race_123456789012345678901234567890";
  const racedCodeHash = await hashToken(racedCode);
  database.prepare(
    `INSERT INTO mcp_oauth_authorization_codes
      (code_hash, client_id, actor_id, actor_email, actor_name, redirect_uri, resource, scope,
       code_challenge, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'mcp', ?, ?, ?)`
  ).run(
    racedCodeHash,
    String(codeOnlyClient.client_id),
    "access-reviewer",
    "reviewer@example.com",
    "Review User",
    codeOnlyRedirect,
    resource,
    codeOnlyChallenge,
    new Date(Date.now() + 60_000).toISOString(),
    readdedAt
  );
  beforeNextBatch = () => {
    database.prepare("DELETE FROM tenant_memberships WHERE email = ? COLLATE NOCASE").run("reviewer@example.com");
    database.prepare("DELETE FROM mcp_oauth_authorization_codes WHERE code_hash = ?").run(racedCodeHash);
  };
  const racedExchange = await responseJson(`${baseUrl}/oauth/token`, formRequest({
    grant_type: "authorization_code",
    client_id: String(codeOnlyClient.client_id),
    code: racedCode,
    redirect_uri: codeOnlyRedirect,
    code_verifier: codeOnlyVerifier,
    resource
  }), 400);
  assert.equal(racedExchange.error, "invalid_grant");
  const restoredAt = new Date().toISOString();
  database.prepare(
    "INSERT INTO tenant_memberships (email, role, created_at, updated_at) VALUES (?, 'reviewer', ?, ?)"
  ).run("reviewer@example.com", restoredAt, restoredAt);
  const racedReplay = await responseJson(`${baseUrl}/oauth/token`, formRequest({
    grant_type: "authorization_code",
    client_id: String(codeOnlyClient.client_id),
    code: racedCode,
    redirect_uri: codeOnlyRedirect,
    code_verifier: codeOnlyVerifier,
    resource
  }), 400);
  assert.equal(racedReplay.error, "invalid_grant");

  database.prepare("DELETE FROM mcp_oauth_registration_attempts").run();
  const burstResponses = await Promise.all(Array.from({ length: 25 }, (_, index) =>
    fetch(`${baseUrl}/oauth/register`, jsonRequest("POST", {
      client_name: `Burst client ${index}`,
      redirect_uris: [`http://127.0.0.1:${5000 + index}/callback`],
      token_endpoint_auth_method: "none"
    }))
  ));
  assert.equal(burstResponses.filter((response) => response.status === 201).length, 20);
  assert.equal(burstResponses.filter((response) => response.status === 429).length, 5);
  assert.equal(burstResponses.find((response) => response.status === 429)?.headers.get("retry-after"), "3600");
  assert.equal(
    (await burstResponses.find((response) => response.status === 429)!.json() as Record<string, unknown>).error,
    "too_many_requests"
  );

  database.prepare("DELETE FROM mcp_oauth_registration_attempts").run();
  const registeredAt = Date.now();
  const insertAttempt = database.prepare(
    "INSERT INTO mcp_oauth_registration_attempts (id, client_key, registered_at) VALUES (?, ?, ?)"
  );
  for (let index = 0; index < 200; index += 1) {
    insertAttempt.run(`tenant_limit_${index}`, `address_${index}`, registeredAt);
  }
  const tenantRateLimited = await fetch(`${baseUrl}/oauth/register`, jsonRequest("POST", {
    client_name: "Tenant limit client",
    redirect_uris: ["http://127.0.0.1:9999/callback"],
    token_endpoint_auth_method: "none"
  }));
  assert.equal(tenantRateLimited.status, 429);
} finally {
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

console.log("MCP OAuth self-check passed");

function jsonRequest(method: string, body: unknown): RequestInit {
  return {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  };
}

function formRequest(values: Record<string, string>, cookie?: string): RequestInit {
  return {
    method: "POST",
    redirect: "manual",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      ...(cookie ? { Cookie: cookie, Origin: publicOrigin } : {})
    },
    body: new URLSearchParams(values)
  };
}

async function responseJson(url: string, init?: RequestInit, expectedStatus = 200) {
  const response = await fetch(url, init);
  assert.equal(response.status, expectedStatus, `${init?.method || "GET"} ${url}: ${await response.clone().text()}`);
  return await response.json() as Record<string, unknown>;
}
