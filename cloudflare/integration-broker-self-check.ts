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
database.exec(await readFile(path.join(root, "broker-migrations", "0002_linear_oauth.sql"), "utf8"));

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
  BUGSPRAY_LINEAR_CLIENT_ID: "linear-client",
  BUGSPRAY_LINEAR_CLIENT_SECRET: "linear-secret",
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
let deliveredLinearResult = "";
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.hostname === "slack.com") {
    return new Response(JSON.stringify({
      ok: true,
      access_token: "xoxb-self-check",
      team: { id: "T_SHARED", name: "Shared workspace" }
    }), { headers: { "Content-Type": "application/json" } });
  }
  if (url.origin === "https://api.linear.app" && url.pathname === "/oauth/token") {
    const request = input instanceof Request ? input : new Request(input, init);
    const body = new URLSearchParams(await request.clone().text());
    const refresh = body.get("grant_type") === "refresh_token";
    return Response.json({
      access_token: refresh ? "linear-access-refreshed" : "linear-access",
      refresh_token: refresh ? "linear-refresh-token-rotated" : "linear-refresh-token",
      expires_in: 3600
    });
  }
  if (url.origin === "https://api.linear.app" && url.pathname === "/oauth/revoke") return new Response(null, { status: 200 });
  if (url.origin === "https://api.linear.app" && url.pathname === "/graphql") {
    return Response.json({ data: {
      organization: { id: "linear-workspace-1", name: "Acme Linear" },
      viewer: { id: "linear-app-user-1" }
    } });
  }
  if (url.origin === "https://abc-corp.bugspray.io") {
    if (url.pathname === "/api/integrations/broker/linear/callback") {
      const request = input instanceof Request ? input : new Request(input, init);
      deliveredLinearResult = String((await request.clone().json() as { result?: unknown }).result || "");
    }
    return new Response(null, { status: 204 });
  }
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

  const linearAuthorize = await broker.fetch!(new Request("https://integrations.bugspray.io/internal/linear/authorize", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${tenantToken}`,
      "Content-Type": "application/json",
      "X-Bugspray-Tenant": "abc-corp"
    },
    body: JSON.stringify({ actor: "owner@example.com", state: "c".repeat(64) })
  }), env as never, {} as never);
  assert.equal(linearAuthorize.status, 200);
  const linearUrl = new URL((await linearAuthorize.json() as { url: string }).url);
  assert.equal(linearUrl.searchParams.get("actor"), "app");
  assert.equal(linearUrl.searchParams.get("scope"), "issues:create");
  const linearState = linearUrl.searchParams.get("state");
  assert.ok(linearState);
  const linearCallback = await broker.fetch!(new Request(
    `https://integrations.bugspray.io/oauth/linear/callback?state=${encodeURIComponent(linearState)}&code=linear-code`
  ), env as never, {} as never);
  assert.equal(linearCallback.status, 302);
  assert.equal(
    database.prepare("SELECT tenant_id FROM broker_linear_workspaces WHERE workspace_id = ?").get("linear-workspace-1")?.tenant_id,
    "abc-corp"
  );
  const linearPayload = await jwtVerify(deliveredLinearResult, await importJWK(publicJwkValue, "ES256"), {
    audience: "https://abc-corp.bugspray.io",
    issuer: "https://integrations.bugspray.io"
  });
  assert.equal(linearPayload.payload.kind, "linear");
  assert.equal(linearPayload.payload.workspaceId, "linear-workspace-1");
  assert.equal(linearPayload.payload.refreshToken, "linear-refresh-token");

  const refreshed = await broker.fetch!(new Request("https://integrations.bugspray.io/internal/linear/refresh", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${tenantToken}`,
      "Content-Type": "application/json",
      "X-Bugspray-Tenant": "abc-corp"
    },
    body: JSON.stringify({ workspaceId: "linear-workspace-1", refreshToken: "linear-refresh-token" })
  }), env as never, {} as never);
  assert.equal(refreshed.status, 200);
  assert.equal((await refreshed.json() as { refreshToken: string }).refreshToken, "linear-refresh-token-rotated");

  const revoked = await broker.fetch!(new Request("https://integrations.bugspray.io/internal/linear/revoke", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${tenantToken}`,
      "Content-Type": "application/json",
      "X-Bugspray-Tenant": "abc-corp"
    },
    body: JSON.stringify({
      workspaceId: "linear-workspace-1",
      accessToken: "linear-access-refreshed",
      refreshToken: "linear-refresh-token-rotated"
    })
  }), env as never, {} as never);
  assert.equal(revoked.status, 200);
  assert.equal((await revoked.json() as { revoked: boolean }).revoked, true);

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
