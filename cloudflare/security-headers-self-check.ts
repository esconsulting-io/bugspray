import assert from "node:assert/strict";
import { withSecurityHeaders } from "./security-headers.js";

const consentPolicy =
  "default-src 'none'; base-uri 'none'; form-action 'self' https://chatgpt.com; frame-ancestors 'none'; style-src 'unsafe-inline'";
const consentResponse = withSecurityHeaders(new Response("consent", {
  headers: { "Content-Security-Policy": consentPolicy }
}), "syncly");

assert.equal(
  consentResponse.headers.get("Content-Security-Policy"),
  consentPolicy,
  "the outer tenant worker must preserve the consent route's validated OAuth callback origin"
);
assert.equal(consentResponse.headers.get("X-Bugspray-Tenant"), "syncly");

const defaultResponse = withSecurityHeaders(new Response("app"), "syncly");
assert.equal(
  defaultResponse.headers.get("Content-Security-Policy"),
  "default-src 'self'; base-uri 'self'; connect-src 'self'; font-src 'self'; form-action 'self'; frame-ancestors 'none'; img-src 'self' data: blob:; media-src 'self' blob:; object-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'",
  "responses without a route-owned CSP keep the restrictive tenant default"
);

console.log("tenant worker security headers self-check passed");
