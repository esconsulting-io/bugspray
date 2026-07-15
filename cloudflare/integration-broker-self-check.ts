import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { exportJWK, generateKeyPair, importJWK, jwtVerify } from "jose";
import broker from "./integration-broker.js";
import { hashToken, type SqlValue } from "../apps/server/src/cloudflare-storage.js";

const root = path.resolve(import.meta.dirname, "..");
const database = new DatabaseSync(":memory:");
database.exec("PRAGMA foreign_keys = ON");
database.exec(await readFile(path.join(root, "broker-migrations", "0001_initial.sql"), "utf8"));

function bound(sql: string, values: SqlValue[]) {
  const statement = database.prepare(sql);
  return {
    first: async () => (statement.get(...values) as Record<string, unknown> | undefined) || null,
    all: async () => ({ results: statement.all(...values), success: true }),
    run: async () => {
      const result = statement.run(...values);
      return { success: true, meta: { changes: Number(result.changes) }, results: [] };
    }
  };
}

const db = {
  prepare(sql: string) {
    return { bind: (...values: SqlValue[]) => bound(sql, values) };
  }
};
const tenantToken = "broker-tenant-token-that-is-at-least-32-characters";
const now = new Date().toISOString();
database.prepare(
  "INSERT INTO broker_tenants (id, public_origin, token_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?)"
).run("abc-corp", "https://abc-corp.bugspray.io", await hashToken(tenantToken), now, now);

const { privateKey, publicKey } = await generateKeyPair("ES256", { extractable: true });
const privateJwk = JSON.stringify({ ...await exportJWK(privateKey), alg: "ES256", use: "sig" });
const publicJwkValue = { ...await exportJWK(publicKey), alg: "ES256", use: "sig" };
const publicJwk = JSON.stringify(publicJwkValue);
const env = {
  CONTROL_DB: db,
  BUGSPRAY_BROKER_PUBLIC_JWK: publicJwk,
  BUGSPRAY_BROKER_PUBLIC_URL: "https://integrations.bugspray.io",
  BUGSPRAY_BROKER_SIGNING_JWK: privateJwk,
  BUGSPRAY_GITHUB_APP_ID: "123",
  BUGSPRAY_GITHUB_APP_SLUG: "bugspray",
  BUGSPRAY_GITHUB_APP_PRIVATE_KEY: "-----BEGIN PRIVATE KEY-----\nAA==\n-----END PRIVATE KEY-----",
  BUGSPRAY_SLACK_CLIENT_ID: "slack-client",
  BUGSPRAY_SLACK_CLIENT_SECRET: "slack-secret"
};

const response = await broker.fetch!(new Request("https://integrations.bugspray.io/internal/slack/authorize", {
  method: "POST",
  headers: {
    Authorization: `Bearer ${tenantToken}`,
    "Content-Type": "application/json",
    "X-Bugspray-Tenant": "abc-corp"
  },
  body: JSON.stringify({ actor: "owner@example.com", state: "a".repeat(64) })
}), env as never, {} as never);
assert.equal(response.status, 200);
const result = await response.json() as { url: string };
const state = new URL(result.url).searchParams.get("state");
assert.ok(state);
const { payload } = await jwtVerify(state, await importJWK(publicJwkValue, "ES256"), {
  audience: "slack",
  issuer: "https://integrations.bugspray.io"
});
assert.equal(payload.tenantId, "abc-corp");
assert.equal(payload.tenantState, "a".repeat(64));
assert.equal(payload.actor, "owner@example.com");
assert.equal(database.prepare("SELECT COUNT(*) AS count FROM oauth_transactions").get()?.count, 1);

const denied = await broker.fetch!(new Request("https://integrations.bugspray.io/internal/slack/authorize", {
  method: "POST",
  headers: {
    Authorization: "Bearer wrong-token-that-is-at-least-32-characters",
    "Content-Type": "application/json",
    "X-Bugspray-Tenant": "abc-corp"
  },
  body: JSON.stringify({ actor: "owner@example.com", state: "a".repeat(64) })
}), env as never, {} as never);
assert.equal(denied.status, 401);

const invalidState = await broker.fetch!(new Request("https://integrations.bugspray.io/internal/slack/authorize", {
  method: "POST",
  headers: {
    Authorization: `Bearer ${tenantToken}`,
    "Content-Type": "application/json",
    "X-Bugspray-Tenant": "abc-corp"
  },
  body: JSON.stringify({ actor: "owner@example.com", state: "not-valid" })
}), env as never, {} as never);
assert.equal(invalidState.status, 400);

const originalFetch = globalThis.fetch;
globalThis.fetch = async (input) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.hostname === "slack.com") {
    return new Response(JSON.stringify({
      ok: true,
      access_token: "xoxb-self-check",
      team: { id: "T_SHARED", name: "Shared workspace" }
    }), { headers: { "Content-Type": "application/json" } });
  }
  if (url.origin === "https://abc-corp.bugspray.io") return new Response(null, { status: 204 });
  throw new Error(`Unexpected fetch in broker self-check: ${url}`);
};
try {
  const callback = await broker.fetch!(new Request(
    `https://integrations.bugspray.io/oauth/slack/callback?state=${encodeURIComponent(state)}&code=slack-code`
  ), env as never, {} as never);
  assert.equal(callback.status, 302);
  assert.equal(
    database.prepare("SELECT tenant_id FROM broker_slack_workspaces WHERE team_id = ?").get("T_SHARED")?.tenant_id,
    "abc-corp"
  );

  const replay = await broker.fetch!(new Request(
    `https://integrations.bugspray.io/oauth/slack/callback?state=${encodeURIComponent(state)}&code=slack-code`
  ), env as never, {} as never);
  assert.equal(replay.status, 400);

  const acmeToken = "acme-broker-token-that-is-at-least-32-characters";
  database.prepare(
    "INSERT INTO broker_tenants (id, public_origin, token_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?)"
  ).run("acme", "https://acme.bugspray.io", await hashToken(acmeToken), now, now);
  const acmeAuthorize = await broker.fetch!(new Request("https://integrations.bugspray.io/internal/slack/authorize", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${acmeToken}`,
      "Content-Type": "application/json",
      "X-Bugspray-Tenant": "acme"
    },
    body: JSON.stringify({ actor: "owner@acme.example", state: "b".repeat(64) })
  }), env as never, {} as never);
  const acmeUrl = await acmeAuthorize.json() as { url: string };
  const acmeState = new URL(acmeUrl.url).searchParams.get("state");
  assert.ok(acmeState);
  const crossTenant = await broker.fetch!(new Request(
    `https://integrations.bugspray.io/oauth/slack/callback?state=${encodeURIComponent(acmeState)}&code=slack-code`
  ), env as never, {} as never);
  assert.equal(crossTenant.status, 409);
  assert.equal(
    database.prepare("SELECT tenant_id FROM broker_slack_workspaces WHERE team_id = ?").get("T_SHARED")?.tenant_id,
    "abc-corp"
  );
} finally {
  globalThis.fetch = originalFetch;
}

database.close();
console.log("integration broker worker self-check passed");
