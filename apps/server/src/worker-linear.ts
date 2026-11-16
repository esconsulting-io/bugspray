import { type BugsprayBindings, decryptJson, encryptJson, first, run } from "./cloudflare-storage.js";
import { brokerRequest, readIntegrationBrokerConfig } from "./integration-broker.js";
import { DEFAULT_LINEAR_API_URL, readLinearOAuthConfig, refreshLinearTokens, type LinearOAuthTokens } from "./linear.js";
import { HttpError } from "./validation.js";

// The Worker tenant's Linear OAuth connection, shared by findings (worker-app.ts) and the merge-risk
// planned-ticket gate (automatic-pr-runtime.ts). Kept out of worker-app.ts so the automatic PR runtime,
// which worker-app imports dynamically, can use it without an import cycle.

export function linearConfig(env: BugsprayBindings) {
  return readLinearOAuthConfig({
    clientId: env.BUGSPRAY_LINEAR_CLIENT_ID,
    clientSecret: env.BUGSPRAY_LINEAR_CLIENT_SECRET,
    apiUrl: env.LINEAR_API_URL,
    oauthUrl: env.LINEAR_OAUTH_URL
  });
}

export function linearApiUrl(env: BugsprayBindings) {
  return env.LINEAR_API_URL?.trim() || DEFAULT_LINEAR_API_URL;
}

/** The tenant's current Linear access token, refreshed (through the broker when configured) shortly before expiry. */
export async function linearAccessToken(env: BugsprayBindings) {
  const row = await first(env.DB, "SELECT linear_oauth_tokens, linear_workspace_id FROM settings WHERE id = 1");
  const encrypted = String(row?.linear_oauth_tokens || "");
  const workspaceId = String(row?.linear_workspace_id || "");
  if (!encrypted || !workspaceId) throw new HttpError(409, "Connect Linear before selecting a team or creating an issue.");
  const tokens = await decryptJson<LinearOAuthTokens>(env.BUGSPRAY_DATA_KEY, encrypted);
  if (!tokens.accessToken || !tokens.refreshToken || !Number.isFinite(tokens.expiresAt)) {
    throw new Error("The stored Linear OAuth token is invalid.");
  }
  if (tokens.expiresAt > Date.now() + 60_000) return tokens.accessToken;
  const broker = await readIntegrationBrokerConfig(env);
  let refreshed: LinearOAuthTokens;
  if (broker) {
    refreshed = await brokerRequest<LinearOAuthTokens>(
      broker,
      "/internal/linear/refresh",
      env.BUGSPRAY_TENANT_ID,
      { refreshToken: tokens.refreshToken, workspaceId }
    );
  } else {
    const config = linearConfig(env);
    if (!config) throw new HttpError(409, "Restore the Linear OAuth deployment secrets before creating issues.");
    refreshed = await refreshLinearTokens(config, tokens.refreshToken);
  }
  if (!refreshed.accessToken || !refreshed.refreshToken || !Number.isFinite(refreshed.expiresAt)) {
    throw new Error("The Linear integration broker returned invalid OAuth tokens.");
  }
  await run(
    env.DB,
    "UPDATE settings SET linear_oauth_tokens = ? WHERE id = 1",
    [await encryptJson(env.BUGSPRAY_DATA_KEY, refreshed)]
  );
  return refreshed.accessToken;
}

/** The `Bearer …` header for the tenant's Linear connection; throws when Linear is not connected. */
export function workerLinearAuthorization(env: BugsprayBindings) {
  return async () => `Bearer ${await linearAccessToken(env)}`;
}
