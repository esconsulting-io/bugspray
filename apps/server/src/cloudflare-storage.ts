/// <reference types="@cloudflare/workers-types" />

export type BugsprayBindings = {
  ASSETS: Fetcher;
  ARTIFACTS: R2Bucket;
  DB: D1Database;
  REPRO_QUEUE: Queue<RunnerQueueMessage>;
  REPRO_CONTAINER: DurableObjectNamespace;
  INTEGRATION_BROKER?: Fetcher;
  BUGSPRAY_ADMIN_PASSWORD?: string;
  BUGSPRAY_ACCESS_AUD?: string;
  BUGSPRAY_ACCESS_TEAM_DOMAIN?: string;
  BUGSPRAY_ACCEPT_LEGACY_RUNNER_CALLBACKS?: string;
  BUGSPRAY_BOOTSTRAP_OWNER_EMAIL?: string;
  BUGSPRAY_BROKER_PUBLIC_JWK?: string;
  BUGSPRAY_BROKER_PUBLIC_URL?: string;
  BUGSPRAY_BROKER_TOKEN?: string;
  BUGSPRAY_DATA_KEY: string;
  BUGSPRAY_ENFORCE_PUBLIC_ORIGIN?: string;
  BUGSPRAY_HUMAN_AUTH_MODE?: string;
  BUGSPRAY_RELEASE_SHA?: string;
  BUGSPRAY_SUSPENDED?: string;
  BUGSPRAY_TENANT_ID: string;
  BUGSPRAY_TENANT_NAME: string;
  CF_ACCESS_CLIENT_ID?: string;
  CF_ACCESS_CLIENT_SECRET?: string;
  BUGSPRAY_GITHUB_APP_ID?: string;
  BUGSPRAY_GITHUB_APP_SLUG?: string;
  BUGSPRAY_GITHUB_APP_PRIVATE_KEY?: string;
  GITHUB_API_URL?: string;
  BUGSPRAY_SLACK_CLIENT_ID?: string;
  BUGSPRAY_SLACK_CLIENT_SECRET?: string;
  SLACK_API_URL?: string;
  QA_SUITE_PUBLIC_URL: string;
  QA_SUITE_TOKEN: string;
};

export type RunnerQueueMessage = {
  jobId: string;
  tenantId?: string;
  token: string;
};

export type SqlValue = string | number | null;

export async function first<T extends Record<string, unknown>>(
  db: D1Database,
  sql: string,
  values: SqlValue[] = []
) {
  return db.prepare(sql).bind(...values).first<T>();
}

export async function all<T extends Record<string, unknown>>(
  db: D1Database,
  sql: string,
  values: SqlValue[] = []
) {
  return (await db.prepare(sql).bind(...values).all<T>()).results;
}

export async function run(db: D1Database, sql: string, values: SqlValue[] = []) {
  return db.prepare(sql).bind(...values).run();
}

export function statement(db: D1Database, sql: string, values: SqlValue[] = []) {
  return db.prepare(sql).bind(...values);
}

export async function encryptJson(secret: string, value: unknown) {
  const key = await dataKey(secret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = new TextEncoder().encode(JSON.stringify(value));
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plaintext);
  return `v1.${base64Url(iv)}.${base64Url(new Uint8Array(ciphertext))}`;
}

export async function decryptJson<T>(secret: string, value: string): Promise<T> {
  const [version, ivValue, ciphertextValue] = value.split(".");
  if (version !== "v1" || !ivValue || !ciphertextValue) throw new Error("Encrypted value is malformed.");
  const key = await dataKey(secret);
  const plaintext = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: fromBase64Url(ivValue) },
    key,
    fromBase64Url(ciphertextValue)
  );
  return JSON.parse(new TextDecoder().decode(plaintext)) as T;
}

export async function hashToken(token: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return base64Url(new Uint8Array(digest));
}

function base64Url(value: Uint8Array) {
  let binary = "";
  for (const byte of value) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function fromBase64Url(value: string) {
  const padded = value.replaceAll("-", "+").replaceAll("_", "/").padEnd(Math.ceil(value.length / 4) * 4, "=");
  const binary = atob(padded);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

export function validateDataKey(secret: string) {
  try {
    if (!/^[A-Za-z0-9_-]+$/.test(secret) || fromBase64Url(secret).byteLength !== 32) throw new Error("invalid key");
  } catch {
    throw new Error("BUGSPRAY_DATA_KEY must be a base64url-encoded 32-byte key.");
  }
}

async function dataKey(secret: string) {
  validateDataKey(secret);
  const bytes = fromBase64Url(secret);
  return crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]);
}
