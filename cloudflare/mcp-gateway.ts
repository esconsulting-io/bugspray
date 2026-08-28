import { jwtVerify, SignJWT } from "jose";
import { sha256Base64Url } from "../apps/shared/crypto.js";
import { isSameOriginFormSubmission } from "../apps/shared/form-submission.js";
import { readBoundedRequestBody } from "../apps/shared/http-body.js";
import * as oauth from "../apps/shared/mcp-oauth.js";
import { isTenantRole, type TenantRole } from "../apps/shared/types.js";
import {
  first,
  hashToken,
  run,
  statement
} from "../apps/server/src/cloudflare-storage.js";
import { makeId, nowIso } from "../apps/server/src/utils.js";
import { importBrokerSigningKeys } from "./broker-signing.js";

export type McpGatewayBindings = {
  CONTROL_DB: D1Database;
  BUGSPRAY_BROKER_PUBLIC_JWK: string;
  BUGSPRAY_BROKER_PUBLIC_URL: string;
  BUGSPRAY_BROKER_SIGNING_JWK: string;
  BUGSPRAY_MCP_PUBLIC_URL: string;
  CF_ACCESS_CLIENT_ID?: string;
  CF_ACCESS_CLIENT_SECRET?: string;
};

export type McpGatewayTenant = {
  id: string;
  public_origin: string;
};

type GatewayActor = {
  id: string;
  email: string;
  name: string;
  role: TenantRole;
};

type GatewayAuthorizationRequest = {
  id: string;
  client_id: string;
  client_name: string;
  tenant_id: string | null;
  redirect_uri: string;
  state: string | null;
  resource: string;
  scope: string;
  code_challenge: string;
};

type GatewayGrant = {
  client_id: string;
  tenant_id: string;
  actor_id: string;
  actor_email: string;
  actor_name: string;
  actor_role: TenantRole;
  redirect_uri: string;
  resource: string;
  scope: string;
  code_challenge: string;
};

type GatewayRefreshGrant = Omit<GatewayGrant, "redirect_uri" | "code_challenge"> & {
  access_token_hash: string;
};

type GatewayAccessGrant = Omit<GatewayGrant, "redirect_uri" | "code_challenge"> & {
  token_hash: string;
  client_name: string;
  expires_at: string;
  revoked_at: string | null;
  last_used_at: string | null;
  tenant_active: number;
  public_origin: string;
};

const REGISTRATION_WINDOW_MS = 60 * 60 * 1000;
const MAX_REGISTRATIONS_PER_WINDOW = 20;
const MAX_GATEWAY_REGISTRATIONS_PER_WINDOW = 200;
const MAX_PENDING_AUTHORIZATION_REQUESTS_PER_CLIENT = 20;
const MAX_GATEWAY_PENDING_AUTHORIZATION_REQUESTS = 4_000;
const MAX_MCP_REQUEST_BYTES = 40 * 1024 * 1024;
const GATEWAY_ASSERTION_TTL_SECONDS = 60;
const TENANT_RESPONSE_HEADERS_TIMEOUT_MS = 30_000;
const keyCache = new WeakMap<object, Promise<{ privateKey: CryptoKey; publicKey: CryptoKey }>>();

export function mcpGatewayProtectedResourceMetadata(env: McpGatewayBindings) {
  const origin = gatewayOrigin(env);
  return oauth.mcpProtectedResourceMetadata(origin, origin);
}

export function mcpGatewayAuthorizationServerMetadata(env: McpGatewayBindings) {
  return oauth.mcpAuthorizationServerMetadata(gatewayOrigin(env));
}

export function mcpGatewayChallenge(env: McpGatewayBindings) {
  return oauth.mcpChallenge(gatewayOrigin(env));
}

export async function handleMcpGatewayRequest(
  request: Request,
  env: McpGatewayBindings,
  context?: Pick<ExecutionContext, "waitUntil">
): Promise<Response> {
  try {
    const url = new URL(request.url);
    if (url.origin !== gatewayOrigin(env)) {
      return gatewayJson(421, { error: "The request host does not match the Bugspray MCP gateway." });
    }
    if (request.method === "OPTIONS") return gatewayCors(new Response(null, { status: 204 }));
    if (request.method === "GET" && [
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-protected-resource/mcp"
    ].includes(url.pathname)) {
      return gatewayCors(gatewayJson(200, mcpGatewayProtectedResourceMetadata(env)));
    }
    if (request.method === "GET" && url.pathname === "/.well-known/oauth-authorization-server") {
      return gatewayCors(gatewayJson(200, mcpGatewayAuthorizationServerMetadata(env)));
    }
    if (request.method === "GET" && url.pathname === "/") {
      return gatewayHtml(200, gatewayDocumentationPage());
    }
    if (request.method === "POST" && url.pathname === "/oauth/register") {
      return gatewayCors(await registerClient(request, env));
    }
    if (request.method === "GET" && url.pathname === "/oauth/authorize") {
      return await beginAuthorization(url, env);
    }
    if (request.method === "POST" && url.pathname === "/oauth/select-tenant") {
      return await selectTenant(request, env);
    }
    if (request.method === "POST" && url.pathname === "/oauth/token") {
      return gatewayCors(await exchangeToken(request, env));
    }
    if (url.pathname === "/mcp") return await proxyMcp(request, env, context);
    if (request.method === "GET" && url.pathname === "/health") {
      return gatewayJson(200, { ok: true, service: "bugspray-mcp-gateway" });
    }
    return gatewayJson(404, { error: "MCP gateway route not found." });
  } catch (error) {
    if (error instanceof oauth.OAuthError) {
      return gatewayJson(error.status, { error: error.code, error_description: error.message });
    }
    console.error("Universal MCP gateway request failed", error);
    return gatewayJson(500, {
      error: "server_error",
      error_description: "Bugspray could not complete the MCP gateway request."
    });
  }
}

export async function handleMcpGatewayInternalRequest(
  pathname: string,
  env: McpGatewayBindings,
  tenant: McpGatewayTenant,
  body: Record<string, unknown>
): Promise<Response> {
  try {
    if (pathname === "/internal/mcp/authorization-request") {
      const pending = await authorizedTenantRequest(env, tenant, requiredBoundedString(body.state, "state", 8_192));
      return gatewayJson(200, {
        clientName: pending.client_name,
        redirectOrigin: new URL(pending.redirect_uri).origin
      });
    }
    if (pathname === "/internal/mcp/authorize") {
      return gatewayJson(200, await authorizeTenantActor(env, tenant, body));
    }
    return gatewayJson(404, { error: "MCP gateway internal route not found." });
  } catch (error) {
    if (error instanceof oauth.OAuthError) {
      return gatewayJson(error.status, { error: error.code, error_description: error.message });
    }
    console.error("Universal MCP gateway internal request failed", error);
    return gatewayJson(500, { error: "The MCP gateway could not complete the tenant request." });
  }
}

export async function pruneExpiredMcpGatewayGrants(env: McpGatewayBindings, timestamp = nowIso()) {
  await env.CONTROL_DB.batch([
    statement(env.CONTROL_DB, "DELETE FROM mcp_gateway_authorization_requests WHERE expires_at <= ?", [timestamp]),
    statement(env.CONTROL_DB, "DELETE FROM mcp_gateway_authorization_codes WHERE expires_at <= ?", [timestamp]),
    statement(env.CONTROL_DB, "DELETE FROM mcp_gateway_refresh_tokens WHERE expires_at <= ?", [timestamp]),
    statement(env.CONTROL_DB, "DELETE FROM mcp_gateway_access_tokens WHERE expires_at <= ?", [timestamp]),
    statement(
      env.CONTROL_DB,
      "DELETE FROM mcp_gateway_registration_attempts WHERE registered_at < ?",
      [Date.parse(timestamp) - REGISTRATION_WINDOW_MS]
    ),
    statement(
      env.CONTROL_DB,
      `DELETE FROM mcp_gateway_clients
       WHERE last_used_at <= ?
         AND NOT EXISTS (SELECT 1 FROM mcp_gateway_authorization_requests WHERE client_id = mcp_gateway_clients.client_id)
         AND NOT EXISTS (SELECT 1 FROM mcp_gateway_authorization_codes WHERE client_id = mcp_gateway_clients.client_id)
         AND NOT EXISTS (SELECT 1 FROM mcp_gateway_access_tokens WHERE client_id = mcp_gateway_clients.client_id)
         AND NOT EXISTS (SELECT 1 FROM mcp_gateway_refresh_tokens WHERE client_id = mcp_gateway_clients.client_id)`,
      [new Date(Date.parse(timestamp) - oauth.INACTIVE_CLIENT_TTL_MS).toISOString()]
    )
  ]);
}

async function registerClient(request: Request, env: McpGatewayBindings) {
  const registration = oauth.validatedClientRegistration(await boundedJson(request));
  const { clientName, redirectUris, grantTypes, responseTypes, scope } = registration;
  const registeredAt = Date.now();
  const clientKey = await hashToken(request.headers.get("cf-connecting-ip") || "unknown");
  const clientId = makeId("client");
  const registrationId = makeId("oauth_registration");
  const createdAt = nowIso();
  const [reserved] = await env.CONTROL_DB.batch([
    statement(
      env.CONTROL_DB,
      `INSERT INTO mcp_gateway_registration_attempts (id, client_key, registered_at)
       SELECT ?, ?, ?
       WHERE (SELECT COUNT(*) FROM mcp_gateway_registration_attempts
              WHERE client_key = ? AND registered_at >= ?) < ?
         AND (SELECT COUNT(*) FROM mcp_gateway_registration_attempts
              WHERE registered_at >= ?) < ?`,
      oauth.registrationRateLimitValues(
        registrationId,
        clientKey,
        registeredAt,
        REGISTRATION_WINDOW_MS,
        MAX_REGISTRATIONS_PER_WINDOW,
        MAX_GATEWAY_REGISTRATIONS_PER_WINDOW
      )
    ),
    statement(
      env.CONTROL_DB,
      `INSERT INTO mcp_gateway_clients
        (client_id, client_name, redirect_uris, grant_types, response_types, last_used_at, created_at)
       SELECT ?, ?, ?, ?, ?, ?, ?
       WHERE EXISTS (SELECT 1 FROM mcp_gateway_registration_attempts WHERE id = ?)`,
      oauth.clientRegistrationStorageValues(clientId, registration, createdAt, registrationId)
    )
  ]);
  if (!Number(reserved.meta.changes || 0)) {
    throw new oauth.OAuthError(429, "too_many_requests", "MCP client registration is temporarily rate limited. Try again later.");
  }
  return gatewayJson(201, {
    client_id: clientId,
    client_id_issued_at: Math.floor(Date.parse(createdAt) / 1000),
    client_name: clientName,
    redirect_uris: redirectUris,
    grant_types: grantTypes,
    response_types: responseTypes,
    scope,
    token_endpoint_auth_method: "none"
  });
}

async function beginAuthorization(url: URL, env: McpGatewayBindings) {
  const client = await registeredClient(env, requiredSearch(url, "client_id"));
  const redirectUri = oauth.authorizedRedirectUri(client, requiredSearch(url, "redirect_uri"));
  const state = optionalSearch(url, "state");
  if (requiredSearch(url, "response_type") !== "code") {
    return redirectOAuthError(env, redirectUri, state, "unsupported_response_type",
      "Bugspray supports only the authorization code response type.");
  }
  let resource: string;
  let scope: string;
  let codeChallenge: string;
  try {
    resource = validatedResource(requiredSearch(url, "resource"), env);
    scope = oauth.normalizeScope(requiredSearch(url, "scope"));
    codeChallenge = requiredSearch(url, "code_challenge");
    if (!/^[A-Za-z0-9_-]{43,128}$/.test(codeChallenge) || url.searchParams.get("code_challenge_method") !== "S256") {
      throw new oauth.OAuthError(400, "invalid_request", "Bugspray requires an S256 PKCE code challenge.");
    }
  } catch (error) {
    if (error instanceof oauth.OAuthError) {
      return redirectOAuthError(env, redirectUri, state, error.code, error.message);
    }
    throw error;
  }
  const requestId = makeId("oauth_request");
  const createdAt = nowIso();
  const inserted = await run(
    env.CONTROL_DB,
    `INSERT INTO mcp_gateway_authorization_requests
      (id, client_id, redirect_uri, state, resource, scope, code_challenge, expires_at, created_at)
     SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?
      WHERE (SELECT COUNT(*) FROM mcp_gateway_authorization_requests
             WHERE client_id = ? AND expires_at > ?) < ?
        AND (SELECT COUNT(*) FROM mcp_gateway_authorization_requests
             WHERE expires_at > ?) < ?`,
    [
      requestId,
      client.client_id,
      redirectUri,
      state,
      resource,
      scope,
      codeChallenge,
      new Date(Date.now() + oauth.AUTHORIZATION_REQUEST_TTL_MS).toISOString(),
      createdAt,
      client.client_id,
      createdAt,
      MAX_PENDING_AUTHORIZATION_REQUESTS_PER_CLIENT,
      createdAt,
      MAX_GATEWAY_PENDING_AUTHORIZATION_REQUESTS
    ]
  );
  if (!Number(inserted.meta.changes || 0)) {
    throw new oauth.OAuthError(429, "too_many_requests", "Too many MCP authorization requests are pending. Try again later.");
  }
  return gatewayHtml(200, tenantSelectionPage(requestId), true);
}

async function selectTenant(request: Request, env: McpGatewayBindings) {
  if (!isSameOriginFormSubmission(gatewayOrigin(env), (name) => request.headers.get(name))) {
    throw new oauth.OAuthError(403, "access_denied", "The workspace selection must come from the Bugspray MCP gateway.");
  }
  const form = await boundedForm(request);
  const requestId = requiredForm(form, "request_id");
  const tenantId = requiredTenantId(requiredForm(form, "tenant"));
  const tenant = await first<{ public_origin: string }>(
    env.CONTROL_DB,
    "SELECT public_origin FROM broker_tenants WHERE id = ? AND active = 1",
    [tenantId]
  );
  if (!tenant) throw new oauth.OAuthError(404, "invalid_request", "That Bugspray workspace was not found.");
  const selectedAt = Date.now();
  const selectedExpiry = new Date(selectedAt + oauth.AUTHORIZATION_REQUEST_TTL_MS).toISOString();
  const selected = await run(
    env.CONTROL_DB,
    `UPDATE mcp_gateway_authorization_requests SET tenant_id = ?, expires_at = ?
     WHERE id = ? AND tenant_id IS NULL AND expires_at > ?`,
    [tenantId, selectedExpiry, requestId, new Date(selectedAt).toISOString()]
  );
  if (!Number(selected.meta.changes || 0)) {
    throw new oauth.OAuthError(400, "invalid_request", "The authorization request expired or already selected a workspace.");
  }
  const publicOrigin = validatedHttpsOrigin(String(tenant.public_origin));
  const now = Math.floor(selectedAt / 1000);
  const { privateKey } = await gatewayKeys(env);
  const state = await new SignJWT({ requestId, tenantId, publicOrigin })
    .setProtectedHeader({ alg: "ES256", typ: "JWT" })
    .setIssuer(brokerOrigin(env))
    .setAudience(publicOrigin)
    .setJti(crypto.randomUUID())
    .setIssuedAt(now)
    .setExpirationTime(Math.floor(Date.parse(selectedExpiry) / 1000))
    .sign(privateKey);
  const location = new URL("/oauth/gateway/authorize", publicOrigin);
  location.searchParams.set("state", state);
  return new Response(null, { status: 302, headers: { Location: location.href, "Cache-Control": "no-store" } });
}

async function authorizedTenantRequest(
  env: McpGatewayBindings,
  tenant: McpGatewayTenant,
  state: string
): Promise<GatewayAuthorizationRequest> {
  let payload: Awaited<ReturnType<typeof jwtVerify>>["payload"];
  try {
    const { publicKey } = await gatewayKeys(env);
    ({ payload } = await jwtVerify(state, publicKey, {
      algorithms: ["ES256"],
      audience: tenant.public_origin,
      issuer: brokerOrigin(env)
    }));
  } catch {
    throw new oauth.OAuthError(403, "access_denied", "The authorization request does not belong to this Bugspray workspace.");
  }
  if (payload.tenantId !== tenant.id || payload.publicOrigin !== tenant.public_origin || typeof payload.requestId !== "string") {
    throw new oauth.OAuthError(403, "access_denied", "The authorization request does not belong to this Bugspray workspace.");
  }
  const pending = await first<GatewayAuthorizationRequest>(
    env.CONTROL_DB,
    `SELECT requests.id, requests.client_id, clients.client_name, requests.tenant_id, requests.redirect_uri,
            requests.state, requests.resource, requests.scope, requests.code_challenge
       FROM mcp_gateway_authorization_requests requests
       JOIN mcp_gateway_clients clients ON clients.client_id = requests.client_id
      WHERE requests.id = ? AND requests.tenant_id = ? AND requests.expires_at > ?`,
    [payload.requestId, tenant.id, nowIso()]
  );
  if (!pending) throw new oauth.OAuthError(400, "invalid_request", "The authorization request expired or was already used.");
  return pending;
}

async function authorizeTenantActor(
  env: McpGatewayBindings,
  tenant: McpGatewayTenant,
  body: Record<string, unknown>
) {
  const state = requiredBoundedString(body.state, "state", 8_192);
  const pending = await authorizedTenantRequest(env, tenant, state);
  if (body.decision !== "approve") {
    await run(
      env.CONTROL_DB,
      "DELETE FROM mcp_gateway_authorization_requests WHERE id = ? AND tenant_id = ?",
      [pending.id, tenant.id]
    );
    return { redirectTo: oauthRedirect(env, pending.redirect_uri, pending.state, {
      error: "access_denied",
      error_description: "The user declined the Bugspray connection."
    }) };
  }
  const actor = requiredActor(body.actor);
  const code = oauth.randomSecret("bs_gateway_oauth_code_");
  const codeHash = await hashToken(code);
  const createdAt = nowIso();
  const [issued] = await env.CONTROL_DB.batch([
    statement(
      env.CONTROL_DB,
      `INSERT INTO mcp_gateway_authorization_codes
        (code_hash, client_id, tenant_id, actor_id, actor_email, actor_name, actor_role,
         redirect_uri, resource, scope, code_challenge, expires_at, created_at)
       SELECT ?, client_id, tenant_id, ?, ?, ?, ?, redirect_uri, resource, scope, code_challenge, ?, ?
         FROM mcp_gateway_authorization_requests
        WHERE id = ? AND tenant_id = ? AND expires_at > ?`,
      [
        codeHash,
        actor.id,
        actor.email,
        actor.name,
        actor.role,
        new Date(Date.now() + oauth.AUTHORIZATION_CODE_TTL_MS).toISOString(),
        createdAt,
        pending.id,
        tenant.id,
        createdAt
      ]
    ),
    statement(
      env.CONTROL_DB,
      "DELETE FROM mcp_gateway_authorization_requests WHERE id = ? AND tenant_id = ?",
      [pending.id, tenant.id]
    ),
    statement(
      env.CONTROL_DB,
      `INSERT INTO broker_audit_events (id, tenant_id, action, target, status, created_at)
       SELECT ?, ?, 'AUTHORIZE_MCP_GATEWAY', ?, 302, ?
        WHERE EXISTS (SELECT 1 FROM mcp_gateway_authorization_codes WHERE code_hash = ?)`,
      [crypto.randomUUID(), tenant.id, `mcp-gateway-client:${pending.client_id}`, createdAt, codeHash]
    )
  ]);
  if (!Number(issued.meta.changes || 0)) {
    throw new oauth.OAuthError(400, "invalid_request", "The authorization request expired or was already used.");
  }
  return { redirectTo: oauthRedirect(env, pending.redirect_uri, pending.state, { code }) };
}

async function exchangeToken(request: Request, env: McpGatewayBindings) {
  const form = await boundedForm(request);
  const client = await registeredClient(env, requiredForm(form, "client_id"));
  const resource = validatedResource(requiredForm(form, "resource"), env);
  const grantType = requiredForm(form, "grant_type");
  if (grantType === "authorization_code") {
    const redirectUri = oauth.authorizedRedirectUri(client, requiredForm(form, "redirect_uri"));
    const code = requiredForm(form, "code");
    const verifier = requiredForm(form, "code_verifier");
    if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) {
      throw new oauth.OAuthError(400, "invalid_grant", "The PKCE code verifier is invalid.");
    }
    const codeHash = await hashToken(code);
    const challenge = await oauth.pkceChallenge(verifier);
    const grant = await first<GatewayGrant>(
      env.CONTROL_DB,
      `SELECT codes.client_id, codes.tenant_id, codes.actor_id, codes.actor_email, codes.actor_name,
              codes.actor_role, codes.redirect_uri, codes.resource, codes.scope, codes.code_challenge
         FROM mcp_gateway_authorization_codes codes
         JOIN broker_tenants tenants ON tenants.id = codes.tenant_id AND tenants.active = 1
        WHERE codes.code_hash = ? AND codes.client_id = ? AND codes.redirect_uri = ?
          AND codes.resource = ? AND codes.code_challenge = ? AND codes.expires_at > ?`,
      [codeHash, client.client_id, redirectUri, resource, challenge, nowIso()]
    );
    if (!grant) throw new oauth.OAuthError(400, "invalid_grant", "The authorization code is invalid, expired, or already used.");
    return gatewayJson(200, await issueTokenSet(env, grant, {
      kind: "authorization_code",
      tokenHash: codeHash
    }, oauth.clientSupportsRefresh(client)));
  }
  if (grantType === "refresh_token") {
    if (!oauth.clientSupportsRefresh(client)) {
      throw new oauth.OAuthError(400, "unsupported_grant_type", "This MCP client is not registered for refresh tokens.");
    }
    oauth.normalizeScope(form.get("scope") || oauth.MCP_SCOPE);
    const refreshTokenHash = await hashToken(requiredForm(form, "refresh_token"));
    const grant = await first<GatewayRefreshGrant>(
      env.CONTROL_DB,
      `SELECT refresh.access_token_hash, refresh.client_id, refresh.tenant_id, refresh.actor_id,
              refresh.actor_email, refresh.actor_name, refresh.actor_role, refresh.resource, refresh.scope
         FROM mcp_gateway_refresh_tokens refresh
         JOIN broker_tenants tenants ON tenants.id = refresh.tenant_id AND tenants.active = 1
        WHERE refresh.token_hash = ? AND refresh.client_id = ? AND refresh.resource = ? AND refresh.expires_at > ?`,
      [refreshTokenHash, client.client_id, resource, nowIso()]
    );
    if (!grant) throw new oauth.OAuthError(400, "invalid_grant", "The refresh token is invalid, expired, or already used.");
    return gatewayJson(200, await issueTokenSet(env, grant, {
      kind: "refresh_token",
      tokenHash: refreshTokenHash,
      revokedAccessTokenHash: grant.access_token_hash
    }, true));
  }
  throw new oauth.OAuthError(400, "unsupported_grant_type", "Bugspray supports authorization_code and refresh_token grants.");
}

async function issueTokenSet(
  env: McpGatewayBindings,
  grant: Omit<GatewayGrant, "redirect_uri" | "code_challenge">,
  source: {
    kind: "authorization_code" | "refresh_token";
    tokenHash: string;
    revokedAccessTokenHash?: string;
  },
  includeRefreshToken: boolean
) {
  const accessToken = oauth.randomSecret("bs_gateway_oauth_access_");
  const refreshToken = includeRefreshToken ? oauth.randomSecret("bs_gateway_oauth_refresh_") : null;
  const accessTokenHash = await hashToken(accessToken);
  const createdAt = nowIso();
  const sourceTable = source.kind === "authorization_code"
    ? "mcp_gateway_authorization_codes"
    : "mcp_gateway_refresh_tokens";
  const sourceColumn = source.kind === "authorization_code" ? "code_hash" : "token_hash";
  try {
    const [issued] = await env.CONTROL_DB.batch([
      statement(
        env.CONTROL_DB,
        `INSERT INTO mcp_gateway_access_tokens
          (token_hash, grant_hash, client_id, tenant_id, actor_id, actor_email, actor_name, actor_role,
           resource, scope, expires_at, created_at)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
          WHERE EXISTS (SELECT 1 FROM ${sourceTable} WHERE ${sourceColumn} = ?)
            AND EXISTS (SELECT 1 FROM broker_tenants WHERE id = ? AND active = 1)`,
        [
          accessTokenHash,
          source.tokenHash,
          ...gatewayGrantValues(grant),
          new Date(Date.now() + oauth.ACCESS_TOKEN_TTL_MS).toISOString(),
          createdAt,
          source.tokenHash,
          grant.tenant_id
        ]
      ),
      ...(refreshToken ? [statement(
        env.CONTROL_DB,
        `INSERT INTO mcp_gateway_refresh_tokens
          (token_hash, access_token_hash, client_id, tenant_id, actor_id, actor_email, actor_name,
           actor_role, resource, scope, expires_at, created_at)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
          WHERE EXISTS (SELECT 1 FROM mcp_gateway_access_tokens WHERE token_hash = ?)`,
        [
          await hashToken(refreshToken),
          accessTokenHash,
          ...gatewayGrantValues(grant),
          new Date(Date.now() + oauth.REFRESH_TOKEN_TTL_MS).toISOString(),
          createdAt,
          accessTokenHash
        ]
      )] : []),
      ...(source.revokedAccessTokenHash ? [statement(
        env.CONTROL_DB,
        `UPDATE mcp_gateway_access_tokens SET revoked_at = COALESCE(revoked_at, ?)
          WHERE token_hash = ?
            AND EXISTS (SELECT 1 FROM mcp_gateway_access_tokens WHERE token_hash = ?)`,
        [createdAt, source.revokedAccessTokenHash, accessTokenHash]
      )] : []),
      statement(
        env.CONTROL_DB,
        `DELETE FROM ${sourceTable} WHERE ${sourceColumn} = ?
          AND EXISTS (SELECT 1 FROM mcp_gateway_access_tokens WHERE token_hash = ?)`,
        [source.tokenHash, accessTokenHash]
      ),
      statement(
        env.CONTROL_DB,
        `INSERT INTO broker_audit_events (id, tenant_id, action, target, status, created_at)
         SELECT ?, ?, 'ISSUE_MCP_GATEWAY_TOKEN', ?, 200, ?
          WHERE EXISTS (SELECT 1 FROM mcp_gateway_access_tokens WHERE token_hash = ?)`,
        [crypto.randomUUID(), grant.tenant_id, `mcp-gateway-client:${grant.client_id}`, createdAt, accessTokenHash]
      )
    ]);
    if (!Number(issued.meta.changes || 0)) {
      throw new oauth.OAuthError(400, "invalid_grant", "The OAuth grant is no longer active.");
    }
  } catch (error) {
    if (String(error).includes("mcp_gateway_access_tokens.grant_hash")) {
      throw new oauth.OAuthError(400, "invalid_grant", "The OAuth grant was already used.");
    }
    throw error;
  }
  return oauth.oauthTokenSet(accessToken, refreshToken, grant.scope);
}

async function proxyMcp(
  request: Request,
  env: McpGatewayBindings,
  context?: Pick<ExecutionContext, "waitUntil">
) {
  if (request.method !== "POST") {
    return gatewayJson(405, {
      jsonrpc: "2.0",
      error: { code: -32000, message: "Method not allowed." },
      id: null
    }, { Allow: "POST" });
  }
  const token = bearerToken(request.headers.get("authorization"));
  const grant = token ? await gatewayAccessGrant(env, token) : null;
  if (!grant) {
    return gatewayJson(401, { error: "Connect to Bugspray with OAuth." }, {
      "WWW-Authenticate": mcpGatewayChallenge(env)
    });
  }
  if (grant.tenant_active !== 1) {
    return gatewayJson(403, { error: "The authorized Bugspray workspace is suspended or unavailable." });
  }
  const body = await readBoundedRequestBody(request, MAX_MCP_REQUEST_BYTES);
  if (!body) {
    return gatewayJson(413, { error: "MCP requests may not exceed 40 MB." });
  }
  const now = Math.floor(Date.now() / 1000);
  const { privateKey } = await gatewayKeys(env);
  const assertion = await new SignJWT({
    kind: "mcp_gateway",
    tenantId: grant.tenant_id,
    actorId: grant.actor_id,
    actorEmail: grant.actor_email,
    actorName: grant.actor_name,
    actorRole: grant.actor_role,
    clientId: grant.client_id,
    clientName: grant.client_name,
    requestHash: await sha256Base64Url(body)
  })
    .setProtectedHeader({ alg: "ES256", typ: "JWT" })
    .setIssuer(brokerOrigin(env))
    .setAudience(grant.public_origin)
    .setJti(crypto.randomUUID())
    .setIssuedAt(now)
    .setExpirationTime(now + GATEWAY_ASSERTION_TTL_SECONDS)
    .sign(privateKey);
  const headers = new Headers({
    Authorization: `Bearer ${assertion}`,
    "Content-Type": request.headers.get("content-type") || "application/json"
  });
  for (const name of ["accept", "mcp-protocol-version"]) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  if (env.CF_ACCESS_CLIENT_ID && env.CF_ACCESS_CLIENT_SECRET) {
    headers.set("CF-Access-Client-Id", env.CF_ACCESS_CLIENT_ID);
    headers.set("CF-Access-Client-Secret", env.CF_ACCESS_CLIENT_SECRET);
  }
  const controller = new AbortController();
  let responseTimedOut = false;
  const abortFromRequest = () => controller.abort(request.signal.reason);
  if (request.signal.aborted) abortFromRequest();
  else request.signal.addEventListener("abort", abortFromRequest, { once: true });
  const responseTimer = setTimeout(() => {
    responseTimedOut = true;
    controller.abort();
  }, TENANT_RESPONSE_HEADERS_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch(`${grant.public_origin}/mcp`, {
      method: "POST",
      headers,
      body,
      redirect: "manual",
      signal: controller.signal
    });
  } catch (error) {
    if (responseTimedOut) return gatewayJson(504, { error: "The Bugspray workspace did not respond in time." });
    throw error;
  } finally {
    clearTimeout(responseTimer);
    request.signal.removeEventListener("abort", abortFromRequest);
  }
  if (response.status >= 300 && response.status < 400) {
    return gatewayJson(502, { error: "The Bugspray workspace returned an unexpected redirect." });
  }
  const lastUsedAt = grant.last_used_at ? Date.parse(grant.last_used_at) : 0;
  if (!Number.isFinite(lastUsedAt) || Date.now() - lastUsedAt > 60 * 60 * 1000) {
    // Activity timestamps only support pruning and diagnostics, so a write failure must not replace
    // a successful tenant response. Repeated failures surface through the named error log below.
    const updateActivity = run(
      env.CONTROL_DB,
      "UPDATE mcp_gateway_access_tokens SET last_used_at = ? WHERE token_hash = ?",
      [
        nowIso(),
        grant.token_hash
      ]
    ).catch((error) => console.error("Could not update MCP gateway token activity", error));
    if (context) context.waitUntil(updateActivity);
    else await updateActivity;
  }
  const responseHeaders = new Headers();
  for (const name of ["content-type", "mcp-session-id", "retry-after"]) {
    const value = response.headers.get(name);
    if (value) responseHeaders.set(name, value);
  }
  if (response.status === 401) responseHeaders.set("WWW-Authenticate", mcpGatewayChallenge(env));
  responseHeaders.set("Cache-Control", "no-store");
  responseHeaders.set("X-Content-Type-Options", "nosniff");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: responseHeaders
  });
}

async function gatewayAccessGrant(env: McpGatewayBindings, token: string) {
  if (!token.startsWith("bs_gateway_oauth_access_") || token.length > 512) return null;
  const row = await first<GatewayAccessGrant>(
    env.CONTROL_DB,
    `SELECT access.token_hash, access.client_id, access.tenant_id, access.actor_id, access.actor_email, access.actor_name,
            access.actor_role, access.resource, access.scope, access.expires_at, access.revoked_at,
            access.last_used_at, clients.client_name, tenants.active AS tenant_active,
            tenants.public_origin
       FROM mcp_gateway_access_tokens access
       JOIN mcp_gateway_clients clients ON clients.client_id = access.client_id
       JOIN broker_tenants tenants ON tenants.id = access.tenant_id
      WHERE access.token_hash = ?`,
    [await hashToken(token)]
  );
  if (!row || row.revoked_at || row.expires_at <= nowIso() || row.scope !== oauth.MCP_SCOPE ||
    row.resource !== mcpGatewayProtectedResourceMetadata(env).resource) return null;
  return { ...row, public_origin: validatedHttpsOrigin(row.public_origin) };
}

async function registeredClient(env: McpGatewayBindings, clientId: string) {
  const client = await first<oauth.OAuthClientRow>(
    env.CONTROL_DB,
    `UPDATE mcp_gateway_clients SET last_used_at = ? WHERE client_id = ?
     RETURNING client_id, client_name, redirect_uris, grant_types`,
    [nowIso(), clientId]
  );
  if (!client) throw new oauth.OAuthError(400, "invalid_client", "The MCP OAuth client is not registered.");
  return client;
}

function gatewayGrantValues(grant: Omit<GatewayGrant, "redirect_uri" | "code_challenge">) {
  return [
    grant.client_id,
    grant.tenant_id,
    grant.actor_id,
    grant.actor_email,
    grant.actor_name,
    grant.actor_role,
    grant.resource,
    grant.scope
  ];
}

function requiredActor(value: unknown): GatewayActor {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new oauth.OAuthError(400, "invalid_request", "A tenant-authenticated Bugspray actor is required.");
  }
  const actor = value as Record<string, unknown>;
  const id = requiredBoundedString(actor.id, "actor.id", 320);
  const email = actor.email === "" ? "" : requiredBoundedString(actor.email, "actor.email", 320).toLowerCase();
  const name = requiredBoundedString(actor.name, "actor.name", 200);
  const role = actor.role;
  if (!isTenantRole(role)) throw new oauth.OAuthError(400, "invalid_request", "The Bugspray actor role is invalid.");
  if (email && id !== email) throw new oauth.OAuthError(400, "invalid_request", "The Bugspray actor identity does not match its email.");
  return { id, email, name, role };
}

function requiredTenantId(value: string) {
  const normalized = value.trim().toLowerCase();
  if (!/^[a-z][a-z0-9-]{1,38}[a-z0-9]$/.test(normalized)) {
    throw new oauth.OAuthError(400, "invalid_request", "Enter a valid Bugspray workspace name.");
  }
  return normalized;
}

function validatedResource(value: string, env: McpGatewayBindings) {
  if (value !== mcpGatewayProtectedResourceMetadata(env).resource) {
    throw new oauth.OAuthError(400, "invalid_request", "The OAuth resource must identify the universal Bugspray MCP endpoint.");
  }
  return value;
}

function requiredSearch(url: URL, field: string) {
  return oauth.requiredOAuthString(url.searchParams.get(field), field);
}

function optionalSearch(url: URL, field: string) {
  const value = url.searchParams.get(field);
  return value === null ? null : oauth.requiredOAuthString(value, field);
}

function requiredForm(form: URLSearchParams, field: string) {
  return oauth.requiredOAuthString(form.get(field), field);
}

function requiredBoundedString(value: unknown, field: string, maxLength: number) {
  if (typeof value !== "string" || !value || value.length > maxLength) {
    throw new oauth.OAuthError(400, "invalid_request", `${field} is required and must be a bounded string.`);
  }
  return value;
}

async function boundedJson(request: Request) {
  const text = await boundedText(request);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new oauth.OAuthError(400, "invalid_request", "The OAuth request body must be valid JSON.");
  }
}

async function boundedForm(request: Request) {
  return new URLSearchParams(await boundedText(request));
}

async function boundedText(request: Request) {
  const body = await readBoundedRequestBody(request, 32 * 1024);
  if (!body) throw new oauth.OAuthError(413, "invalid_request", "The OAuth request body is too large.");
  return new TextDecoder().decode(body);
}

function oauthRedirect(
  env: McpGatewayBindings,
  redirectUri: string,
  state: string | null,
  values: Record<string, string>
) {
  const location = new URL(redirectUri);
  for (const [key, value] of Object.entries(values)) location.searchParams.set(key, value);
  if (state) location.searchParams.set("state", state);
  location.searchParams.set("iss", gatewayOrigin(env));
  return location.href;
}

function redirectOAuthError(
  env: McpGatewayBindings,
  redirectUri: string,
  state: string | null,
  code: string,
  description: string
) {
  return new Response(null, {
    status: 302,
    headers: {
      Location: oauthRedirect(env, redirectUri, state, { error: code, error_description: description }),
      "Cache-Control": "no-store"
    }
  });
}

function tenantSelectionPage(requestId: string) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Choose your Bugspray workspace</title>
  <style>
    :root { color-scheme: light; font-family: Inter, ui-sans-serif, system-ui, sans-serif; }
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #f7f7f5; color: #181816; }
    main { width: min(420px, calc(100vw - 40px)); padding: 32px; border: 1px solid #deded8; border-radius: 18px; background: white; box-shadow: 0 12px 40px #0000000d; }
    h1 { margin: 0 0 10px; font-size: 24px; }
    p { margin: 0 0 24px; color: #60605a; line-height: 1.5; }
    label { display: block; margin-bottom: 8px; font-size: 14px; font-weight: 650; }
    .workspace { display: flex; align-items: center; border: 1px solid #c9c9c1; border-radius: 10px; overflow: hidden; }
    .workspace:focus-within { border-color: #181816; box-shadow: 0 0 0 3px #d8d8d2; }
    input { min-width: 0; flex: 1; border: 0; padding: 12px; font: inherit; outline: none; }
    span { padding-right: 12px; color: #777770; font-size: 14px; }
    button { width: 100%; margin-top: 16px; border: 0; border-radius: 10px; padding: 12px 16px; background: #181816; color: white; font: inherit; font-weight: 650; cursor: pointer; }
  </style>
</head>
<body>
  <main>
    <h1>Choose your Bugspray workspace</h1>
    <p>You’ll sign in with that workspace next. Your connection will only be able to access the workspace you authorize.</p>
    <form method="post" action="/oauth/select-tenant">
      <input type="hidden" name="request_id" value="${escapeHtml(requestId)}">
      <label for="tenant">Workspace</label>
      <div class="workspace">
        <input id="tenant" name="tenant" placeholder="syncly" pattern="[a-z][a-z0-9-]{1,38}[a-z0-9]" required autocomplete="organization">
        <span>.bugspray.io</span>
      </div>
      <button type="submit">Continue</button>
    </form>
  </main>
</body>
</html>`;
}

function gatewayDocumentationPage() {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Connect Bugspray</title>
  <style>
    :root { color-scheme: light; font-family: Inter, ui-sans-serif, system-ui, sans-serif; }
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #f7f7f5; color: #181816; }
    main { width: min(520px, calc(100vw - 40px)); padding: 32px; border: 1px solid #deded8; border-radius: 18px; background: white; box-shadow: 0 12px 40px #0000000d; }
    h1 { margin: 0 0 10px; font-size: 24px; }
    p { color: #60605a; line-height: 1.55; }
    code { display: block; margin-top: 20px; padding: 12px; border-radius: 10px; background: #f3f3ef; color: #353531; overflow-wrap: anywhere; }
  </style>
</head>
<body>
  <main>
    <h1>Connect Bugspray</h1>
    <p>Add this MCP server in ChatGPT or Codex. OAuth will ask you to choose a Bugspray workspace, sign in, and approve access. Each connection is locked to the workspace you authorize.</p>
    <code>https://mcp.bugspray.io/mcp</code>
  </main>
</body>
</html>`;
}

function escapeHtml(value: string) {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function gatewayJson(status: number, body: unknown, headers: Record<string, string> = {}) {
  return withGatewayHeaders(new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers }
  }));
}

function gatewayHtml(status: number, body: string, allowTenantRedirect = false) {
  const formAction = allowTenantRedirect ? "'self' https:" : "'self'";
  return withGatewayHeaders(new Response(body, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": `default-src 'none'; base-uri 'none'; form-action ${formAction}; frame-ancestors 'none'; style-src 'unsafe-inline'`
    }
  }));
}

function gatewayCors(response: Response) {
  const headers = new Headers(response.headers);
  headers.set("Access-Control-Allow-Origin", "*");
  headers.set("Access-Control-Allow-Headers", "Content-Type");
  headers.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function withGatewayHeaders(response: Response) {
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "no-store");
  headers.set("Pragma", "no-cache");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Frame-Options", "DENY");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function bearerToken(value: string | null) {
  return value?.startsWith("Bearer ") ? value.slice(7) : "";
}

function gatewayOrigin(env: McpGatewayBindings) {
  return validatedHttpsOrigin(env.BUGSPRAY_MCP_PUBLIC_URL);
}

function brokerOrigin(env: McpGatewayBindings) {
  return validatedHttpsOrigin(env.BUGSPRAY_BROKER_PUBLIC_URL);
}

function validatedHttpsOrigin(value: string) {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.origin !== value || url.port || url.username || url.password) {
    throw new Error("Bugspray public URLs must be HTTPS origins without custom ports.");
  }
  return url.origin;
}

async function gatewayKeys(env: McpGatewayBindings) {
  let keys = keyCache.get(env as object);
  if (!keys) {
    keys = importBrokerSigningKeys(env);
    keyCache.set(env as object, keys);
  }
  return keys;
}
