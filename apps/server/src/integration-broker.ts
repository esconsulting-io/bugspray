import { importJWK, jwtVerify, type JWK } from "jose";
import type { BugsprayBindings } from "./cloudflare-storage.js";

export type IntegrationBrokerConfig = {
  fetcher: Fetcher;
  publicKey: CryptoKey;
  publicUrl: string;
  token: string;
};

const brokerKeys = new Map<string, Promise<CryptoKey>>();
// brokerRequest's flat 30s covers a whole JSON exchange, which is right when the response is a few
// kilobytes. A streamed response cannot be timed that way: a repository archive can legitimately
// take minutes to arrive, and cutting a healthy download off at 30s would be a failure this code
// caused rather than one it caught. So the streaming path spends the same 30s waiting for response
// headers -- a broker that never answers still fails fast -- and stops counting once they arrive.
const BROKER_HEADERS_TIMEOUT_MS = 30_000;

export async function readIntegrationBrokerConfig(env: BugsprayBindings): Promise<IntegrationBrokerConfig | null> {
  const publicUrl = env.BUGSPRAY_BROKER_PUBLIC_URL?.trim().replace(/\/$/, "") || "";
  const publicJwk = env.BUGSPRAY_BROKER_PUBLIC_JWK?.trim() || "";
  const token = env.BUGSPRAY_BROKER_TOKEN?.trim() || "";
  const configured = Boolean(env.INTEGRATION_BROKER || publicUrl || publicJwk || token);
  if (!configured) return null;
  if (!env.INTEGRATION_BROKER || !publicUrl || !publicJwk || token.length < 32) {
    throw new Error("INTEGRATION_BROKER and all BUGSPRAY_BROKER_* bindings must be configured together.");
  }
  const url = new URL(publicUrl);
  if (url.protocol !== "https:" || url.origin !== publicUrl || url.port) {
    throw new Error("BUGSPRAY_BROKER_PUBLIC_URL must be an HTTPS origin without a custom port.");
  }
  let key = brokerKeys.get(publicJwk);
  if (!key) {
    key = importBrokerKey(publicJwk);
    brokerKeys.set(publicJwk, key);
  }
  return { fetcher: env.INTEGRATION_BROKER, publicKey: await key, publicUrl, token };
}

function brokerJsonRequest(config: IntegrationBrokerConfig, pathname: string, tenantId: string, body: Record<string, unknown>, signal: AbortSignal) {
  return new Request(`${config.publicUrl}${pathname}`, { method: "POST", body: JSON.stringify(body), signal,
    headers: { Authorization: `Bearer ${config.token}`, "Content-Type": "application/json", "X-Bugspray-Tenant": tenantId } });
}

export async function brokerRequest<T>(
  config: IntegrationBrokerConfig,
  pathname: string,
  tenantId: string,
  body: Record<string, unknown>,
  options: { preserveSafeClientErrors?: boolean; signal?: AbortSignal; timeoutMs?: number } = {}
): Promise<T> {
  const signal = AbortSignal.any([AbortSignal.timeout(options.timeoutMs ?? 30_000), ...(options.signal ? [options.signal] : [])]);
  const response = await config.fetcher.fetch(brokerJsonRequest(config, pathname, tenantId, body, signal));
  const result = await response.json().catch(() => null) as
    (T & { error?: string; error_description?: string }) | null;
  if (!response.ok || !result) {
    const safeClientStatus = options.preserveSafeClientErrors && [400, 403, 404, 409, 429].includes(response.status);
    throw Object.assign(new Error(
      result?.error_description || result?.error || `The integration broker returned HTTP ${response.status}.`
    ), { status: safeClientStatus ? response.status : 502 });
  }
  return result;
}

/**
 * brokerRequest for a response that must not be buffered: the raw `Response` comes back with its
 * body unread, so a caller can stream it on.
 *
 * The request itself is still small JSON, and the headers and error contract are brokerRequest's:
 * a non-ok response throws with the broker's own error message rather than surfacing as an empty
 * stream. Only the success path differs, by handing the body over instead of parsing it.
 */
export async function brokerStream(
  config: IntegrationBrokerConfig,
  pathname: string,
  tenantId: string,
  body: Record<string, unknown>
): Promise<Response> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), BROKER_HEADERS_TIMEOUT_MS);
  let response: Response;
  try {
    response = await config.fetcher.fetch(brokerJsonRequest(config, pathname, tenantId, body, controller.signal));
  } finally {
    // Cleared before the body is touched, so the timer can only ever fire on a broker that never
    // sent headers -- never on a download that is making progress.
    clearTimeout(timeout);
  }
  if (!response.ok) {
    const result = await response.json().catch(() => null) as { error?: string } | null;
    throw Object.assign(
      new Error(result?.error || `The integration broker returned HTTP ${response.status}.`),
      { status: 502 }
    );
  }
  return response;
}

export async function verifyBrokerResult<T extends Record<string, unknown>>(
  config: IntegrationBrokerConfig,
  result: string,
  tenantId: string,
  publicOrigin: string,
  kind: string
) {
  try {
    const { payload } = await jwtVerify(result, config.publicKey, {
      algorithms: ["ES256"],
      audience: publicOrigin,
      issuer: config.publicUrl
    });
    if (payload.tenantId !== tenantId || payload.kind !== kind || !payload.jti) {
      throw new Error("mismatched broker result");
    }
    return payload as T & typeof payload;
  } catch {
    throw Object.assign(new Error("A valid signed integration broker result is required."), { status: 401 });
  }
}

async function importBrokerKey(value: string) {
  let jwk: JWK;
  try {
    jwk = JSON.parse(value) as JWK;
  } catch {
    throw new Error("BUGSPRAY_BROKER_PUBLIC_JWK must be a JSON Web Key.");
  }
  if (
    jwk.kty !== "EC" || jwk.crv !== "P-256" || typeof jwk.x !== "string" ||
    typeof jwk.y !== "string" || jwk.d
  ) {
    throw new Error("BUGSPRAY_BROKER_PUBLIC_JWK must contain a public P-256 key.");
  }
  const key = await importJWK(jwk, "ES256");
  if (!(key instanceof CryptoKey)) throw new Error("BUGSPRAY_BROKER_PUBLIC_JWK must contain a public ES256 key.");
  return key;
}
