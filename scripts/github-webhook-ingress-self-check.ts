import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { forwardGitHubWebhook } from "../cloudflare/github-webhook-ingress.js";
import { verifyGitHubWebhookSignature } from "../apps/server/src/github-webhook.js";

const body = '{ "installation": {"id": 123}, "action": "ready_for_review" }\n';
const secret = "synthetic-webhook-verification-secret";
const signature = "sha256=" + createHmac("sha256", secret).update(body).digest("hex");
let forwarded = 0;
const tenantFetcher = { fetch: async (request: Request) => {
    forwarded++;
    assert.equal(request.url, "https://tenant.example.com/api/integrations/github/webhook");
    assert.equal(request.headers.get("authorization"), null);
    assert.equal(request.headers.get("cookie"), null);
    const bytes = new Uint8Array(await request.arrayBuffer());
    assert.equal(new TextDecoder().decode(bytes), body);
    const valid = await verifyGitHubWebhookSignature(secret, request.headers.get("x-hub-signature-256")!, bytes);
    return Response.json({ verified: valid }, { status: valid ? 202 : 401, headers: { "Set-Cookie": "must-not-leak=1" } });
} };
const configuration = {
  routes: [{ tenantId: "example", installationId: "123", fetcher: tenantFetcher }],
  tenant: async () => ({ id: "example", public_origin: "https://tenant.example.com" })
};
const request = (changes: Record<string, string> = {}, payload = body) => new Request("https://broker.example.com/api/integrations/github/webhook", {
  method: "POST", body: payload, headers: {
    "Content-Type": "application/json", "X-GitHub-Event": "pull_request",
    "X-GitHub-Delivery": "11111111-2222-4333-8444-555555555555", "X-Hub-Signature-256": signature,
    Authorization: "Bearer untrusted-input", Cookie: "untrusted-input=1", ...changes
  }
});
const valid = await forwardGitHubWebhook(request(), configuration);
assert.equal(valid.status, 202); assert.deepEqual(await valid.json(), { verified: true });
assert.equal(valid.headers.get("set-cookie"), null);
assert.equal((await forwardGitHubWebhook(request({ "X-Hub-Signature-256": "sha256=" + "0".repeat(64) }), configuration)).status, 401);
assert.equal(forwarded, 2);
assert.equal((await forwardGitHubWebhook(request({}, body.replace("123", "456")), configuration)).status, 404);
assert.equal((await forwardGitHubWebhook(request(), { ...configuration, tenant: async () => null })).status, 404);
assert.equal((await forwardGitHubWebhook(request(), { ...configuration, tenant: async () => ({ id: "other", public_origin: "https://other.example.com" }) })).status, 404);
assert.equal((await forwardGitHubWebhook(request({ "X-Hub-Signature-256": "missing" }), configuration)).status, 400);
assert.equal((await forwardGitHubWebhook(request({}, "x".repeat(2 * 1024 * 1024 + 1)), configuration)).status, 413);
assert.equal((await forwardGitHubWebhook(request(), { ...configuration, routes: [{ ...configuration.routes[0], fetcher: undefined }] })).status, 503);
assert.equal((await forwardGitHubWebhook(request(), { ...configuration, routes: [] })).status, 503);
assert.equal((await forwardGitHubWebhook(request(), { ...configuration, routes: [configuration.routes[0], configuration.routes[0]] })).status, 503,
  "An installation routed to two tenants is a configuration error, not a choice");
assert.equal(forwarded, 2, "Rejected scope/headers/body never reach a tenant");
assert.equal((await forwardGitHubWebhook(new Request("https://broker.example.com/api/integrations/github/webhook"), configuration)).status, 405);
assert.equal((await forwardGitHubWebhook(request(), { ...configuration, routes: [{ ...configuration.routes[0], fetcher: { fetch: async () => new Response("Login page") } }] })).status, 502);
// Several installations route to their own tenants; each delivery reaches only its installation's binding.
const delivered: string[] = [];
const recorder = (tenantId: string) => ({ fetch: async (forwarded: Request) => {
  delivered.push(`${tenantId} ${forwarded.url}`);
  return Response.json({ verified: true }, { status: 202 });
} });
const multiple = {
  routes: [
    { tenantId: "example", installationId: "123", fetcher: recorder("example") },
    { tenantId: "second", installationId: "456", fetcher: recorder("second") }
  ],
  tenant: async (installationId: number, tenantId: string) =>
    ({ "123 example": { id: "example", public_origin: "https://tenant.example.com" },
      "456 second": { id: "second", public_origin: "https://second.example.com" } } as Record<string, { id: string; public_origin: string }>)[`${installationId} ${tenantId}`] || null
};
assert.equal((await forwardGitHubWebhook(request({}, body.replace("123", "456")), multiple)).status, 202);
assert.equal((await forwardGitHubWebhook(request(), multiple)).status, 202);
assert.equal((await forwardGitHubWebhook(request({}, body.replace("123", "789")), multiple)).status, 404);
assert.equal((await forwardGitHubWebhook(request({}, body.replace("123", "456")), { ...multiple, tenant: async () => null })).status, 404,
  "An installation must also be registered to its routed tenant in the broker database");
assert.deepEqual(delivered, [
  "second https://second.example.com/api/integrations/github/webhook",
  "example https://tenant.example.com/api/integrations/github/webhook"
]);
console.log("Broker webhook routing preserves signed bytes, rejects foreign scope and retains receiver authentication.");
