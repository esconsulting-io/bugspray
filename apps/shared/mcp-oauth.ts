import { sha256TextBase64Url } from "./crypto.js";

export const MCP_SCOPE = "mcp";
export const AUTHORIZATION_REQUEST_TTL_MS = 10 * 60 * 1000;
export const AUTHORIZATION_CODE_TTL_MS = 5 * 60 * 1000;
export const ACCESS_TOKEN_TTL_MS = 60 * 60 * 1000;
export const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const INACTIVE_CLIENT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_REDIRECT_URIS = 10;

export type OAuthClientRow = {
  client_id: string;
  client_name: string;
  redirect_uris: string;
  grant_types: string;
};

export type ValidatedClientRegistration = {
  clientName: string;
  redirectUris: string[];
  grantTypes: string[];
  responseTypes: string[];
  scope: typeof MCP_SCOPE;
};

export type OAuthErrorCode =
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

export class OAuthError extends Error {
  constructor(
    readonly status: number,
    readonly code: OAuthErrorCode,
    message: string
  ) {
    super(message);
  }
}

export function mcpProtectedResourceMetadata(origin: string, resourceDocumentation: string) {
  return {
    resource: `${origin}/mcp`,
    authorization_servers: [origin],
    scopes_supported: [MCP_SCOPE],
    resource_documentation: resourceDocumentation
  };
}

export function mcpAuthorizationServerMetadata(origin: string) {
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

export function mcpChallenge(origin: string) {
  return `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp", scope="${MCP_SCOPE}"`;
}

export function validatedClientRegistration(value: unknown): ValidatedClientRegistration {
  const input = objectBody(value);
  const clientName = input.client_name === undefined
    ? "MCP client"
    : requiredPrintableString(input.client_name, "client_name", 100);
  const redirectUris = redirectUriList(input.redirect_uris);
  const grantTypes = stringSet(input.grant_types ?? ["authorization_code", "refresh_token"], "grant_types");
  const responseTypes = stringSet(input.response_types ?? ["code"], "response_types");
  const scope = input.scope === undefined
    ? MCP_SCOPE
    : normalizeScope(requiredPrintableString(input.scope, "scope", 100));
  if (!grantTypes.includes("authorization_code") ||
    grantTypes.some((grantType) => !["authorization_code", "refresh_token"].includes(grantType))) {
    throw new OAuthError(400, "invalid_request",
      "grant_types must contain authorization_code and may contain refresh_token.");
  }
  if (responseTypes.length !== 1 || responseTypes[0] !== "code") {
    throw new OAuthError(400, "invalid_request", "response_types must contain only code.");
  }
  if ((input.token_endpoint_auth_method ?? "none") !== "none") {
    throw new OAuthError(400, "invalid_client_metadata",
      "Bugspray supports public PKCE clients with token_endpoint_auth_method none.");
  }
  return { clientName, redirectUris, grantTypes, responseTypes, scope };
}

export function registrationRateLimitValues(
  registrationId: string,
  clientKey: string,
  registeredAt: number,
  windowMs: number,
  perClientLimit: number,
  globalLimit: number
) {
  return [
    registrationId,
    clientKey,
    registeredAt,
    clientKey,
    registeredAt - windowMs,
    perClientLimit,
    registeredAt - windowMs,
    globalLimit
  ];
}

export function clientRegistrationStorageValues(
  clientId: string,
  registration: ValidatedClientRegistration,
  createdAt: string,
  registrationId: string
) {
  return [
    clientId,
    registration.clientName,
    JSON.stringify(registration.redirectUris),
    JSON.stringify(registration.grantTypes),
    JSON.stringify(registration.responseTypes),
    createdAt,
    createdAt,
    registrationId
  ];
}

export function oauthTokenSet(
  accessToken: string,
  refreshToken: string | null,
  scope: string
) {
  return {
    access_token: accessToken,
    token_type: "Bearer",
    expires_in: ACCESS_TOKEN_TTL_MS / 1000,
    ...(refreshToken ? { refresh_token: refreshToken } : {}),
    scope
  };
}

export function clientSupportsRefresh(client: OAuthClientRow) {
  return parseJsonStrings(client.grant_types).includes("refresh_token");
}

export function authorizedRedirectUri(client: OAuthClientRow, value: string) {
  const normalized = redirectUri(value);
  const allowed = parseJsonStrings(client.redirect_uris);
  if (!allowed.some((candidate) => redirectUrisMatch(normalized, candidate))) {
    throw new OAuthError(400, "invalid_redirect_uri", "redirect_uri is not registered for this client.");
  }
  return normalized;
}

export function redirectUriList(value: unknown) {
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

export function normalizeScope(value: string): typeof MCP_SCOPE {
  const scopes = [...new Set(value.trim().split(/\s+/).filter(Boolean))];
  if (scopes.length !== 1 || scopes[0] !== MCP_SCOPE) {
    throw new OAuthError(400, "invalid_scope", "Bugspray MCP connections require the mcp scope.");
  }
  return MCP_SCOPE;
}

export function objectBody(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new OAuthError(400, "invalid_request", "The OAuth request body must be a JSON object.");
  }
  return value as Record<string, unknown>;
}

export function stringSet(value: unknown, field: string) {
  if (!Array.isArray(value) || !value.length || value.some((candidate) => typeof candidate !== "string" || !candidate)) {
    throw new OAuthError(400, "invalid_request", `${field} must be a non-empty string array.`);
  }
  const values = [...new Set(value as string[])];
  if (values.length !== value.length) throw new OAuthError(400, "invalid_request", `${field} must not contain duplicates.`);
  return values;
}

export function requiredPrintableString(value: unknown, field: string, maxLength: number) {
  if (typeof value !== "string") throw new OAuthError(400, "invalid_request", `${field} is required.`);
  const normalized = value.trim();
  if (!normalized || normalized.length > maxLength || /[\u0000-\u001f\u007f]/.test(normalized)) {
    throw new OAuthError(400, "invalid_request", `${field} must contain printable text no longer than ${maxLength} characters.`);
  }
  return normalized;
}

export function requiredOAuthString(value: unknown, field: string) {
  if (typeof value !== "string" || !value || value.length > 2_048) {
    throw new OAuthError(400, "invalid_request", `${field} is required and must be a bounded string.`);
  }
  return value;
}

export function parseJsonStrings(value: string) {
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) && parsed.every((candidate) => typeof candidate === "string") ? parsed : [];
  } catch {
    return [];
  }
}

export function pkceChallenge(verifier: string) {
  return sha256TextBase64Url(verifier);
}

export function randomSecret(prefix: string) {
  return `${prefix}${crypto.randomUUID().replaceAll("-", "")}${crypto.randomUUID().replaceAll("-", "")}`;
}
