import assert from "node:assert/strict";
import { test } from "node:test";
import { once } from "node:events";
import express from "express";
import broker from "./integration-broker.js";
import { registerFindingPrReviewRoutes } from "../apps/server/src/finding-pr-review.js";
import { createSqliteSuiteRegistryStore } from "../apps/server/src/suite-registry-sqlite.js";
import { hashToken } from "../apps/server/src/cloudflare-storage.js";
import { mergeRiskBroker, type MergeRiskBrokerTenant } from "./merge-risk-broker-fixture.js";
import { fakeMergeGitHub } from "../apps/server/src/merge-risk-merge-fixture.js";
import { MERGE_RISK_INSTALLATION as installation, MERGE_RISK_REPOSITORY as repository, MERGE_RISK_CANDIDATE as sha } from "../apps/server/src/merge-risk-fixture.js";

test("reconnect lists only tenant-owned installations and verifies the selected account with GitHub", async () => {
  const { call, database, env } = await mergeRiskBroker([]);
  const original = globalThis.fetch;
  let calls = 0, status = 200, suspended = false;
  globalThis.fetch = async input => {
    calls++;
    assert.equal(String(input), env.GITHUB_API_URL + "/app/installations/555");
    return Response.json({ id: 555, account: { login: "esconsulting" }, app_id: env.BUGSPRAY_GITHUB_APP_ID,
      suspended_at: suspended ? "2026-01-01" : null }, { status });
  };
  try {
    const result = await call("installations", null);
    const rows = result.body.installations as { id: number; account: string }[];
    assert.deepEqual(rows.map(row => row.id).sort(), [installation, 555].sort());
    assert.ok(rows.every(row => row.account === "esconsulting"));
    const reconnect = (id = 555, account = "esconsulting") => call("reconnect", null, "esconsulting", { installationId: id, account });
    assert.equal((await reconnect(777)).status, 403);
    assert.equal(calls, 0);
    assert.deepEqual(await reconnect(), { status: 200, body: { id: 555, account: "esconsulting" } });
    assert.equal((await reconnect(555, "different")).status, 409);
    suspended = true;
    assert.equal((await reconnect()).status, 409);
    status = 404;
    assert.equal((await reconnect()).status, 409);
  } finally { globalThis.fetch = original; database.close(); }
});

test("branch metadata broker enforces tenant installation ownership without exposing installation merges", async () => {
  const { database, call } = await mergeRiskBroker([]);
  const github = fakeMergeGitHub(), restore = github.install();
  const target = { pullRequestUrl: `https://github.com/${repository.fullName}/pull/42`, expectedHeadSha: sha };
  try {
    assert.equal((await call("pull-request/readiness", null, "other", target)).status, 403);
    assert.equal(github.state.calls.length, 0);
    assert.equal((await call("pull-request/merge", null, "esconsulting", target)).status, 404);
    assert.equal((await call("pull-request/readiness", null, "esconsulting", {...target,expectedHeadSha:""})).status,200);
    github.state.pr.mergeable_state = "behind";
    assert.equal((await call("pull-request/readiness", null, "esconsulting", target)).body.canUpdate, true);
    for (const route of ["pull-request/update", "pull-request/state"])
      assert.equal((await call(route, null, "esconsulting", target)).status, 404);
  } finally { restore(); database.close(); }
});

test("personal review broker refuses another tenant's installation and foreign OAuth callbacks", async () => {
  const { database, call } = await mergeRiskBroker([]);
  try {
    const operation = { kind: "submit", review: { event: "APPROVE", body: "" }, installationId: installation, token: "human-token", login: "alex", url: "https://github.com/northstar/portal/pull/1", sha };
    assert.equal((await call("user-review", operation, "other")).status, 403);
    const {sha: _sha, review: _review, ...target}=operation;
    assert.equal((await call("user-review", {...target,kind:"context"}, "other")).status,403);
    assert.equal((await call("user-review", {...target,kind:"merge-context"}, "other")).status,403);
    assert.equal((await call("user-review", {...target,kind:"merge",sha,method:"squash",bypassRules:false}, "other")).status,403);
    assert.equal((await call("user-review", {...operation,review:{event:"COMMENT",body:"  "}})).status,400);
    assert.equal((await call("user-review", {...operation,review:{event:"REQUEST_CHANGES",body:""}})).status,400);
    assert.equal((await call("user-review", { kind: "exchange", code: "code", verifier: "a".repeat(64), redirectUri: "https://evil.test/api/github-review/callback" })).status, 400);
  } finally { database.close(); }
});

test("PR state broker rejects foreign installations, invalid stages and missing OAuth", async () => {
  const { database, call } = await mergeRiskBroker([]);
  const target = { kind: "state", installationId: installation, token: "human-token", login: "alex",
    url: `https://github.com/${repository.fullName}/pull/42`, sha, expectedState: "open", state: "draft" };
  try {
    assert.equal((await call("user-review", target, "other")).status, 403);
    assert.equal((await call("user-review", { ...target, state: "merged" })).status, 400);
    assert.equal((await call("user-review", target)).status, 409);
  } finally { database.close(); }
});

test("broker changes PR status as the verified GitHub user and records attribution", async () => {
  const { database, env, call } = await mergeRiskBroker([]);
  const github = fakeMergeGitHub(), restore = github.install(), fakeFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (path === "/user" || path === "/graphql" || path.endsWith("/pulls/42"))
      assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer human-token");
    if (path === "/user") return Response.json({ login: "alex" });
    return fakeFetch(input, init);
  };
  try {
    const target = { kind: "state", installationId: installation, token: "human-token", login: "alex",
      url: `https://github.com/${repository.fullName}/pull/42`, sha, expectedState: "open", state: "draft" };
    const bindings = { ...env, BUGSPRAY_GITHUB_USER_CLIENT_ID: "client", BUGSPRAY_GITHUB_USER_CLIENT_SECRET: "secret" };
    assert.deepEqual(await call("user-review", target, "esconsulting", {}, bindings), { status: 200, body: { state: "draft" } });
    const audit = database.prepare("SELECT target FROM broker_audit_events WHERE action='CHANGE_LINKED_PULL_REQUEST_STATE' AND status=200").get();
    assert.match(String(audit?.target), /open -> draft by alex/);
  } finally { restore(); database.close(); }
});

const publicCallback = "https://integrations.bugspray.io/oauth/github/callback";
const workspace = "https://esconsulting.bugspray.io";

async function callbackFixture() {
  const { env, call, database } = await mergeRiskBroker([]);
  const bindings = { ...env, BUGSPRAY_GITHUB_USER_CLIENT_ID: "test-id", BUGSPRAY_GITHUB_USER_CLIENT_SECRET: "test-secret" };
  const personal = (operation: unknown, tenant: MergeRiskBrokerTenant = "esconsulting") => call("user-review", operation, tenant, {}, bindings);
  const callback = (state: string, fields: Record<string, string>) => broker.fetch!(
    new Request(publicCallback + "?" + new URLSearchParams({ state, ...fields })), bindings as never, {} as never);
  const verifier = "a".repeat(64), state = "b".repeat(64);
  async function start() {
    const response = await personal({ kind: "config", flow: { state, challenge: await hashToken(verifier) } });
    assert.equal(response.status, 200);
    const flow = response.body.brokerFlow as { state: string; redirectUri: string };
    assert.equal(flow.redirectUri, publicCallback);
    return flow.state;
  }
  return { start, bindings, database, personal, callback, verifier, state, call };
}

test("shared GitHub callback completes a personal login only for the original tenant browser and actor", async () => {
  const { database, personal, callback, bindings } = await callbackFixture();
  const app = express();
  let actor = "shane", exchanges = 0;
  app.use(express.json(), (_req, res, next) => { res.locals.bugsprayIdentity = { id: actor, role: "reviewer" }; next(); });
  registerFindingPrReviewRoutes(app, {
    store: createSqliteSuiteRegistryStore(database), origin: workspace, key: Buffer.alloc(32, 5).toString("base64url"),
    perform: async operation => {
      const result = await personal(operation);
      if (result.status !== 200) throw Object.assign(new Error("Rejected"), { status: result.status });
      return result.body;
    }
  });
  app.use((err: { status: number }, _req: express.Request, res: express.Response, _next: express.NextFunction) => res.sendStatus(err.status || 500));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = "http://127.0.0.1:" + (server.address() as { port: number }).port;
  const original = globalThis.fetch;
  try {
    const start = await original(base + "/api/github-review/connect", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ returnTo: "/next/findings/482" }) });
    const auth = new URL((await start.json() as { url: string }).url);
    const cookie = start.headers.getSetCookie()[0].split(";")[0];
    assert.equal(auth.searchParams.get("redirect_uri"), publicCallback);
    assert.equal(auth.searchParams.get("client_id"), bindings.BUGSPRAY_GITHUB_USER_CLIENT_ID);
    const state = auth.searchParams.get("state")!;
    const response = await callback(state, { code: "only-github-knows", returnTo: "https://elsewhere.invalid" });
    assert.equal(response.status, 303);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("referrer-policy"), "no-referrer");
    const dest = new URL(response.headers.get("location")!);
    assert.equal(dest.origin + dest.pathname, workspace + "/api/github-review/callback");
    assert.ok(!dest.href.includes("only-github-knows"));
    assert.equal((await callback(state, { code: "duplicate" })).status, 400);
    const finish = () => original(base + dest.pathname + dest.search, { headers: { Cookie: cookie }, redirect: "manual" });
    actor = "someone-else";
    assert.equal((await finish()).status, 401);
    actor = "shane";
    globalThis.fetch = async (input, init) => {
      if (String(input) === "https://github.com/login/oauth/access_token") {
        const payload = JSON.parse(String(init?.body));
        assert.equal(payload.redirect_uri, publicCallback);
        assert.equal(payload.code, "only-github-knows");
        assert.equal(await hashToken(payload.code_verifier), auth.searchParams.get("code_challenge"));
        exchanges++;
        return Response.json({ access_token: "user-token" });
      }
      assert.equal(String(input), bindings.GITHUB_API_URL + "/user");
      assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer user-token");
      return Response.json({ login: "shane-gh" });
    };
    const done = await finish();
    assert.equal(done.status, 303);
    assert.equal(done.headers.get("location"), "/next/findings/482");
    const session = done.headers.getSetCookie().find(value => value.startsWith("bugspray_github_reviewer="))!;
    assert.match(session, /HttpOnly/);
    assert.ok(!session.includes("user-token"));
    const current = await original(base + "/api/github-review/session", { headers: { Cookie: session.split(";")[0] } });
    assert.deepEqual(await current.json(), { login: "shane-gh" });
    assert.equal((await finish()).status, 400);
    assert.equal(exchanges, 1);
  } finally {
    globalThis.fetch = original;
    await new Promise<void>(resolve => server.close(() => resolve()));
    database.close();
  }
});

test("personal handoffs reject tenant, origin, verifier, state and callback substitutions", async () => {
  const { database, callback, start, personal, verifier, state } = await callbackFixture();
  try {
    const response = await callback(await start(), { code: "github-code" });
    const handoff = new URL(response.headers.get("location")!).searchParams.get("handoff");
    const op = { kind: "exchange", code: handoff, verifier, redirectUri: publicCallback, flowState: state };
    assert.equal((await personal(op, "other")).status, 400);
    for (const change of [{ verifier: "c".repeat(64) }, { flowState: "d".repeat(64) }, { redirectUri: workspace + "/api/github-review/callback" }, { code: "invalid" }])
      assert.equal((await personal({ ...op, ...change })).status, 400);
    database.exec("UPDATE broker_tenants SET public_origin='https://new.bugspray.io' WHERE id='esconsulting'");
    assert.equal((await personal(op)).status, 400);
    assert.equal((await personal({ ...op, flowState: undefined })).status, 400);
  } finally { database.close(); }
});

test("invalid or mixed callbacks cannot reconfigure the installation", async () => {
  const { database, callback, start, call, state } = await callbackFixture();
  try {
    const original = database.prepare("SELECT * FROM broker_github_installations").all();
    assert.equal((await callback("not-signed", { code: "code" })).status, 400);
    assert.equal((await callback(await start(), { installation_id: "99", code: "code" })).status, 400);
    assert.equal((await callback(await start(), { error: "access_denied" })).status, 400);
    const install = await call("authorize", null, "esconsulting", { actor: "owner", state });
    const installState = new URL(String(install.body.url)).searchParams.get("state")!;
    assert.equal((await callback(installState, { code: "code" })).status, 400);
    const expired = await start();
    database.exec("UPDATE oauth_transactions SET expires_at=0");
    assert.equal((await callback(expired, { code: "code" })).status, 400);
    const disabled = await start();
    database.exec("UPDATE broker_tenants SET active=0 WHERE id='esconsulting'");
    assert.equal((await callback(disabled, { code: "code" })).status, 400);
    assert.deepEqual(database.prepare("SELECT * FROM broker_github_installations").all(), original);
  } finally { database.close(); }
});

test("the shared callback still links installations with personal OAuth disabled", async () => {
  const { database, call, env } = await mergeRiskBroker([]);
  const original = globalThis.fetch;
  try {
    const install = await call("authorize", null, "esconsulting", { actor: "owner", state: "a".repeat(64) });
    const state = new URL(String(install.body.url)).searchParams.get("state")!;
    globalThis.fetch = async input => {
      if (String(input) === env.GITHUB_API_URL + "/app/installations/99")
        return Response.json({ id: 99, app_id: env.BUGSPRAY_GITHUB_APP_ID, account: { login: "test-org" } });
      assert.equal(String(input), workspace + "/api/integrations/broker/github/callback");
      return Response.json({ ok: true });
    };
    const request = new Request(publicCallback + "?" + new URLSearchParams({ state, installation_id: "99" }));
    const response = await broker.fetch!(request, env as never, {} as never);
    assert.equal(response.status, 302);
    assert.equal(response.headers.get("location"), workspace + "/settings?github=connected");
    assert.equal(database.prepare("SELECT tenant_id FROM broker_github_installations WHERE installation_id=99").get()?.tenant_id, "esconsulting");
  } finally { globalThis.fetch = original; database.close(); }
});

test("existing tenant Workers can finish a direct login during rollout only on their registered origin", async () => {
  const { database, personal } = await callbackFixture();
  const original = globalThis.fetch;
  try {
    const direct = { kind: "exchange", code: "old-code", verifier: "v".repeat(64), redirectUri: workspace + "/api/github-review/callback" };
    globalThis.fetch = async (input, init) => {
      assert.equal(String(input), "https://github.com/login/oauth/access_token");
      assert.equal(JSON.parse(String(init?.body)).redirect_uri, direct.redirectUri);
      return Response.json({ access_token: "legacy-token" });
    };
    assert.equal((await personal(direct, "other")).status, 400);
    assert.equal((await personal({ ...direct, redirectUri: publicCallback })).status, 400);
    assert.equal((await personal(direct)).body.token, "legacy-token");
  } finally { globalThis.fetch = original; database.close(); }
});
