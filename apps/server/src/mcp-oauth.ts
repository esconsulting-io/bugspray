import express from "express";
import type { McpOAuthAuthorizationRequest, TenantRole } from "../../shared/types.js";
import type { AccessIdentity } from "./cloudflare-access.js";
import { auditStatement, conditionalAuditStatement } from "./audit-events.js";
import {
  first,
  hashToken,
  run,
  statement,
  type BugsprayBindings
} from "./cloudflare-storage.js";
import { makeId, nowIso } from "./utils.js";

const MCP_SCOPE = "mcp";
const AUTHORIZATION_REQUEST_TTL_MS = 10 * 60 * 1000;
const AUTHORIZATION_CODE_TTL_MS = 5 * 60 * 1000;
const ACCESS_TOKEN_TTL_MS = 60 * 60 * 1000;
const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const INACTIVE_CLIENT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_REDIRECT_URIS = 10;
const REGISTRATION_WINDOW_MS = 60 * 60 * 1000;
const MAX_REGISTRATIONS_PER_WINDOW = 20;
const MAX_TENANT_REGISTRATIONS_PER_WINDOW = 200;

type McpOAuthActor = {
  id: string;
  email: string;
  name: string;
  role: TenantRole;
};

type OAuthClientRow = {
  client_id: string;
  client_name: string;
  redirect_uris: string;
  grant_types: string;
};

type OAuthConsentRow = {
  client_name: string;
  redirect_uri: string;
};

type OAuthGrantRow = {
  client_id: string;
  actor_id: string;
  actor_email: string;
  actor_name: string;
  redirect_uri: string;
  resource: string;
  scope: string;
  code_challenge: string;
  state?: string | null;
};

type OAuthRefreshRow = Omit<OAuthGrantRow, "redirect_uri" | "code_challenge" | "state"> & {
  access_token_hash: string;
};

type OAuthAccessRow = Omit<OAuthRefreshRow, "access_token_hash"> & {
  actor_role: TenantRole | null;
  client_name: string;
  expires_at: string;
  revoked_at: string | null;
  last_used_at: string | null;
};

export type McpOAuthIdentity = {
  id: string;
  name: string;
  role: TenantRole;
};

type OAuthErrorCode =
  | "access_denied"
  | "invalid_client"
  | "invalid_client_metadata"
  | "invalid_grant"
  | "invalid_redirect_uri"
  | "invalid_request"
  | "invalid_scope"
  | "server_error"
  | "too_many_requests"
  | "unsupported_grant_type"
  | "unsupported_response_type";

class OAuthError extends Error {
  constructor(
    readonly status: number,
    readonly code: OAuthErrorCode,
    message: string
  ) {
    super(message);
  }
}

export function isMcpOAuthPath(pathname: string) {
  return pathname === "/.well-known/oauth-protected-resource" ||
    pathname === "/.well-known/oauth-protected-resource/mcp" ||
    pathname === "/.well-known/oauth-authorization-server" ||
    pathname === "/oauth/register" ||
    pathname === "/oauth/authorize" ||
    pathname === "/oauth/authorization-request" ||
    pathname === "/oauth/token";
}

export function mcpOAuthProtectedResourceMetadata(env: Pick<BugsprayBindings, "QA_SUITE_PUBLIC_URL">) {
  const origin = publicOrigin(env);
  return {
    resource: `${origin}/mcp`,
    authorization_servers: [origin],
    scopes_supported: [MCP_SCOPE],
    resource_documentation: `${origin}/settings`
  };
}

export function mcpOAuthChallenge(env: Pick<BugsprayBindings, "QA_SUITE_PUBLIC_URL">) {
  return `Bearer resource_metadata="${publicOrigin(env)}/.well-known/oauth-protected-resource/mcp", scope="${MCP_SCOPE}"`;
}

export function mcpOAuthAuthorizationServerMetadata(env: Pick<BugsprayBindings, "QA_SUITE_PUBLIC_URL">) {
  const origin = publicOrigin(env);
  return {
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/oauth/token`,
    registration_endpoint: `${origin}/oauth/register`,
    scopes_supported: [MCP_SCOPE],
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    token_endpoint_auth_methods_supported: ["none"],
    code_challenge_methods_supported: ["S256"],
    authorization_response_iss_parameter_supported: true
  };
}

export function registerMcpOAuthRoutes(
  app: express.Express,
  env: BugsprayBindings,
  requireHumanAccess: express.RequestHandler
) {
  const jsonBody = express.json({ limit: "32kb" });
  const formBody = express.urlencoded({ extended: false, limit: "32kb" });
  const publicEndpointPaths = new Set([
    "/.well-known/oauth-protected-resource",
    "/.well-known/oauth-protected-resource/mcp",
    "/.well-known/oauth-authorization-server",
    "/oauth/register",
    "/oauth/token"
  ]);

  app.use((req, res, next) => {
    if (!publicEndpointPaths.has(req.path)) return next();
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    if (req.method === "OPTIONS") return res.status(204).end();
    return next();
  });

  app.get([
    "/.well-known/oauth-protected-resource",
    "/.well-known/oauth-protected-resource/mcp"
  ], (_req, res) => {
    oauthJson(res, 200, mcpOAuthProtectedResourceMetadata(env));
  });

  app.get("/.well-known/oauth-authorization-server", (_req, res) => {
    oauthJson(res, 200, mcpOAuthAuthorizationServerMetadata(env));
  });

  app.post("/oauth/register", jsonBody, oauthRoute(async (req, res) => {
    const input = objectBody(req.body);
    const clientName = input.client_name === undefined
      ? "MCP client"
      : requiredPrintableString(input.client_name, "client_name", 100);
    const redirectUris = redirectUriList(input.redirect_uris);
    const grantTypes = stringSet(input.grant_types ?? ["authorization_code", "refresh_token"], "grant_types");
    const responseTypes = stringSet(input.response_types ?? ["code"], "response_types");
    const scope = input.scope === undefined ? MCP_SCOPE : normalizeScope(requiredPrintableString(input.scope, "scope", 100));
    if (!grantTypes.includes("authorization_code") || grantTypes.some((value) => !["authorization_code", "refresh_token"].includes(value))) {
      throw new OAuthError(400, "invalid_request", "grant_types must contain authorization_code and may contain refresh_token.");
    }
    if (responseTypes.length !== 1 || responseTypes[0] !== "code") {
      throw new OAuthError(400, "invalid_request", "response_types must contain only code.");
    }
    if ((input.token_endpoint_auth_method ?? "none") !== "none") {
      throw new OAuthError(400, "invalid_client_metadata", "Bugspray supports public PKCE clients with token_endpoint_auth_method none.");
    }
    const registeredAt = Date.now();
    const clientKey = await hashToken(req.header("cf-connecting-ip") || req.ip || "unknown");
    const clientId = makeId("client");
    const registrationId = makeId("oauth_registration");
    const createdAt = nowIso();
    const [reserved] = await env.DB.batch([
      statement(
        env.DB,
        `INSERT INTO mcp_oauth_registration_attempts (id, client_key, registered_at)
         SELECT ?, ?, ?
         WHERE (SELECT COUNT(*) FROM mcp_oauth_registration_attempts
                WHERE client_key = ? AND registered_at >= ?) < ?
           AND (SELECT COUNT(*) FROM mcp_oauth_registration_attempts
                WHERE registered_at >= ?) < ?`,
        [
          registrationId,
          clientKey,
          registeredAt,
          clientKey,
          registeredAt - REGISTRATION_WINDOW_MS,
          MAX_REGISTRATIONS_PER_WINDOW,
          registeredAt - REGISTRATION_WINDOW_MS,
          MAX_TENANT_REGISTRATIONS_PER_WINDOW
        ]
      ),
      statement(
        env.DB,
        `INSERT INTO mcp_oauth_clients
          (client_id, client_name, redirect_uris, grant_types, response_types, last_used_at, created_at)
         SELECT ?, ?, ?, ?, ?, ?, ?
         WHERE EXISTS (SELECT 1 FROM mcp_oauth_registration_attempts WHERE id = ?)`,
        [
          clientId,
          clientName,
          JSON.stringify(redirectUris),
          JSON.stringify(grantTypes),
          JSON.stringify(responseTypes),
          createdAt,
          createdAt,
          registrationId
        ]
      )
    ]);
    if (!Number(reserved.meta.changes || 0)) {
      res.setHeader("Retry-After", String(REGISTRATION_WINDOW_MS / 1000));
      throw new OAuthError(429, "too_many_requests", "MCP client registration is temporarily rate limited. Try again later.");
    }
    oauthJson(res, 201, {
      client_id: clientId,
      client_id_issued_at: Math.floor(Date.parse(createdAt) / 1000),
      client_name: clientName,
      redirect_uris: redirectUris,
      grant_types: grantTypes,
      response_types: responseTypes,
      scope,
      token_endpoint_auth_method: "none"
    });
  }));

  app.get("/oauth/authorize", requireHumanAccess, oauthRoute(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Pragma", "no-cache");
    const client = await registeredClient(env, queryString(req.query.client_id, "client_id"));
    const redirectUri = authorizedRedirectUri(client, queryString(req.query.redirect_uri, "redirect_uri"));
    const state = optionalQueryString(req.query.state);
    const responseType = queryString(req.query.response_type, "response_type");
    if (responseType !== "code") {
      return redirectAuthorizationError(req, res, env, redirectUri, state,
        "unsupported_response_type", "Bugspray supports only the authorization code response type.");
    }
    let resource: string;
    let scope: string;
    let codeChallenge: string;
    try {
      resource = validatedResource(queryString(req.query.resource, "resource"), env);
      scope = normalizeScope(queryString(req.query.scope, "scope"));
      codeChallenge = queryString(req.query.code_challenge, "code_challenge");
      if (!/^[A-Za-z0-9_-]{43,128}$/.test(codeChallenge) || req.query.code_challenge_method !== "S256") {
        throw new OAuthError(400, "invalid_request", "Bugspray requires an S256 PKCE code challenge.");
      }
    } catch (error) {
      if (error instanceof OAuthError) {
        return redirectAuthorizationError(req, res, env, redirectUri, state, error.code, error.message);
      }
      throw error;
    }
    const actor = await responseActor(res, env);
    const requestId = makeId("oauth_request");
    const createdAt = nowIso();
    await run(
      env.DB,
      `INSERT INTO mcp_oauth_authorization_requests
        (id, client_id, actor_id, actor_email, actor_name, redirect_uri, state, resource, scope,
         code_challenge, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        requestId,
        client.client_id,
        actor.id,
        actor.email,
        actor.name,
        redirectUri,
        state,
        resource,
        scope,
        codeChallenge,
        new Date(Date.now() + AUTHORIZATION_REQUEST_TTL_MS).toISOString(),
        createdAt
      ]
    );
    res.redirect(302, `/oauth/consent?request_id=${encodeURIComponent(requestId)}`);
  }));

  app.get("/oauth/authorization-request", requireHumanAccess, oauthRoute(async (req, res) => {
    const actor = await responseActor(res, env);
    const requestId = queryString(req.query.request_id, "request_id");
    const pending = await first<OAuthConsentRow>(
      env.DB,
      `SELECT clients.client_name, requests.redirect_uri
       FROM mcp_oauth_authorization_requests requests
       JOIN mcp_oauth_clients clients ON clients.client_id = requests.client_id
       WHERE requests.id = ? AND requests.actor_id = ? AND requests.expires_at > ?`,
      [requestId, actor.id, nowIso()]
    );
    if (!pending) throw new OAuthError(404, "invalid_request", "The authorization request expired or was already used.");
    const body: McpOAuthAuthorizationRequest = {
      requestId,
      clientName: pending.client_name,
      redirectOrigin: new URL(pending.redirect_uri).origin,
      actorName: actor.name,
      actorRole: actor.role,
      tenantName: env.BUGSPRAY_TENANT_NAME
    };
    oauthJson(res, 200, body);
  }));

  app.post("/oauth/authorize", formBody, requireHumanAccess, oauthRoute(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Pragma", "no-cache");
    const actor = await responseActor(res, env);
    const requestId = requiredFormString(req.body?.request_id, "request_id");
    const pending = await first<OAuthGrantRow>(
      env.DB,
      `SELECT client_id, actor_id, actor_email, actor_name, redirect_uri, state, resource, scope, code_challenge
       FROM mcp_oauth_authorization_requests
       WHERE id = ? AND actor_id = ? AND expires_at > ?`,
      [requestId, actor.id, nowIso()]
    );
    if (!pending) throw new OAuthError(400, "invalid_request", "The authorization request expired or was already used.");
    if (req.body?.decision !== "approve") {
      await env.DB.batch([
        statement(
          env.DB,
          "DELETE FROM mcp_oauth_authorization_requests WHERE id = ? AND actor_id = ? AND expires_at > ?",
          [requestId, actor.id, nowIso()]
        ),
        auditStatement(env, actor.id, "DENY_MCP_OAUTH", `mcp-oauth-client:${pending.client_id}`, 302)
      ]);
      return redirectAuthorizationError(req, res, env, pending.redirect_uri, pending.state || null,
        "access_denied", "The user declined the Bugspray connection.");
    }
    const code = randomSecret("bs_oauth_code_");
    const codeHash = await hashToken(code);
    const createdAt = nowIso();
    const [issued] = await env.DB.batch([
      statement(
        env.DB,
        `INSERT INTO mcp_oauth_authorization_codes
          (code_hash, client_id, actor_id, actor_email, actor_name, redirect_uri, resource, scope,
           code_challenge, expires_at, created_at)
         SELECT ?, client_id, actor_id, actor_email, actor_name, redirect_uri, resource, scope,
                code_challenge, ?, ?
         FROM mcp_oauth_authorization_requests
         WHERE id = ? AND actor_id = ? AND expires_at > ?`,
        [
          codeHash,
          new Date(Date.now() + AUTHORIZATION_CODE_TTL_MS).toISOString(),
          createdAt,
          requestId,
          actor.id,
          createdAt
        ]
      ),
      statement(
        env.DB,
        "DELETE FROM mcp_oauth_authorization_requests WHERE id = ? AND actor_id = ?",
        [requestId, actor.id]
      ),
      auditStatement(env, actor.id, "AUTHORIZE_MCP_OAUTH", `mcp-oauth-client:${pending.client_id}`, 302, createdAt)
    ]);
    if (!Number(issued.meta.changes || 0)) {
      throw new OAuthError(400, "invalid_request", "The authorization request expired or was already used.");
    }
    const location = new URL(pending.redirect_uri);
    location.searchParams.set("code", code);
    if (pending.state) location.searchParams.set("state", pending.state);
    location.searchParams.set("iss", publicOrigin(env));
    authorizationRedirectResponse(req, res, location.href);
  }));

  app.post("/oauth/token", formBody, oauthRoute(async (req, res) => {
    const client = await registeredClient(env, requiredFormString(req.body?.client_id, "client_id"));
    const resource = validatedResource(requiredFormString(req.body?.resource, "resource"), env);
    const grantType = requiredFormString(req.body?.grant_type, "grant_type");
    if (grantType === "authorization_code") {
      const redirectUri = authorizedRedirectUri(client, requiredFormString(req.body?.redirect_uri, "redirect_uri"));
      const code = requiredFormString(req.body?.code, "code");
      const codeVerifier = requiredFormString(req.body?.code_verifier, "code_verifier");
      if (!/^[A-Za-z0-9._~-]{43,128}$/.test(codeVerifier)) {
        throw new OAuthError(400, "invalid_grant", "The PKCE code verifier is invalid.");
      }
      const challenge = await pkceChallenge(codeVerifier);
      const codeHash = await hashToken(code);
      const grant = await first<OAuthGrantRow>(
        env.DB,
        `SELECT client_id, actor_id, actor_email, actor_name, redirect_uri, resource, scope, code_challenge
         FROM mcp_oauth_authorization_codes
         WHERE code_hash = ? AND client_id = ? AND redirect_uri = ? AND resource = ?
           AND code_challenge = ? AND expires_at > ?`,
        [codeHash, client.client_id, redirectUri, resource, challenge, nowIso()]
      );
      if (!grant) {
        throw new OAuthError(400, "invalid_grant", "The authorization code is invalid, expired, or already used.");
      }
      await requireActiveActor(env, grant.actor_email, grant.actor_id);
      return oauthJson(res, 200, await issueTokenSet(env, grant, {
        kind: "authorization_code",
        tokenHash: codeHash
      }, clientSupportsRefresh(client)));
    }
    if (grantType === "refresh_token") {
      if (!clientSupportsRefresh(client)) {
        throw new OAuthError(400, "unsupported_grant_type", "This MCP client is not registered for refresh tokens.");
      }
      normalizeScope(req.body?.scope === undefined ? MCP_SCOPE : requiredFormString(req.body.scope, "scope"));
      const refreshToken = requiredFormString(req.body?.refresh_token, "refresh_token");
      const refreshTokenHash = await hashToken(refreshToken);
      const grant = await first<OAuthRefreshRow>(
        env.DB,
        `SELECT access_token_hash, client_id, actor_id, actor_email, actor_name, resource, scope
         FROM mcp_oauth_refresh_tokens
         WHERE token_hash = ? AND client_id = ? AND resource = ? AND expires_at > ?`,
        [refreshTokenHash, client.client_id, resource, nowIso()]
      );
      if (!grant) throw new OAuthError(400, "invalid_grant", "The refresh token is invalid, expired, or already used.");
      await requireActiveActor(env, grant.actor_email, grant.actor_id);
      return oauthJson(res, 200, await issueTokenSet(env, grant, {
        kind: "refresh_token",
        tokenHash: refreshTokenHash,
        revokedAccessTokenHash: grant.access_token_hash
      }, true));
    }
    throw new OAuthError(400, "unsupported_grant_type", "Bugspray supports authorization_code and refresh_token grants.");
  }));
}

export async function authenticateMcpOAuthToken(
  env: BugsprayBindings,
  token: string
): Promise<McpOAuthIdentity | null> {
  if (!token.startsWith("bs_oauth_access_") || token.length > 512) return null;
  const tokenHash = await hashToken(token);
  const row = await first<OAuthAccessRow>(
    env.DB,
    `SELECT access.client_id, access.actor_id, access.actor_email, access.actor_name, access.resource,
            access.scope, access.expires_at, access.revoked_at, access.last_used_at, clients.client_name,
            memberships.role AS actor_role
       FROM mcp_oauth_access_tokens access
       JOIN mcp_oauth_clients clients ON clients.client_id = access.client_id
       LEFT JOIN tenant_memberships memberships ON memberships.email = access.actor_email COLLATE NOCASE
      WHERE access.token_hash = ?`,
    [tokenHash]
  );
  if (!row || row.revoked_at || row.expires_at <= nowIso() || row.scope !== MCP_SCOPE ||
    row.resource !== mcpOAuthProtectedResourceMetadata(env).resource) return null;
  const role = row.actor_email
    ? row.actor_role
    : row.actor_id === await passwordActorId(env) ? "owner" : null;
  if (!role) return null;
  const lastUsedAt = row.last_used_at ? Date.parse(row.last_used_at) : 0;
  if (!Number.isFinite(lastUsedAt) || Date.now() - lastUsedAt > 60 * 60 * 1000) {
    try {
      await run(env.DB, "UPDATE mcp_oauth_access_tokens SET last_used_at = ? WHERE token_hash = ?", [nowIso(), tokenHash]);
    } catch (error) {
      console.error("Could not update MCP OAuth token activity", error);
    }
  }
  return {
    id: `oauth:${row.client_id}:${row.actor_id}`,
    name: `${row.actor_name} via ${row.client_name}`.slice(0, 200),
    role
  };
}

export async function pruneExpiredMcpOAuthGrants(env: BugsprayBindings, timestamp = nowIso()) {
  await env.DB.batch([
    statement(env.DB, "DELETE FROM mcp_oauth_authorization_requests WHERE expires_at <= ?", [timestamp]),
    statement(env.DB, "DELETE FROM mcp_oauth_authorization_codes WHERE expires_at <= ?", [timestamp]),
    statement(env.DB, "DELETE FROM mcp_oauth_refresh_tokens WHERE expires_at <= ?", [timestamp]),
    statement(env.DB, "DELETE FROM mcp_oauth_access_tokens WHERE expires_at <= ?", [timestamp]),
    statement(
      env.DB,
      "DELETE FROM mcp_oauth_registration_attempts WHERE registered_at < ?",
      [Date.parse(timestamp) - REGISTRATION_WINDOW_MS]
    ),
    statement(
      env.DB,
      `DELETE FROM mcp_oauth_clients
       WHERE last_used_at <= ?
         AND NOT EXISTS (SELECT 1 FROM mcp_oauth_authorization_requests WHERE client_id = mcp_oauth_clients.client_id)
         AND NOT EXISTS (SELECT 1 FROM mcp_oauth_authorization_codes WHERE client_id = mcp_oauth_clients.client_id)
         AND NOT EXISTS (SELECT 1 FROM mcp_oauth_access_tokens WHERE client_id = mcp_oauth_clients.client_id)
         AND NOT EXISTS (SELECT 1 FROM mcp_oauth_refresh_tokens WHERE client_id = mcp_oauth_clients.client_id)`,
      [new Date(Date.parse(timestamp) - INACTIVE_CLIENT_TTL_MS).toISOString()]
    )
  ]);
}

async function issueTokenSet(
  env: BugsprayBindings,
  grant: Omit<OAuthGrantRow, "redirect_uri" | "code_challenge" | "state">,
  source: {
    kind: "authorization_code" | "refresh_token";
    tokenHash: string;
    revokedAccessTokenHash?: string;
  },
  includeRefreshToken: boolean
) {
  const accessToken = randomSecret("bs_oauth_access_");
  const refreshToken = includeRefreshToken ? randomSecret("bs_oauth_refresh_") : null;
  const accessTokenHash = await hashToken(accessToken);
  const createdAt = nowIso();
  const sourceTable = source.kind === "authorization_code"
    ? "mcp_oauth_authorization_codes"
    : "mcp_oauth_refresh_tokens";
  const sourceColumn = source.kind === "authorization_code" ? "code_hash" : "token_hash";
  const currentPasswordActorId = await passwordActorId(env);
  try {
    const [issued] = await env.DB.batch([
      statement(
        env.DB,
        `INSERT INTO mcp_oauth_access_tokens
          (token_hash, grant_hash, client_id, actor_id, actor_email, actor_name, resource, scope, expires_at, created_at)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
         WHERE EXISTS (SELECT 1 FROM ${sourceTable} WHERE ${sourceColumn} = ?)
           AND (
             (? = '' AND ? = ?)
             OR (? <> '' AND EXISTS (
               SELECT 1 FROM tenant_memberships WHERE email = ? COLLATE NOCASE
             ))
           )`,
        [
          accessTokenHash,
          source.tokenHash,
          ...grantTokenValues(grant),
          new Date(Date.now() + ACCESS_TOKEN_TTL_MS).toISOString(),
          createdAt,
          source.tokenHash,
          grant.actor_email,
          grant.actor_id,
          currentPasswordActorId,
          grant.actor_email,
          grant.actor_email
        ]
      ),
      ...(refreshToken ? [statement(
        env.DB,
        `INSERT INTO mcp_oauth_refresh_tokens
          (token_hash, access_token_hash, client_id, actor_id, actor_email, actor_name, resource, scope,
           expires_at, created_at)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
         WHERE EXISTS (SELECT 1 FROM mcp_oauth_access_tokens WHERE token_hash = ?)`,
        [
          await hashToken(refreshToken),
          accessTokenHash,
          ...grantTokenValues(grant),
          new Date(Date.now() + REFRESH_TOKEN_TTL_MS).toISOString(),
          createdAt,
          accessTokenHash
        ]
      )] : []),
      ...(source.revokedAccessTokenHash ? [statement(
        env.DB,
        `UPDATE mcp_oauth_access_tokens SET revoked_at = COALESCE(revoked_at, ?)
         WHERE token_hash = ?
           AND EXISTS (SELECT 1 FROM mcp_oauth_access_tokens WHERE token_hash = ?)`,
        [createdAt, source.revokedAccessTokenHash, accessTokenHash]
      )] : []),
      statement(
        env.DB,
        `DELETE FROM ${sourceTable} WHERE ${sourceColumn} = ?
           AND EXISTS (SELECT 1 FROM mcp_oauth_access_tokens WHERE token_hash = ?)`,
        [source.tokenHash, accessTokenHash]
      ),
      conditionalAuditStatement(
        env,
        grant.actor_id,
        "ISSUE_MCP_OAUTH_TOKEN",
        `mcp-oauth-client:${grant.client_id}`,
        200,
        "EXISTS (SELECT 1 FROM mcp_oauth_access_tokens WHERE token_hash = ?)",
        [accessTokenHash],
        createdAt
      )
    ]);
    if (!Number(issued.meta.changes || 0)) {
      throw new OAuthError(400, "invalid_grant", "The OAuth grant is no longer active.");
    }
  } catch (error) {
    if (String(error).includes("mcp_oauth_access_tokens.grant_hash")) {
      throw new OAuthError(400, "invalid_grant", "The OAuth grant was already used.");
    }
    throw error;
  }
  return {
    access_token: accessToken,
    token_type: "Bearer",
    expires_in: ACCESS_TOKEN_TTL_MS / 1000,
    ...(refreshToken ? { refresh_token: refreshToken } : {}),
    scope: grant.scope
  };
}

async function registeredClient(env: BugsprayBindings, clientId: string) {
  const client = await first<OAuthClientRow>(
    env.DB,
    `UPDATE mcp_oauth_clients SET last_used_at = ? WHERE client_id = ?
     RETURNING client_id, client_name, redirect_uris, grant_types`,
    [nowIso(), clientId]
  );
  if (!client) throw new OAuthError(400, "invalid_client", "The MCP OAuth client is not registered.");
  return client;
}

function clientSupportsRefresh(client: OAuthClientRow) {
  return parseJsonStrings(client.grant_types).includes("refresh_token");
}

function authorizedRedirectUri(client: OAuthClientRow, value: string) {
  const normalized = redirectUri(value);
  const allowed = parseJsonStrings(client.redirect_uris);
  if (!allowed.some((candidate) => redirectUrisMatch(normalized, candidate))) {
    throw new OAuthError(400, "invalid_redirect_uri", "redirect_uri is not registered for this client.");
  }
  return normalized;
}

function redirectUriList(value: unknown) {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_REDIRECT_URIS) {
    throw new OAuthError(400, "invalid_redirect_uri", `redirect_uris must contain between 1 and ${MAX_REDIRECT_URIS} entries.`);
  }
  const values = [...new Set(value.map((candidate) => redirectUri(candidate)))];
  if (values.length !== value.length) throw new OAuthError(400, "invalid_redirect_uri", "redirect_uris must not contain duplicates.");
  return values;
}

function redirectUri(value: unknown) {
  if (typeof value !== "string" || value.length < 1 || value.length > 2_048) {
    throw new OAuthError(400, "invalid_redirect_uri", "Each redirect URI must be a bounded absolute URL.");
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new OAuthError(400, "invalid_redirect_uri", "Each redirect URI must be a valid absolute URL.");
  }
  const loopback = ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
  if ((url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) ||
    url.username || url.password || url.hash) {
    throw new OAuthError(400, "invalid_redirect_uri", "Redirect URIs must use HTTPS or loopback HTTP and cannot contain credentials or fragments.");
  }
  return url.href;
}

function redirectUrisMatch(requested: string, registered: string) {
  if (requested === registered) return true;
  const requestedUrl = new URL(requested);
  const registeredUrl = new URL(registered);
  const loopbackHosts = new Set(["127.0.0.1", "[::1]", "localhost"]);
  return loopbackHosts.has(requestedUrl.hostname) &&
    requestedUrl.hostname === registeredUrl.hostname &&
    requestedUrl.protocol === registeredUrl.protocol &&
    requestedUrl.pathname === registeredUrl.pathname &&
    requestedUrl.search === registeredUrl.search;
}

function normalizeScope(value: string) {
  const scopes = [...new Set(value.trim().split(/\s+/).filter(Boolean))];
  if (scopes.length !== 1 || scopes[0] !== MCP_SCOPE) {
    throw new OAuthError(400, "invalid_scope", "Bugspray MCP connections require the mcp scope.");
  }
  return MCP_SCOPE;
}

function publicOrigin(env: Pick<BugsprayBindings, "QA_SUITE_PUBLIC_URL">) {
  return new URL(env.QA_SUITE_PUBLIC_URL).origin;
}

function objectBody(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new OAuthError(400, "invalid_request", "The OAuth request body must be a JSON object.");
  }
  return value as Record<string, unknown>;
}

function stringSet(value: unknown, field: string) {
  if (!Array.isArray(value) || !value.length || value.some((candidate) => typeof candidate !== "string" || !candidate)) {
    throw new OAuthError(400, "invalid_request", `${field} must be a non-empty string array.`);
  }
  const values = [...new Set(value as string[])];
  if (values.length !== value.length) throw new OAuthError(400, "invalid_request", `${field} must not contain duplicates.`);
  return values;
}

function requiredPrintableString(value: unknown, field: string, maxLength: number) {
  if (typeof value !== "string") throw new OAuthError(400, "invalid_request", `${field} is required.`);
  const normalized = value.trim();
  if (!normalized || normalized.length > maxLength || /[\u0000-\u001f\u007f]/.test(normalized)) {
    throw new OAuthError(400, "invalid_request", `${field} must contain printable text no longer than ${maxLength} characters.`);
  }
  return normalized;
}

function queryString(value: unknown, field: string) {
  if (typeof value !== "string" || !value || value.length > 2_048) {
    throw new OAuthError(400, "invalid_request", `${field} is required and must be a bounded string.`);
  }
  return value;
}

function validatedResource(resource: string, env: Pick<BugsprayBindings, "QA_SUITE_PUBLIC_URL">) {
  if (resource !== mcpOAuthProtectedResourceMetadata(env).resource) {
    throw new OAuthError(400, "invalid_request", "The OAuth resource must identify this tenant's MCP endpoint.");
  }
  return resource;
}

function optionalQueryString(value: unknown) {
  if (value === undefined) return null;
  return queryString(value, "state");
}

function requiredFormString(value: unknown, field: string) {
  return queryString(value, field);
}

function parseJsonStrings(value: string) {
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) && parsed.every((candidate) => typeof candidate === "string") ? parsed : [];
  } catch {
    return [];
  }
}

function grantTokenValues(
  grant: Pick<OAuthGrantRow, "client_id" | "actor_id" | "actor_email" | "actor_name" | "resource" | "scope">
) {
  return [grant.client_id, grant.actor_id, grant.actor_email, grant.actor_name, grant.resource, grant.scope];
}

async function responseActor(res: express.Response, env: BugsprayBindings): Promise<McpOAuthActor> {
  const identity = res.locals.bugsprayIdentity as AccessIdentity | undefined;
  if (!identity) throw new OAuthError(401, "access_denied", "Sign in to Bugspray before authorizing this connection.");
  const id = identity.email || await passwordActorId(env);
  return {
    id,
    email: identity.email || "",
    name: identity.name?.trim() || identity.email || identity.id,
    role: identity.role || "owner"
  };
}

async function requireActiveActor(env: BugsprayBindings, email: string, actorId: string) {
  if (!await activeActorRole(env, email, actorId)) {
    throw new OAuthError(400, "invalid_grant", "The Bugspray user no longer has access to this tenant.");
  }
}

async function activeActorRole(env: BugsprayBindings, email: string, actorId: string): Promise<TenantRole | null> {
  if (!email) return actorId === await passwordActorId(env) ? "owner" : null;
  const membership = await first<{ role: TenantRole }>(
    env.DB,
    "SELECT role FROM tenant_memberships WHERE email = ? COLLATE NOCASE",
    [email]
  );
  return membership?.role || null;
}

async function passwordActorId(env: BugsprayBindings) {
  return `password-admin:${await hashToken(`${env.QA_SUITE_TOKEN}\0${env.BUGSPRAY_ADMIN_PASSWORD || ""}`)}`;
}

async function pkceChallenge(verifier: string) {
  return hashToken(verifier);
}

function randomSecret(prefix: string) {
  return `${prefix}${crypto.randomUUID().replaceAll("-", "")}${crypto.randomUUID().replaceAll("-", "")}`;
}

function redirectAuthorizationError(
  req: express.Request,
  res: express.Response,
  env: BugsprayBindings,
  redirectUri: string,
  state: string | null,
  code: OAuthErrorCode,
  description: string
) {
  const location = new URL(redirectUri);
  location.searchParams.set("error", code);
  location.searchParams.set("error_description", description);
  if (state) location.searchParams.set("state", state);
  location.searchParams.set("iss", publicOrigin(env));
  authorizationRedirectResponse(req, res, location.href);
}

function authorizationRedirectResponse(req: express.Request, res: express.Response, redirectTo: string) {
  if ((req.header("accept") || "").split(",").some((value) => value.trim().startsWith("application/json"))) {
    return oauthJson(res, 200, { redirectTo });
  }
  return res.redirect(302, redirectTo);
}

function oauthRoute(
  handler: (req: express.Request, res: express.Response) => unknown | Promise<unknown>
): express.RequestHandler {
  return (req, res) => {
    Promise.resolve(handler(req, res)).catch((error) => {
      if (error instanceof OAuthError) return oauthJson(res, error.status, {
        error: error.code,
        error_description: error.message
      });
      console.error("MCP OAuth request failed", error);
      return oauthJson(res, 500, {
        error: "server_error",
        error_description: "Bugspray could not complete the OAuth request."
      });
    });
  };
}

function oauthJson(res: express.Response, status: number, body: unknown) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Pragma", "no-cache");
  return res.status(status).json(body);
}
