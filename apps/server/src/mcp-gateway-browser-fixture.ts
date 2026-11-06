import express from "express";
import { once } from "node:events";
import type { BugsprayBindings } from "./cloudflare-storage.js";
import { registerMcpGatewayTenantRoutes } from "./mcp-gateway.js";
import { brokerSigningFixture, listenSelfCheckApp } from "./mcp-gateway-self-check-helpers.js";

/** Starts synthetic, loopback-only consent and callback servers; no tenant credentials or database are used. */
export async function startGatewayBrowserFixture() {
  const callbackRequests: { origin: string; referer: string | undefined }[] = [];
  const decisions: { state: string; decision: string }[] = [];
  const finalApp = express();
  finalApp.get("/complete", (req, res) => {
    callbackRequests.push({ origin: "final", referer: req.header("referer") });
    res.type("html").send("<!doctype html><h1>Callback completed</h1>");
  });
  const final = await listenSelfCheckApp(finalApp);
  const callbackApp = express();
  callbackApp.get("/callback", (req, res) => {
    callbackRequests.push({ origin: "registered", referer: req.header("referer") });
    res.redirect(308, `${final.baseUrl}/complete${new URL(req.originalUrl, final.baseUrl).search}`);
  });
  const callback = await listenSelfCheckApp(callbackApp);
  const { publicJwk } = await brokerSigningFixture();
  const bindings = {
    BUGSPRAY_TENANT_ID: "oauth-browser-fixture",
    BUGSPRAY_TENANT_NAME: "Synthetic QA workspace",
    BUGSPRAY_BROKER_PUBLIC_JWK: publicJwk,
    BUGSPRAY_BROKER_PUBLIC_URL: "https://broker.example.test",
    BUGSPRAY_BROKER_TOKEN: "synthetic-fixture-token-at-least-32-characters",
    QA_SUITE_PUBLIC_URL: "",
    INTEGRATION_BROKER: {
      async fetch(request: Request) {
        const { state, decision } = await request.json() as { state: string; decision?: string };
        const target = state === "direct" ? `${final.baseUrl}/complete` : `${callback.baseUrl}/callback`;
        if (new URL(request.url).pathname === "/internal/mcp/authorization-request") {
          return Response.json({ clientName: "Synthetic MCP client", redirectOrigin: new URL(target).origin });
        }
        decisions.push({ state, decision: decision! });
        const redirectTo = new URL(target);
        redirectTo.searchParams.set(decision === "approve" ? "code" : "error", decision === "approve" ? "synthetic-code" : "access_denied");
        redirectTo.searchParams.set("state", state);
        return Response.json({ redirectTo: redirectTo.href });
      }
    }
  } as unknown as BugsprayBindings;
  const app = express();
  registerMcpGatewayTenantRoutes(app, bindings, (_req, res, next) => {
    res.locals.bugsprayIdentity = { id: "fixture-owner", email: "owner@example.test", name: "Fixture Owner", role: "owner" };
    next();
  });
  app.get("/qa", (_req, res) => res.type("html").send(`<!doctype html>
    <h1>OAuth callback navigation QA</h1>
    <p>Synthetic fixture. Select a callback, then Allow or Cancel on the real consent page.</p>
    <p><a href="/oauth/gateway/authorize?state=redirected">Callback with a cross-origin redirect</a></p>
    <p><a href="/oauth/gateway/authorize?state=direct">Direct callback</a></p>`));
  const consent = await listenSelfCheckApp(app);
  bindings.QA_SUITE_PUBLIC_URL = consent.baseUrl;
  return {
    baseUrl: consent.baseUrl,
    callbackRequests,
    decisions,
    async close() {
      await Promise.all([consent.server, callback.server, final.server].map(async server => {
        server.close();
        await once(server, "close");
      }));
    }
  };
}

if (process.argv.includes("--serve")) {
  const fixture = await startGatewayBrowserFixture();
  console.log(`OAuth callback review: ${fixture.baseUrl}/qa`);
}
