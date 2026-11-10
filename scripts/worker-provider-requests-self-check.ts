import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { exportJWK, generateKeyPair, jwtVerify } from "jose";

// Exercise deployment's installed runtime, rather than Node fetch mocks that accept unsupported options.
const deploymentRequire = createRequire(import.meta.resolve("wrangler"));
const { build } = deploymentRequire("esbuild");
const { Miniflare, Response: ProviderResponse } = deploymentRequire("miniflare");
const root = path.resolve(import.meta.dirname, "..");
const { privateKey, publicKey } = await generateKeyPair("ES256", { extractable: true });
const signingSecret = "synthetic-slack-signing-secret";
let providerStatus = 200;
const calls: Array<{ url: string; method: string }> = [];
const interaction = { type: "block_actions", team: { id: "TSLACK" }, user: { id: "UALEX" } };
const bundle = await build({
  stdin: {
    resolveDir: root, sourcefile: "worker-provider-check.ts", loader: "ts",
    contents: `
      import { postFindingToSlack, slackCall } from "./apps/server/src/slack.ts";
      import { launchCursorFix, getCursorFix } from "./apps/server/src/fix-agent.ts";
      import broker from "./cloudflare/integration-broker.ts";
      const config = { apiKey: "test-cursor-key", apiUrl: "https://cursor.test", repository: "https://github.com/example/product", branch: "main" };
      const finding = { id: "finding-test", publicNumber: 1, title: "Account filter resets after navigation", severity: 6 };
      export default { async fetch(request, env, context) {
        const route = new URL(request.url).pathname;
        if (route === "/api/integrations/slack/actions") return broker.fetch(request, env, context);
        try {
          if (route === "/slack" || route === "/slack-video") {
            let remembered;
            await postFindingToSlack("https://slack.test/api", "test-slack-token", "CCHAN", finding,
              "https://abc-corp.bugspray.io/findings/1", route === "/slack-video" ? {
                filename: "repro.mp4", sizeBytes: 2, mimeType: "video/mp4", body: () => new Uint8Array([1, 2])
              } : undefined, "new", {
                blocks: [{ type: "section", text: { type: "mrkdwn", text: finding.title } }],
                remember: async ts => { remembered = ts; }
              });
            return Response.json({ remembered });
          }
          if (route === "/cursor") return Response.json(await launchCursorFix(config, finding, "https://abc-corp.bugspray.io/findings/1"));
          if (route === "/cursor-status") return Response.json(await getCursorFix(config, "agent-1", "run-1"));
          if (route === "/slack-user") return Response.json(await slackCall("https://slack.test/api", "test-slack-token", "users.info", new URLSearchParams({ user: "UALEX" })));
          return new Response(null, { status: 404 });
        } catch (error) { return Response.json({ error: error.message }, { status: error.status || 500 }); }
      } };`
  },
  bundle: true, write: false, format: "esm", platform: "neutral", target: "es2022",
  conditions: ["workerd", "worker", "browser"], external: ["node:*", "cloudflare:*"]
});
const runtime = new Miniflare({
  modules: true, script: bundle.outputFiles[0].text,
  compatibilityDate: "2026-07-13", compatibilityFlags: ["nodejs_compat"],
  d1Databases: ["CONTROL_DB"],
  bindings: {
    BUGSPRAY_BROKER_PUBLIC_URL: "https://integrations.bugspray.io",
    BUGSPRAY_MCP_PUBLIC_URL: "https://mcp.bugspray.io",
    BUGSPRAY_PORTAL_PUBLIC_URL: "https://bugspray.io",
    BUGSPRAY_BROKER_SIGNING_JWK: JSON.stringify(await exportJWK(privateKey)),
    BUGSPRAY_BROKER_PUBLIC_JWK: JSON.stringify(await exportJWK(publicKey)),
    BUGSPRAY_SLACK_SIGNING_SECRET: signingSecret,
    BUGSPRAY_SLACK_CLIENT_ID: "test-slack-client", BUGSPRAY_SLACK_CLIENT_SECRET: "test-slack-secret",
    BUGSPRAY_GITHUB_APP_ID: "123", BUGSPRAY_GITHUB_APP_SLUG: "test-app",
    BUGSPRAY_GITHUB_APP_PRIVATE_KEY: "-----BEGIN PRIVATE KEY-----\nAA==\n-----END PRIVATE KEY-----",
    BUGSPRAY_LINEAR_CLIENT_ID: "test-linear-client", BUGSPRAY_LINEAR_CLIENT_SECRET: "test-linear-secret",
    CF_ACCESS_CLIENT_ID: "test-access-id", CF_ACCESS_CLIENT_SECRET: "test-access-secret"
  },
  outboundService: async (request: Request) => {
    const url = new URL(request.url);
    calls.push({ url: request.url, method: request.method });
    assert.notEqual(url.hostname, "redirect.invalid", "Credentials must never reach the redirect target");
    let body: unknown;
    if (url.hostname === "slack.test") {
      assert.equal(request.headers.get("authorization"), "Bearer test-slack-token");
      if (url.pathname === "/api/users.info") {
        assert.equal(request.headers.get("content-type"), "application/x-www-form-urlencoded");
        assert.equal(new URLSearchParams(await request.text()).get("user"), "UALEX");
        body = { ok: true, user: { profile: { email: "alex@example.com" } } };
      } else if (url.pathname === "/api/files.getUploadURLExternal") {
        assert.equal(request.headers.get("content-type"), "application/x-www-form-urlencoded");
        assert.equal(new URLSearchParams(await request.text()).get("filename"), "repro.mp4");
        body = { ok: true, upload_url: "https://upload.slack.test/video", file_id: "FVIDEO" };
      } else if (url.pathname === "/api/files.completeUploadExternal") {
        assert.deepEqual(await request.json(), { files: [{ id: "FVIDEO" }] });
        body = { ok: true, files: [{ id: "FVIDEO" }] };
      } else if (url.pathname === "/api/chat.update") {
        assert.deepEqual(await request.json(), { channel: "CCHAN", ts: "123.456", file_ids: ["FVIDEO"] });
        body = { ok: true, ts: "123.456" };
      } else {
        assert.equal(request.headers.get("content-type"), "application/json");
        assert.ok(Array.isArray((await request.json() as { blocks: unknown }).blocks), "Message blocks remain JSON encoded");
        body = { ok: true, ts: "123.456" };
      }
    } else if (url.hostname === "upload.slack.test") {
      assert.equal(request.headers.get("authorization"), null);
      assert.deepEqual(new Uint8Array(await request.arrayBuffer()), new Uint8Array([1, 2]));
      return new ProviderResponse("ok");
    } else if (url.hostname === "cursor.test") {
      assert.equal(request.headers.get("authorization"), `Basic ${btoa("test-cursor-key:")}`);
      if (request.method === "POST") {
        const payload = await request.json() as { model: unknown; prompt: { text: string } };
        assert.deepEqual(payload.model, {
          id: "grok-4.7", params: [
            { id: "context", value: "256k" }, { id: "reasoning_effort", value: "medium" }, { id: "fast", value: "false" }
          ]
        });
        assert.ok(payload.prompt.text.split("\n\n").includes("Include this source link in the pull request description's Summary section: [Bugspray finding](https://abc-corp.bugspray.io/findings/1)."));
      }
      body = request.method === "POST" ? { agent: { id: "agent-1" }, run: { id: "run-1" } }
        : { status: "FINISHED", git: { branches: [{ repoUrl: "github.com/example/product", prUrl: "https://github.com/example/product/pull/42" }] } };
    } else {
      assert.equal(url.origin, "https://abc-corp.bugspray.io");
      assert.equal(request.headers.get("CF-Access-Client-Secret"), "test-access-secret");
      const { result } = await request.json() as { result: string };
      const { payload } = await jwtVerify(result, publicKey, { audience: url.origin, issuer: "https://integrations.bugspray.io" });
      assert.equal(payload.kind, "slack_action");
      assert.equal(payload.tenantId, "abc-corp");
      assert.deepEqual(payload.interaction, interaction);
      body = { acknowledged: true };
    }
    if (providerStatus === 401) body = { error: "Tenant access denied." };
    return new ProviderResponse(JSON.stringify(body), {
      status: providerStatus, headers: { "Content-Type": "application/json",
        ...(providerStatus >= 300 && providerStatus < 400 ? { Location: "https://redirect.invalid/steal" } : {}) }
    });
  }
});

const routes = ["/slack", "/cursor", "/cursor-status", "/api/integrations/slack/actions", "/slack-user", "/slack-video"];
const dispatch = async (route: string) => {
  if (route !== routes[3]) return runtime.dispatchFetch(`https://integrations.bugspray.io${route}`);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const body = new URLSearchParams({ payload: JSON.stringify(interaction) }).toString();
  const signature = "v0=" + createHmac("sha256", signingSecret).update(`v0:${timestamp}:${body}`).digest("hex");
  return runtime.dispatchFetch(`https://integrations.bugspray.io${route}`, {
    method: "POST", body, headers: { "Content-Type": "application/x-www-form-urlencoded",
      "X-Slack-Request-Timestamp": timestamp, "X-Slack-Signature": signature }
  });
};
try {
  const database = await runtime.getD1Database("CONTROL_DB");
  const schema = await readFile(path.join(root, "broker-migrations/0001_initial.sql"), "utf8");
  for (const sql of schema.split(";").map(value => value.trim()).filter(Boolean)) await database.prepare(sql).run();
  await database.prepare("INSERT INTO broker_tenants VALUES (?, ?, ?, 1, ?, ?)")
    .bind("abc-corp", "https://abc-corp.bugspray.io", "synthetic-token-hash", "now", "now").run();
  await database.prepare("INSERT INTO broker_slack_workspaces VALUES (?, ?, ?, ?, ?)")
    .bind("TSLACK", "abc-corp", "Acme", "now", "now").run();

  for (const route of routes) {
    const before = calls.length;
    const response = await dispatch(route);
    const body = await response.json();
    assert.equal(response.status, 200, `${route} must work in Workers: ${JSON.stringify(body)}`);
    assert.equal(calls.length, before + (route === "/slack-video" ? 5 : 1));
    if (route === "/slack" || route === "/slack-video") assert.deepEqual(body, { remembered: "123.456" });
    if (route === "/cursor") assert.equal(body.agentId, "agent-1");
    if (route === "/cursor-status") assert.equal(body.status, "ready");
    if (route === "/slack-user") assert.equal(body.user.profile.email, "alex@example.com");
    if (route === routes[3]) assert.deepEqual(body, { acknowledged: true });
  }
  for (providerStatus of [301, 302, 303, 307, 308]) {
    for (const route of routes) {
      const before = calls.length;
      const response = await dispatch(route);
      assert(response.status >= 400, `${route} must reject HTTP ${providerStatus}`);
      assert.equal(calls.length, before + 1, "Do not follow provider redirects");
      await response.text();
    }
  }
  providerStatus = 401;
  const denied = await dispatch(routes[3]!);
  assert.equal(denied.status, 401, "Preserve the tenant's ordinary JSON error response");
  assert.deepEqual(await denied.json(), { error: "Tenant access denied." });
  console.log("Workers provider requests passed: Slack, Cursor launch/status, broker forwarding and redirect rejection.");
} finally {
  await runtime.dispose();
}
