import { importJWK, jwtVerify, type JWK } from "jose";
import type { BugsprayBindings } from "./cloudflare-storage.js";

export type IntegrationBrokerConfig = {
  fetcher: Fetcher;
  publicKey: CryptoKey;
  publicUrl: string;
  token: string;
};

const brokerKeys = new Map<string, Promise<CryptoKey>>();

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

export async function brokerRequest<T>(
  config: IntegrationBrokerConfig,
  pathname: string,
  tenantId: string,
  body: Record<string, unknown>
): Promise<T> {
  const response = await config.fetcher.fetch(new Request(`${config.publicUrl}${pathname}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${config.token}`,
      "Content-Type": "application/json",
      "X-Bugspray-Tenant": tenantId
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000)
  }));
  const result = await response.json().catch(() => null) as (T & { error?: string }) | null;
  if (!response.ok || !result) {
    throw Object.assign(new Error(result?.error || `The integration broker returned HTTP ${response.status}.`), { status: 502 });
  }
  return result;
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
