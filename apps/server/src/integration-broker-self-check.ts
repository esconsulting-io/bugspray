import { workerRecordsActions } from "./records-pilot-provider.js";
import { recordsPilotFixture } from "./records-pilot-fixture.js";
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
      if (pathname === "/internal/cancelled") {
        return new Promise<Response>((_resolve,reject)=>request.signal.addEventListener("abort",()=>reject(new Error("synthetic caller cancelled")),{once:true}));
      }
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

// Standing compositions carry their larger bounded exchange budget through the real client seam.
const f = await recordsPilotFixture();
const pilotEnv = { ...env, BUGSPRAY_TENANT_ID: f.scope.workspaceId };
const pilotConnection = { installationId: 123, repository: { id: 341532874, fullName: f.scope.repository } };
assert.equal(await workerRecordsActions(pilotEnv, f.scope, pilotConnection), undefined, "A matching legacy scope still needs operator opt-in");
const enabledPilotEnv = { ...pilotEnv, BUGSPRAY_ENABLE_RECORDS_PILOT: "1" };
assert.equal(await workerRecordsActions(enabledPilotEnv, { ...f.scope, workspaceId: "example" }, pilotConnection), undefined);
assert.equal(await workerRecordsActions(enabledPilotEnv, f.scope, { ...pilotConnection, repository: { ...pilotConnection.repository, fullName: "example/app" } }), undefined);
const records = await workerRecordsActions(enabledPilotEnv, f.scope, pilotConnection);
assert.ok(records);
const originalTimeout=AbortSignal.timeout, timeoutBudgets:number[]=[];
AbortSignal.timeout=(ms:number)=>{timeoutBudgets.push(ms);return originalTimeout(ms);};
try {
  await records({kind:"dispatch-standing",request:f.request,authorization:{kind:"standing-policy",schemaVersion:1,policyId:"syncly-records-full/v1",policyDigest:"a".repeat(64),declaration:f.control.declaration}},new AbortController().signal);
  assert.equal(timeoutBudgets.at(-1),60000);
  await records({kind:"suite-check",pr:f.request.pullRequestNumber,candidate:f.input.candidate.headCommit,policyDigest:"a".repeat(64),state:"passed",request:f.request},new AbortController().signal);
  assert.equal(timeoutBudgets.at(-1),120000);
  await records({kind:"main"},new AbortController().signal);
  assert.equal(timeoutBudgets.at(-1),30000,"ordinary/manual broker exchanges keep their original deadline");
  const caller=new AbortController();
  const cancelled=brokerRequest(config,"/internal/cancelled","syncly",{},{signal:caller.signal,timeoutMs:60000});
  caller.abort();await assert.rejects(cancelled,/synthetic caller cancelled/);
  assert.equal(received.at(-1)!.signal.aborted,true,"caller cancellation reaches the service-binding Request");
} finally { AbortSignal.timeout=originalTimeout; }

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
