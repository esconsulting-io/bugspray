import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { createSqliteCatalogStore } from "./catalog-sqlite.js";
import { createD1CatalogStore } from "./catalog-d1.js";
import { createSqliteD1 } from "./sqlite-d1-self-check.js";
import { createSlackAgentRelay } from "./slack-agent-relay.js";
import { slackAgentCallbackUrl } from "../../shared/slack-agent.js";
import express from "express";
import { once } from "node:events";
import { createHmac, randomUUID } from "node:crypto";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { registerSlackRoutes, slackEventsPath } from "./slack-action-route.js";
import { createSlackFindingActions } from "./slack-finding-actions.js";
import { createWorkerApp } from "./worker-app.js";
import { encryptJson, type BugsprayBindings } from "./cloudflare-storage.js";
import { slackAuthorizationUrl } from "./slack.js";
const slackConfig = { clientId: "fixture-client", clientSecret: "fixture-secret", apiUrl: "https://slack.test" };
for (const enabled of [false, true]) {
  const scopes = new URL(slackAuthorizationUrl(slackConfig, "https://qa.example/callback", "state", enabled)).searchParams.get("scope")!.split(",");
  assert.equal(scopes.includes("im:history"), enabled, "Only agent-enabled installations request direct-message access");
}
const callback = "https://agent.example.com/api/v1/slack/tenants/bugspray_acme/events?bot_id=67e0a331-2631-4e19-8f09-9becf28a9fb3";
assert.equal(slackAgentCallbackUrl(undefined), null);
assert.equal(slackAgentCallbackUrl(callback, "interactivity"), callback.replace("/events?", "/interactivity?"));
for (const invalid of ["http://agent.example.com/events", "https://user:pass@agent.example.com/api/v1/slack/tenants/acme/events", callback + "&token=secret", callback.replace("/events?", "/anything?"), callback.replace("67e0a331-2631-4e19-8f09-9becf28a9fb3", "other"), callback + "#fragment"]) {
  assert.throws(() => slackAgentCallbackUrl(invalid));
}
const originalFetch = globalThis.fetch;
for (const adapter of ["sqlite", "d1"] as const) {
  const db = new DatabaseSync(":memory:");
  for (const file of readdirSync(new URL("../../../migrations/", import.meta.url)).filter(name => name.endsWith(".sql")).sort())
    db.exec(readFileSync(new URL(`../../../migrations/${file}`, import.meta.url), "utf8"));
  db.prepare("UPDATE settings SET slack_team_id='TACME', slack_channel_id='CISSUES', slack_access_token='stored-token' WHERE id=1").run();
  const now = new Date().toISOString();
  db.prepare("INSERT INTO tenant_memberships (email, role, created_at, updated_at) VALUES ('alex@example.com','reviewer',?,?)").run(now, now);
  const calls: Array<{
    url: string;
    body: string;
    headers: Headers;
  }> = [];
  let slackUser = { deleted: false, is_bot: false, profile: { email: "alex@example.com" } };
  let downstreamStatus = 200;
  let acknowledgement: Response | undefined;
  let holdAgent = false;
  let pauseLookup: (() => Promise<void>) | undefined;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    calls.push({ url, body: String(init?.body), headers: new Headers(init?.headers) });
    if (url.startsWith("http://127.0.0.1:"))
      return originalFetch(input, init);
    if (url === "https://slack.test/users.info") {
      await pauseLookup?.();
      return Response.json({ ok: true, user: slackUser });
    }
    if (url.startsWith("https://slack.test/"))
      return Response.json({ ok: true });
    if (holdAgent) return new Promise<Response>((_resolve, reject) => {
      const missingDeadline = setTimeout(() => reject(new Error("Agent callback deadline was not enforced")), 3000);
      const aborted = () => { clearTimeout(missingDeadline); reject(init!.signal!.reason); };
      if (init!.signal!.aborted) aborted(); else init!.signal!.addEventListener("abort", aborted, { once: true });
    });
    if (acknowledgement)
      return acknowledgement;
    const body = String(init?.body).startsWith("payload=") ? {} : JSON.parse(String(init?.body));
    return Response.json(body.type === "url_verification" ? { challenge: body.challenge } : { ok: true }, { status: downstreamStatus });
  };
  const store = adapter === "sqlite" ? createSqliteCatalogStore(db) : createD1CatalogStore(createSqliteD1(db) as unknown as D1Database);
  const relay = createSlackAgentRelay({ store, eventsUrl: callback, apiUrl: "https://slack.test", token: async () => "bot-token" });
  const payload = { type: "event_callback", team_id: "TACME", api_app_id: "AAPP", event_id: "Ev123",
    event: { type: "app_mention", user: "UALEX", channel: "CISSUES", ts: "123.456", text: "<@UBOT> retest finding 7" } };
  const dmPayload = { ...payload, event_id: "EvDM", event: { ...payload.event, type: "message", channel_type: "im", channel: "DALEX", ts: "123.457", text: "retest finding 7" } };
  const signed = (body: unknown = payload) => ({ body: JSON.stringify(body, null, 2), timestamp: "123", signature: "v0=verified-by-broker" });
  try {
    assert.deepEqual(await relay.accept(signed()), { ok: true });
    const forwarded = calls.at(-1)!;
    assert.equal(forwarded.url, callback);
    assert.equal(forwarded.body, signed().body, "Forward the exact signed bytes, including whitespace");
    assert.equal(forwarded.headers.get("x-slack-signature"), "v0=verified-by-broker");
    assert.equal(forwarded.headers.get("authorization"), null, "Never send the Bugspray bot token to AgentFlow");
    const remembered = db.prepare("SELECT thread_ts,user_id FROM slack_retest_requests WHERE message_ts='123.456'").get();
    assert.deepEqual(remembered && { ...remembered }, { thread_ts: "123.456", user_id: "UALEX" }, "Persist only ingress-verified request destinations");
    assert.equal(calls[0]!.headers.get("authorization"), "Bearer bot-token");
    await relay.accept(signed(dmPayload));
    assert.equal(calls.at(-1)!.url, callback);
    assert.equal(calls.at(-1)!.body, signed(dmPayload).body, "DMs retain their exact signed bytes without requiring a mention");
    assert.equal(db.prepare("SELECT channel_id FROM slack_retest_requests WHERE message_ts='123.457'").get()!.channel_id, "DALEX");
    await assert.rejects(relay.accept({ ...signed(), body: " ".repeat(65537) }), e => e instanceof Error && "status" in e && e.status === 413);
    const before = calls.length;
    await relay.accept(signed({ ...payload, event: { ...payload.event, bot_id: "UBOT" } }));
    await relay.accept(signed({ ...payload, event: { ...payload.event, type: "message" } }));
    await relay.accept(signed({ ...payload, event: { type: "app_home_opened" } }));
    for (const event of [
      { ...dmPayload.event, bot_id: "UBOT" },
      { ...dmPayload.event, subtype: "message_changed" },
      { ...dmPayload.event, channel_type: "mpim", channel: "GGROUP" },
      { ...dmPayload.event, channel: "COTHER" },
      { ...dmPayload.event, channel_type: "channel" }
    ]) await relay.accept(signed({ ...dmPayload, event }));
    assert.equal(calls.length, before, "Ignore bot/system events, group messages and mismatched DM identities");
    for (const incoming of [payload, dmPayload])
      await assert.rejects(relay.accept(signed({ ...incoming, team_id: "TOTHER" })), /workspace/i);
    const beforeWrongChannel = calls.length;
    assert.deepEqual(await relay.accept(signed({ ...payload, event: { ...payload.event, channel: "COTHER" } })), { ok: true });
    assert.equal(calls.length, beforeWrongChannel, "An out-of-scope channel is acknowledged without agent work or Slack retries");
    slackUser.profile.email = "outsider@example.com";
    await relay.accept(signed());
    assert.equal(calls.at(-1)!.url, "https://slack.test/chat.postEphemeral");
    await relay.accept(signed(dmPayload));
    assert.equal(calls.at(-1)!.url, "https://slack.test/chat.postMessage", "DM permission notices stay in the sender's DM");
    assert.equal(JSON.parse(calls.at(-1)!.body).channel, "DALEX");
    slackUser.profile.email = "alex@example.com";
    db.prepare("UPDATE tenant_memberships SET role='read_only'").run();
    await relay.accept(signed());
    assert.equal(calls.at(-1)!.url, "https://slack.test/chat.postEphemeral");
    await relay.accept(signed(dmPayload));
    assert.equal(calls.at(-1)!.url, "https://slack.test/chat.postMessage");
    db.prepare("UPDATE tenant_memberships SET role='reviewer'").run();
    slackUser.deleted = true;
    await relay.accept(signed());
    assert.equal(calls.at(-1)!.url, "https://slack.test/chat.postEphemeral");
    slackUser.deleted = false;
    slackUser.is_bot = true;
    await relay.accept(signed());
    assert.equal(calls.at(-1)!.url, "https://slack.test/chat.postEphemeral");
    slackUser.is_bot = false;
    const challenge = { type: "url_verification", challenge: "slack-challenge" };
    const beforeChallenge = calls.length;
    assert.deepEqual(await relay.accept(signed(challenge)), { challenge: challenge.challenge });
    assert.equal(calls.length, beforeChallenge, "Verify the request URL locally without starting an agent turn");
    const interaction = { type: "block_actions", team: { id: "TACME" }, user: { id: "UALEX" }, channel: { id: "CISSUES" }, actions: [{ action_id: "slack_regenerate" }] };
    await relay.accept({ ...signed(), body: new URLSearchParams({ payload: JSON.stringify(interaction) }).toString() }, "interactivity");
    assert.equal(calls.at(-1)!.url, callback.replace("/events?", "/interactivity?"));
    await relay.accept({ ...signed(), body: new URLSearchParams({ payload: JSON.stringify({ ...interaction, channel: { id: "DALEX" } }) }).toString() }, "interactivity");
    assert.equal(calls.at(-1)!.url, callback.replace("/events?", "/interactivity?"), "Regenerate remains available inside authorized DMs");
    await assert.rejects(relay.accept({ ...signed(), body: new URLSearchParams({ payload: JSON.stringify({ ...interaction, actions: [{ action_id: "bugspray_fix" }] }) }).toString() }, "interactivity"), /interaction/i);
    downstreamStatus = 503;
    await assert.rejects(relay.accept(signed()), /AgentFlow/i);
    downstreamStatus = 200;
    for (const reply of [new Response("not-json", { headers: { "Content-Type": "application/json" } }), Response.json({ ok: false }),
      new Response("x".repeat(4097), { headers: { "Content-Type": "application/json" } }), new Response("", { status: 302, headers: { Location: "https://other.example.com" } })]) {
      acknowledgement = reply;
      await assert.rejects(relay.accept(signed()), e => e instanceof Error && "status" in e && e.status === 502);
    }
    acknowledgement = undefined;
    holdAgent = true;
    await assert.rejects(relay.accept(signed()), error => error instanceof Error && error.name === "TimeoutError");
    holdAgent = false;
    for (const incoming of [payload, dmPayload]) for (const [mutation, refusal] of [
      ["UPDATE tenant_memberships SET role='read_only'", false],
      ["UPDATE settings SET slack_channel_id='COTHER'", true],
      ["UPDATE settings SET slack_access_token='reconnected-token'", true]
    ] as const) {
      let release!: () => void, started!: () => void;
      const waiting = new Promise<void>(resolve => { started = resolve; });
      pauseLookup = async () => { started(); await new Promise<void>(resolve => { release = resolve; }); };
      const before = calls.filter(call => call.url === callback).length;
      const pending = relay.accept(signed(incoming));
      await waiting;
      db.exec(mutation);
      release();
      if (refusal)
        await assert.rejects(pending, /connection changed/i);
      else
        await pending;
      assert.equal(calls.filter(call => call.url === callback).length, before, "Revocation and reconnect must win over an in-flight identity lookup");
      db.exec("UPDATE tenant_memberships SET role='reviewer'; UPDATE settings SET slack_channel_id='CISSUES',slack_access_token='stored-token'");
      pauseLookup = undefined;
    }
    const disabled = createSlackAgentRelay({ store, apiUrl: "https://slack.test", token: async () => { throw new Error("Disabled relay must not read credentials"); } });
    const beforeDisabled = calls.length;
    assert.deepEqual(await disabled.accept(signed()), { ok: true });
    assert.deepEqual(await disabled.accept(signed(dmPayload)), { ok: true });
    assert.deepEqual(await disabled.accept(signed(challenge)), { challenge: challenge.challenge });
    assert.deepEqual(await disabled.accept({ ...signed(), body: new URLSearchParams({ payload: JSON.stringify(interaction) }).toString() }, "interactivity"), { ok: true });
    assert.equal(calls.length, beforeDisabled, "Disabling a tenant acknowledges without Slack or AgentFlow calls");
    const signingSecret = "local-slack-signing-secret";
    const { privateKey, publicKey } = await generateKeyPair("ES256", { extractable: true });
    const dataKey = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    db.prepare("UPDATE settings SET slack_access_token=? WHERE id=1").run(await encryptJson(dataKey, "bot-token"));
    const app = adapter === "d1" ? createWorkerApp({ DB: createSqliteD1(db), BUGSPRAY_DATA_KEY: dataKey, BUGSPRAY_ADMIN_PASSWORD: "local-fixture-password",
      BUGSPRAY_TENANT_ID: "acme", BUGSPRAY_TENANT_NAME: "Acme", QA_SUITE_PUBLIC_URL: "https://acme.bugspray.io",
      QA_SUITE_TOKEN: "local-service-token-at-least-32-characters", SLACK_API_URL: "https://slack.test",
      BUGSPRAY_SLACK_SIGNING_SECRET: signingSecret, BUGSPRAY_SLACK_AGENT_EVENTS_URL: callback,
      BUGSPRAY_BROKER_PUBLIC_URL: "https://integrations.bugspray.io",
      INTEGRATION_BROKER: { fetch: async () => { throw new Error("No outgoing broker request expected"); } },
      BUGSPRAY_BROKER_PUBLIC_JWK: JSON.stringify(await exportJWK(publicKey)), BUGSPRAY_BROKER_TOKEN: "local-broker-token-at-least-32-characters"
    } as unknown as BugsprayBindings, async () => { }) : express();
    if (adapter === "sqlite")
      registerSlackRoutes(app, signingSecret, createSlackFindingActions({ store, apiUrl: "https://slack.test",
        publicUrl: "http://localhost", token: async () => "bot-token", fixAgent: null, getFinding: () => null,
        updateFinding: async () => { throw new Error("No fixture update expected"); }, enqueue: async () => { } }), relay);
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const origin = `http://127.0.0.1:${address.port}`;
    const timestamp = String(Math.floor(Date.now() / 1000));
    try {
      for (const incoming of [payload, dmPayload]) {
        const body = JSON.stringify(incoming);
        const signature = "v0=" + createHmac("sha256", signingSecret).update(`v0:${timestamp}:${body}`).digest("hex");
        const deliveriesBefore = calls.filter(call => call.url === callback).length;
        const response = await originalFetch(origin + slackEventsPath, { method: "POST", body,
          headers: { "Content-Type": "application/json", "X-Slack-Request-Timestamp": timestamp, "X-Slack-Signature": signature } });
        assert.equal(response.status, 200, await response.text());
        assert.equal(calls.filter(call => call.url === callback).length, deliveriesBefore + 1, "Signed HTTP requests reach AgentFlow rather than being silently ignored");
        assert.equal((await originalFetch(origin + slackEventsPath, { method: "POST", body, headers: { "Content-Type": "application/json" } })).status, 401);
        if (adapter === "d1") {
          const result = await new SignJWT({ kind: "slack_agent", tenantId: "acme", surface: "events", delivery: { body, timestamp, signature } })
            .setJti(randomUUID()).setProtectedHeader({ alg: "ES256" }).setIssuer("https://integrations.bugspray.io").setAudience("https://acme.bugspray.io").setIssuedAt().setExpirationTime("2m").sign(privateKey);
          const accepted = await originalFetch(origin + "/api/integrations/broker/slack/agent", {
            method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ result })
          });
          assert.equal(accepted.status, 200, await accepted.text());
          const refused = await originalFetch(origin + "/api/integrations/broker/slack/agent", {
            method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ result: "forged" })
          });
          assert.equal(refused.status, 401);
        }
      }
    }
    finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
    console.log(`Slack agent relay: ${adapter} authorization and forwarding checks passed`);
  }
  finally {
    globalThis.fetch = originalFetch;
    db.close();
  }
}
