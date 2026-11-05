import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { forwardGitHubWebhook } from "../cloudflare/github-webhook-ingress.js";
import { verifyGitHubWebhookSignature } from "../apps/server/src/github-webhook.js";

const body = '{ "installation": {"id": 123}, "action": "ready_for_review" }\n';
const secret = "synthetic-webhook-verification-secret";
const signature = "sha256=" + createHmac("sha256", secret).update(body).digest("hex");
let forwarded = 0;
const configuration = {
  tenantId: "example", installationId: "123",
  tenant: async () => ({ id: "example", public_origin: "https://tenant.example.com" }),
  fetcher: { fetch: async (request: Request) => {
    forwarded++;
    assert.equal(request.url, "https://tenant.example.com/api/integrations/github/webhook");
    assert.equal(request.headers.get("authorization"), null);
    assert.equal(request.headers.get("cookie"), null);
    const bytes = new Uint8Array(await request.arrayBuffer());
    assert.equal(new TextDecoder().decode(bytes), body);
    const valid = await verifyGitHubWebhookSignature(secret, request.headers.get("x-hub-signature-256")!, bytes);
    return Response.json({ verified: valid }, { status: valid ? 202 : 401, headers: { "Set-Cookie": "must-not-leak=1" } });
  } }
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
assert.equal((await forwardGitHubWebhook(request(), { ...configuration, fetcher: undefined })).status, 503);
assert.equal(forwarded, 2, "Rejected scope/headers/body never reach a tenant");
assert.equal((await forwardGitHubWebhook(new Request("https://broker.example.com/api/integrations/github/webhook"), configuration)).status, 405);
assert.equal((await forwardGitHubWebhook(request(), { ...configuration, fetcher: { fetch: async () => new Response("Login page") } })).status, 502);
console.log("Broker webhook routing preserves signed bytes, rejects foreign scope and retains receiver authentication.");
