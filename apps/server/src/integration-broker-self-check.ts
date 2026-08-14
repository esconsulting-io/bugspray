import assert from "node:assert/strict";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import type { BugsprayBindings } from "./cloudflare-storage.js";
import { brokerRequest, brokerStream, readIntegrationBrokerConfig, verifyBrokerResult } from "./integration-broker.js";

const { privateKey, publicKey } = await generateKeyPair("ES256", { extractable: true });
const publicJwk = JSON.stringify({ ...await exportJWK(publicKey), alg: "ES256", use: "sig" });
const received: Request[] = [];
const streamChunks = [new Uint8Array([1, 2, 3]), new Uint8Array([4, 5, 6])];
let streamPulls = 0;
let streamDrained = false;
const env = {
  BUGSPRAY_BROKER_PUBLIC_JWK: publicJwk,
  BUGSPRAY_BROKER_PUBLIC_URL: "https://integrations.bugspray.io",
  BUGSPRAY_BROKER_TOKEN: "broker-self-check-token-that-is-at-least-32-characters",
  INTEGRATION_BROKER: {
    async fetch(request: Request) {
      received.push(request);
      const { pathname } = new URL(request.url);
      if (pathname === "/internal/broken") {
        return Response.json({ error: "The GitHub installation does not belong to this tenant." }, { status: 403 });
      }
      if (pathname === "/internal/stream") {
        return new Response(new ReadableStream<Uint8Array>({
          pull(controller) {
            if (streamPulls < streamChunks.length) {
              controller.enqueue(streamChunks[streamPulls]!);
              streamPulls += 1;
              return;
            }
            streamDrained = true;
            controller.close();
          }
        }), { headers: { "Content-Type": "application/gzip" } });
      }
      return new Response(JSON.stringify({ url: "https://slack.example/authorize" }), {
        headers: { "Content-Type": "application/json" }
      });
    }
  }
} as unknown as BugsprayBindings;

const config = await readIntegrationBrokerConfig(env);
assert.ok(config);
assert.deepEqual(await brokerRequest(config, "/internal/slack/authorize", "abc-corp", { state: "x".repeat(64) }), {
  url: "https://slack.example/authorize"
});
assert.equal(received[0]?.headers.get("x-bugspray-tenant"), "abc-corp");
assert.equal(received[0]?.headers.get("authorization"), `Bearer ${env.BUGSPRAY_BROKER_TOKEN}`);

// brokerStream carries the same credentials, and hands back the body rather than parsing it.
const streamed = await brokerStream(config, "/internal/stream", "abc-corp", { ref: "a".repeat(40) });
assert.equal(streamed.headers.get("content-type"), "application/gzip");
assert.equal(received[1]?.headers.get("x-bugspray-tenant"), "abc-corp");
assert.equal(received[1]?.headers.get("authorization"), `Bearer ${env.BUGSPRAY_BROKER_TOKEN}`);
assert.equal(streamDrained, false, "the response is handed back before its body has been read");
assert.deepEqual(
  new Uint8Array(await streamed.arrayBuffer()),
  new Uint8Array([...streamChunks[0]!, ...streamChunks[1]!])
);
assert.equal(streamDrained, true, "the caller drained the body itself");

// A broker failure is still an error with the broker's own message, not an empty stream.
await assert.rejects(
  () => brokerStream(config, "/internal/broken", "abc-corp", {}),
  /does not belong to this tenant/
);

const now = Math.floor(Date.now() / 1000);
const signed = await new SignJWT({
  kind: "slack",
  tenantId: "abc-corp",
  tenantState: "state-value",
  teamId: "T123",
  accessToken: "xoxb-token"
})
  .setProtectedHeader({ alg: "ES256" })
  .setIssuer(config.publicUrl)
  .setAudience("https://abc-corp.bugspray.io")
  .setJti("result-1")
  .setIssuedAt(now)
  .setExpirationTime(now + 60)
  .sign(privateKey);
const payload = await verifyBrokerResult(config, signed, "abc-corp", "https://abc-corp.bugspray.io", "slack");
assert.equal(payload.teamId, "T123");
await assert.rejects(
  () => verifyBrokerResult(config, signed, "acme", "https://abc-corp.bugspray.io", "slack"),
  /valid signed integration broker result/
);

console.log("integration broker client self-check passed");
