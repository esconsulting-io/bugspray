import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { once } from "node:events";
import { readdir, readFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import path from "node:path";
import { SignJWT } from "jose";
import { isSameOriginFormSubmission } from "../../shared/form-submission.js";
import { hashToken, type BugsprayBindings } from "./cloudflare-storage.js";
import {
  authenticateMcpGatewayAssertion,
  isMcpGatewayTenantPath,
  mcpGatewayRequestMatches
} from "./mcp-gateway.js";
import { createWorkerApp } from "./worker-app.js";
import { createSqliteD1 } from "./sqlite-d1-self-check.js";
import {
  brokerSigningFixture,
  listenSelfCheckApp,
  privacyBrowserNavigationHeaders
} from "./mcp-gateway-self-check-helpers.js";

const root = path.resolve(import.meta.dirname, "../../..");
const database = new DatabaseSync(":memory:");

function formSubmissionAllowed(headers: Headers) {
  return isSameOriginFormSubmission("https://syncly.bugspray.io", (name) => headers.get(name));
}

assert.equal(formSubmissionAllowed(new Headers({ Origin: "https://syncly.bugspray.io" })), true,
  "an exact Origin remains sufficient");
assert.equal(formSubmissionAllowed(new Headers(privacyBrowserNavigationHeaders)), true,
  "privacy browsers can use the complete same-origin navigation signature");
for (const headerName of Object.keys(privacyBrowserNavigationHeaders)) {
  for (const invalidValue of [null, "invalid"] as const) {
    const headers = new Headers(privacyBrowserNavigationHeaders);
    if (invalidValue === null) headers.delete(headerName);
    else headers.set(headerName, invalidValue);
    assert.equal(formSubmissionAllowed(headers), false,
      `${headerName} must be present and exact when Origin is null`);
  }
}
database.exec("PRAGMA foreign_keys = ON");
for (const file of (await readdir(path.join(root, "migrations"))).filter((name) => name.endsWith(".sql")).sort()) {
  database.exec(await readFile(path.join(root, "migrations", file), "utf8"));
}

const db = createSqliteD1(database);

const { privateKey, publicJwk } = await brokerSigningFixture();
const brokerRequests: Request[] = [];
let callbackUrl = "https://chatgpt.com/connector_platform_oauth_redirect?code=approved&state=chatgpt-state";
const bindings = {
  ARTIFACTS: {},
  DB: db,
  REPRO_QUEUE: { async send() {} },
  BUGSPRAY_ADMIN_PASSWORD: "local-cloudflare-password",
  BUGSPRAY_BROKER_PUBLIC_JWK: publicJwk,
  BUGSPRAY_BROKER_PUBLIC_URL: "https://integrations.bugspray.io",
  BUGSPRAY_BROKER_TOKEN: "broker-syncly-token-that-is-at-least-32-characters",
  BUGSPRAY_DATA_KEY: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
  BUGSPRAY_HUMAN_AUTH_MODE: "password",
  BUGSPRAY_TENANT_ID: "syncly",
  BUGSPRAY_TENANT_NAME: "Syncly",
  INTEGRATION_BROKER: {
    async fetch(request: Request) {
      brokerRequests.push(request);
      const pathname = new URL(request.url).pathname;
      if (pathname === "/internal/mcp/authorization-request") {
        const body = await request.clone().json() as { state?: string };
        if (body.state === "expired-state") {
          return Response.json({
            error: "invalid_request",
            error_description: "The authorization request expired or was already used."
          }, { status: 400 });
        }
        return Response.json({ clientName: "ChatGPT", redirectOrigin: "https://chatgpt.com" });
      }
      if (pathname === "/internal/mcp/authorize") {
        return Response.json({ redirectTo: callbackUrl });
      }
      return Response.json({ error: "Unexpected broker route." }, { status: 404 });
    }
  },
  QA_SUITE_PUBLIC_URL: "https://syncly.bugspray.io",
  QA_SUITE_TOKEN: "local-cloudflare-token-at-least-32-characters"
} as unknown as BugsprayBindings;

assert.equal(isMcpGatewayTenantPath("/oauth/gateway/authorize"), true);
assert.equal(isMcpGatewayTenantPath("/mcp"), false);

const app = createWorkerApp(bindings, async () => {});
const { server, baseUrl } = await listenSelfCheckApp(app);

async function postFormWithBrowserHeaders(url: string, headers: Record<string, string>, body: URLSearchParams) {
  const encodedBody = body.toString();
  return new Promise<{ body: string; status: number }>((resolve, reject) => {
    const request = httpRequest(url, {
      method: "POST",
      headers: {
        "Content-Length": Buffer.byteLength(encodedBody),
        "Content-Type": "application/x-www-form-urlencoded",
        ...headers
      }
    }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
      response.on("end", () => resolve({
        body: Buffer.concat(chunks).toString("utf8"),
        status: response.statusCode || 0
      }));
    });
    request.on("error", reject);
    request.end(encodedBody);
  });
}

try {
  const state = "broker-signed-state";
  const unauthenticated = await fetch(`${baseUrl}/oauth/gateway/authorize?state=${state}`, { redirect: "manual" });
  assert.equal(unauthenticated.status, 302);
  const signIn = new URL(String(unauthenticated.headers.get("location")), bindings.QA_SUITE_PUBLIC_URL);
  assert.equal(signIn.pathname, "/");
  assert.equal(signIn.searchParams.get("oauth_return"), `/oauth/gateway/authorize?state=${state}`);

  const login = await fetch(`${baseUrl}/api/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password: bindings.BUGSPRAY_ADMIN_PASSWORD })
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get("set-cookie")?.split(";", 1)[0];
  assert.ok(cookie);
  const decide = ({ decision = "approve", origin = bindings.QA_SUITE_PUBLIC_URL } = {}) => fetch(`${baseUrl}/oauth/gateway/authorize`, {
    method: "POST",
    redirect: "manual",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: cookie, Origin: origin },
    body: new URLSearchParams({ state, decision })
  });

  const consent = await fetch(`${baseUrl}/oauth/gateway/authorize?state=${state}`, {
    headers: { Cookie: cookie }
  });
  assert.equal(consent.status, 200);
  assert.match(
    consent.headers.get("content-security-policy") || "",
    /form-action 'self';/,
    "consent decisions only post to Bugspray, even when the client callback redirects elsewhere"
  );
  assert.match(await consent.text(), /Allow ChatGPT to access Syncly/);
  assert.equal(new URL(brokerRequests.at(-1)!.url).pathname, "/internal/mcp/authorization-request");

  const expiredConsent = await fetch(`${baseUrl}/oauth/gateway/authorize?state=expired-state`, {
    headers: { Cookie: cookie }
  });
  assert.equal(expiredConsent.status, 400);
  assert.match(await expiredConsent.text(), /authorization request expired/);
  assert.match(expiredConsent.headers.get("content-type") || "", /text\/html/);
  assert.doesNotMatch(
    expiredConsent.headers.get("content-security-policy") || "",
    /form-action [^;]*https:/,
    "OAuth error pages keep the default same-origin form policy"
  );

  const crossOriginDecision = await decide({ origin: "https://attacker.example" });
  assert.equal(crossOriginDecision.status, 403);

  const privacyBrowserDecision = await postFormWithBrowserHeaders(
    `${baseUrl}/oauth/gateway/authorize`,
    {
      Cookie: cookie,
      ...privacyBrowserNavigationHeaders
    },
    new URLSearchParams({ state, decision: "approve" })
  );
  assert.equal(privacyBrowserDecision.status, 200,
    `privacy browsers can approve access when Fetch Metadata proves a same-origin form navigation: ${privacyBrowserDecision.body}`);
  assert.match(privacyBrowserDecision.body, /http-equiv="refresh"/);

  const approved = await decide();
  assert.equal(approved.status, 200);
  assert.match(approved.headers.get("content-type") || "", /text\/html/);
  assert.equal(approved.headers.get("cache-control"), "no-store");
  assert.equal(approved.headers.get("pragma"), "no-cache");
  assert.equal(approved.headers.get("referrer-policy"), "no-referrer");
  assert.match(approved.headers.get("content-security-policy") || "", /form-action 'self';/);
  const returnPage = await approved.text();
  assert.match(returnPage, /http-equiv="refresh"/);
  assert.match(returnPage, /code=approved&amp;state=chatgpt-state/);
  assert.match(returnPage, /<a href="https:\/\/chatgpt.com\//);
  const authorizationRequest = brokerRequests.at(-1)!;
  assert.equal(new URL(authorizationRequest.url).pathname, "/internal/mcp/authorize");
  const authorizationBody = await authorizationRequest.json() as {
    actor: { email: string; role: string };
  };
  assert.equal(authorizationBody.actor.email, "");
  assert.equal(authorizationBody.actor.role, "owner");

  for (const redirectTo of [
    "https://client.example/callback?error=access_denied&state=original-state",
    "http://127.0.0.1:8787/callback?code=approved&state=original-state",
    "https://client.example/callback?label='quoted'&state=original-state"
  ]) {
    callbackUrl = redirectTo;
    const response = await decide({ decision: redirectTo.includes("access_denied") ? "deny" : "approve" });
    assert.equal(response.status, 200, "denial and loopback clients use the same validated browser return");
    const page = await response.text();
    assert.match(page, /&amp;state=original-state/);
    if (redirectTo.includes("label=")) assert.match(page, /label=%27quoted%27/, "callback quotes stay URL-encoded in the HTML destinations");
  }

  for (const redirectTo of ["javascript:alert(1)", "http://client.example/callback", "https://user:password@client.example/callback", "https://client.example/callback#fragment"]) {
    callbackUrl = redirectTo;
    const response = await decide();
    assert.equal(response.status, 502, "unsafe broker callbacks remain rejected before rendering a browser return");
  }
} finally {
  server.close();
  await once(server, "close");
}

const timestamp = new Date().toISOString();
database.prepare(
  "INSERT INTO tenant_memberships (email, role, created_at, updated_at) VALUES (?, 'reviewer', ?, ?)"
).run("reviewer@example.com", timestamp, timestamp);
const mcpBody = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
const now = Math.floor(Date.now() / 1000);
async function assertion(overrides: Record<string, unknown> = {}) {
  return new SignJWT({
    kind: "mcp_gateway",
    tenantId: "syncly",
    actorId: "reviewer@example.com",
    actorEmail: "reviewer@example.com",
    actorName: "Current Reviewer",
    actorRole: "owner",
    clientId: "client_chatgpt",
    clientName: "ChatGPT",
    requestHash: await hashToken(mcpBody),
    ...overrides
  })
    .setProtectedHeader({ alg: "ES256", typ: "JWT" })
    .setIssuer(bindings.BUGSPRAY_BROKER_PUBLIC_URL!)
    .setAudience(bindings.QA_SUITE_PUBLIC_URL)
    .setJti(crypto.randomUUID())
    .setIssuedAt(now)
    .setExpirationTime(now + 60)
    .sign(privateKey);
}

const verifiedAssertion = await authenticateMcpGatewayAssertion(bindings, await assertion());
assert.equal(verifiedAssertion?.identity.role, "reviewer",
  "the tenant recomputes the current role instead of trusting the assertion");
assert.equal(verifiedAssertion?.identity.email, "reviewer@example.com");
assert.equal(verifiedAssertion?.identity.name, "Current Reviewer via ChatGPT");
assert.equal(
  await mcpGatewayRequestMatches(verifiedAssertion!.requestHash, new TextEncoder().encode(mcpBody)),
  true
);

assert.equal(
  await authenticateMcpGatewayAssertion(bindings, await assertion({ tenantId: "acme" })),
  null,
  "a broker assertion for another tenant is rejected"
);
const mismatchedBodyAssertion = await authenticateMcpGatewayAssertion(
  bindings,
  await assertion({ requestHash: await hashToken("different") })
);
assert.equal(
  await mcpGatewayRequestMatches(mismatchedBodyAssertion!.requestHash, new TextEncoder().encode(mcpBody)),
  false,
  "an assertion cannot be replayed with a different MCP body"
);

const prepare = db.prepare.bind(db);
db.prepare = (sql: string) => {
  if (sql.includes("tenant_memberships")) throw new Error("membership database unavailable");
  return prepare(sql);
};
await assert.rejects(
  async () => authenticateMcpGatewayAssertion(bindings, await assertion()),
  /membership database unavailable/,
  "tenant dependency failures remain observable instead of becoming invalid-token responses"
);
db.prepare = prepare;

database.prepare("DELETE FROM tenant_memberships WHERE email = ?").run("reviewer@example.com");
assert.equal(
  await authenticateMcpGatewayAssertion(bindings, await assertion()),
  null,
  "removing the tenant membership immediately removes gateway access"
);

console.log("tenant MCP gateway self-check passed");
