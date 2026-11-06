import express from "express";
import { jwtVerify } from "jose";
import { sha256Base64Url } from "../../shared/crypto.js";
import { isSameOriginFormSubmission } from "../../shared/form-submission.js";
import { escapeHtml } from "../../shared/html.js";
import { isTenantRole } from "../../shared/types.js";
import type { BugsprayBindings } from "./cloudflare-storage.js";
import {
  activeActorRole,
  responseActor,
  type McpOAuthIdentity
} from "./mcp-oauth.js";
import {
  brokerRequest,
  readIntegrationBrokerConfig
} from "./integration-broker.js";

type GatewayConsent = {
  clientName: string;
  redirectOrigin: string;
};

type GatewayAuthorization = {
  redirectTo: string;
};

export function isMcpGatewayTenantPath(pathname: string) {
  return pathname === "/oauth/gateway/authorize";
}

export function registerMcpGatewayTenantRoutes(
  app: express.Express,
  env: BugsprayBindings,
  requireHumanAccess: express.RequestHandler
) {
  const formBody = express.urlencoded({ extended: false, limit: "32kb" });

  app.get("/oauth/gateway/authorize", requireHumanAccess, tenantRoute(async (req, res) => {
    const config = await requiredBrokerConfig(env);
    const state = requiredString(req.query.state, "state", 8_192);
    const consent = await brokerRequest<GatewayConsent>(
      config,
      "/internal/mcp/authorization-request",
      env.BUGSPRAY_TENANT_ID,
      { state },
      { preserveSafeClientErrors: true }
    );
    validatedOAuthRedirect(consent.redirectOrigin);
    setOAuthPageHeaders(res);
    res.status(200).type("html").send(consentPage(env.BUGSPRAY_TENANT_NAME, state, consent));
  }));

  app.post("/oauth/gateway/authorize", requireHumanAccess, formBody, tenantRoute(async (req, res) => {
    if (!isSameOriginFormSubmission(new URL(env.QA_SUITE_PUBLIC_URL).origin, (name) => req.header(name))) {
      throw Object.assign(new Error("The authorization decision must come from this Bugspray workspace."), { status: 403 });
    }
    const config = await requiredBrokerConfig(env);
    const state = requiredString(req.body?.state, "state", 8_192);
    const actor = await responseActor(res, env);
    const result = await brokerRequest<GatewayAuthorization>(
      config,
      "/internal/mcp/authorize",
      env.BUGSPRAY_TENANT_ID,
      {
        state,
        decision: req.body?.decision === "approve" ? "approve" : "deny",
        actor
      },
      { preserveSafeClientErrors: true }
    );
    const redirectTo = validatedOAuthRedirect(result.redirectTo).href;
    setOAuthPageHeaders(res);
    res.status(200).type("html").send(callbackNavigationPage(redirectTo));
  }));
}

export async function authenticateMcpGatewayAssertion(
  env: BugsprayBindings,
  assertion: string
): Promise<{ identity: McpOAuthIdentity; requestHash: string } | null> {
  if (assertion.length > 8_192 || assertion.split(".").length !== 3) return null;
  const config = await readIntegrationBrokerConfig(env);
  if (!config) return null;
  let actorId: string;
  let actorEmail: string;
  let actorName: string;
  let clientId: string;
  let clientName: string;
  let requestHash: string;
  try {
    const { payload } = await jwtVerify(assertion, config.publicKey, {
      algorithms: ["ES256"],
      audience: env.QA_SUITE_PUBLIC_URL,
      issuer: config.publicUrl
    });
    const tenantId = boundedClaim(payload.tenantId, 40);
    actorId = boundedClaim(payload.actorId, 320);
    actorEmail = payload.actorEmail === "" ? "" : boundedClaim(payload.actorEmail, 320).toLowerCase();
    actorName = boundedClaim(payload.actorName, 200);
    clientId = boundedClaim(payload.clientId, 200);
    clientName = boundedClaim(payload.clientName, 100);
    requestHash = boundedClaim(payload.requestHash, 100);
    if (payload.kind !== "mcp_gateway" || tenantId !== env.BUGSPRAY_TENANT_ID || !payload.jti ||
      !isTenantRole(payload.actorRole) || (actorEmail && actorId !== actorEmail)) return null;
  } catch {
    return null;
  }
  const currentRole = await activeActorRole(env, actorEmail, actorId);
  if (!currentRole) return null;
  return {
    identity: {
      id: `gateway:${clientId}:${actorId}`,
      email: actorEmail,
      name: `${actorName} via ${clientName}`.slice(0, 200),
      role: currentRole
    },
    requestHash
  };
}

export async function mcpGatewayRequestMatches(
  expectedHash: string,
  requestBody: ArrayBuffer | ArrayBufferView
) {
  return expectedHash === await hashRequestBody(requestBody);
}

async function requiredBrokerConfig(env: BugsprayBindings) {
  const config = await readIntegrationBrokerConfig(env);
  if (!config) throw Object.assign(new Error("This Bugspray workspace is not connected to the MCP gateway."), { status: 503 });
  return config;
}

function consentPage(tenantName: string, state: string, consent: GatewayConsent) {
  const clientName = escapeHtml(consent.clientName);
  const workspaceName = escapeHtml(tenantName);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Authorize ${clientName}</title>
  <style>
    :root { color-scheme: light; font-family: Inter, ui-sans-serif, system-ui, sans-serif; }
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #f7f7f5; color: #181816; }
    main { width: min(440px, calc(100vw - 40px)); padding: 32px; border: 1px solid #deded8; border-radius: 18px; background: white; box-shadow: 0 12px 40px #0000000d; }
    h1 { margin: 0 0 10px; font-size: 24px; line-height: 1.25; }
    p { margin: 0 0 22px; color: #60605a; line-height: 1.5; }
    .permission { padding: 14px; border-radius: 10px; background: #f3f3ef; color: #353531; }
    .actions { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin-top: 20px; }
    button { border: 1px solid #c9c9c1; border-radius: 10px; padding: 12px 16px; background: white; color: #181816; font: inherit; font-weight: 650; cursor: pointer; }
    button[value="approve"] { border-color: #181816; background: #181816; color: white; }
    small { display: block; margin-top: 18px; color: #777770; overflow-wrap: anywhere; }
  </style>
</head>
<body>
  <main>
    <h1>Allow ${clientName} to access ${workspaceName}?</h1>
    <p>This connection will be limited to this Bugspray workspace.</p>
    <div class="permission">View and manage Bugspray findings through the MCP tools allowed by your current workspace role.</div>
    <form method="post" action="/oauth/gateway/authorize">
      <input type="hidden" name="state" value="${escapeHtml(state)}">
      <div class="actions">
        <button type="submit" name="decision" value="deny">Cancel</button>
        <button type="submit" name="decision" value="approve">Allow</button>
      </div>
    </form>
    <small>Return to ${escapeHtml(consent.redirectOrigin)}</small>
  </main>
</body>
</html>`;
}

function requiredString(value: unknown, field: string, maxLength: number) {
  if (typeof value !== "string" || !value || value.length > maxLength) {
    throw Object.assign(new Error(`${field} is required and must be a bounded string.`), { status: 400 });
  }
  return value;
}

function boundedClaim(value: unknown, maxLength: number) {
  return requiredString(value, "claim", maxLength);
}

function validatedOAuthRedirect(value: string) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw Object.assign(new Error("The MCP gateway returned an invalid OAuth redirect."), { status: 502 });
  }
  const loopback = new Set(["127.0.0.1", "[::1]", "localhost"]);
  if ((url.protocol !== "https:" && !(url.protocol === "http:" && loopback.has(url.hostname))) ||
    url.username || url.password || url.hash) {
    throw Object.assign(new Error("The MCP gateway returned an invalid OAuth redirect."), { status: 502 });
  }
  return url;
}

function callbackNavigationPage(redirectTo: string) {
  const destination = escapeHtml(redirectTo);
  // A form redirect keeps the consent page's form-action policy across the client's own redirects.
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta http-equiv="refresh" content="0;url=${destination}">
  <title>Return to your MCP client</title>
</head>
<body><a href="${destination}">Continue to your MCP client</a></body>
</html>`;
}

function setOAuthPageHeaders(res: express.Response) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Content-Security-Policy", "default-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; style-src 'unsafe-inline'");
}

async function hashRequestBody(value: ArrayBuffer | ArrayBufferView) {
  const bytes = value instanceof ArrayBuffer
    ? value
    : value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
  return sha256Base64Url(bytes);
}

function tenantRoute(
  handler: (req: express.Request, res: express.Response) => unknown | Promise<unknown>
): express.RequestHandler {
  return (req, res) => {
    Promise.resolve(handler(req, res)).catch((error) => {
      const status = Number((error as { status?: unknown }).status) || 500;
      if (status >= 500) console.error("MCP gateway tenant request failed", error);
      res.setHeader("Cache-Control", "no-store");
      const message = status >= 500 ? "Bugspray could not complete the MCP gateway request." :
        (error instanceof Error ? error.message : String(error));
      if (status < 500) return res.status(status).type("html").send(gatewayErrorPage(message));
      res.status(status).json({ error: message });
    });
  };
}

function gatewayErrorPage(message: string) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Bugspray connection expired</title>
</head>
<body>
  <main>
    <h1>This Bugspray connection could not be completed</h1>
    <p>${escapeHtml(message)}</p>
    <p>Return to your MCP client and try connecting again.</p>
  </main>
</body>
</html>`;
}
