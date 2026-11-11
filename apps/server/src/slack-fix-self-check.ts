import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import express from "express";
import { createSlackFixSettings } from "./slack-fix-settings.js";
import { registerSlackFixSettingsRoutes, registerSlackFixHandoffRoute } from "./slack-fix-routes.js";
import { createSlackFindingActions } from "./slack-finding-actions.js";
import { createSqliteCatalogStore } from "./catalog-sqlite.js";
import { createD1CatalogStore } from "./catalog-d1.js";
import { createSqliteD1 } from "./sqlite-d1-self-check.js";
import { asFinding } from "./finding-row.js";
import { createAccessControl } from "./access.js";
import { tenantRoleAllowsRequest } from "./tenant-authorization.js";
import { DEFAULT_CURSOR_MODEL } from "./fix-agent.js";
import { HttpError } from "./validation.js";
import { slackFixActions } from "../../shared/slack-fix.js";
import type { TenantRole } from "../../shared/types.js";

const dataKey = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const provider = { apiKey: "cursor-initial-synthetic", repository: "https://github.com/example/initial", branch: "main", apiUrl: "https://cursor.test" };
const routineUrl = "https://api.anthropic.com/v1/claude_code/routines/trig_synthetic/fire";
const selected = { id: "sonnet-synthetic", params: [{ id: "effort", value: "medium" }] };
const modelCatalog = [{ id: "grok-4.7", displayName: "Grok synthetic", parameters: DEFAULT_CURSOR_MODEL.params.map(param => ({ id: param.id, values: [{ value: param.value }] })) },
  { id: selected.id, displayName: "Sonnet synthetic", parameters: [{ id: "effort", values: [{ value: "medium" }, { value: "high" }] }] }];
const originalFetch = globalThis.fetch;

for (const adapter of ["sqlite", "d1"] as const) {
  await test(`Slack Fix configuration through ${adapter}`, async t => {
    const db = new DatabaseSync(":memory:");
    for (const name of readdirSync(new URL("../../../migrations/", import.meta.url)).filter(name => name.endsWith(".sql")).sort()) db.exec(readFileSync(new URL(`../../../migrations/${name}`, import.meta.url), "utf8"));
    const store = adapter === "sqlite" ? createSqliteCatalogStore(db) : createD1CatalogStore(createSqliteD1(db) as unknown as D1Database);
    const settings = createSlackFixSettings(store, provider, dataKey);
    let status = "RUNNING", providerError = 0, launches = 0, nonce = 0;
    let claudeSessionUrl = "https://claude.ai/code/session_synthetic";
    let modelStarted: (() => void) | undefined, releaseModel: (() => void) | undefined;
    const requests: Array<{ url: string; headers: Headers; body: any }> = [];
    const slack: Array<{ method: string; body: any }> = [];
    globalThis.fetch = async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      if (request.url.startsWith("http://127.0.0.1:")) return originalFetch(input, init);
      const body = request.method === "POST" ? await request.json().catch(() => ({})) : undefined;
      if (request.url.startsWith("https://slack.test")) {
        const method = new URL(request.url).pathname.slice(1);
        slack.push({ method, body });
        return Response.json(method === "users.info" ? { ok: true, user: { profile: { email: "reviewer@example.com" } } } : { ok: true });
      }
      requests.push({ url: request.url, headers: request.headers, body });
      assert.equal(request.redirect, "manual");
      if (request.url.endsWith("/models")) {
        if (modelStarted) { modelStarted(); await new Promise<void>(resolve => { releaseModel = resolve; }); }
        return Response.json({ items: modelCatalog });
      }
      if (request.method === "POST") {
        launches++;
        if (providerError) return new Response("sensitive-provider-response", { status: providerError });
        return request.url === routineUrl ? Response.json({ claude_code_session_id: "session_synthetic", claude_code_session_url: claudeSessionUrl })
          : Response.json({ agent: { id: "agent-synthetic" }, run: { id: "run-synthetic" } });
      }
      return Response.json({ status, git: { branches: [{ repoUrl: "github.com/example/changed", prUrl: "https://github.com/example/changed/pull/1" }] } });
    };
    const now = new Date().toISOString();
    db.prepare("INSERT INTO tenant_memberships (email,role,created_at,updated_at) VALUES ('reviewer@example.com','reviewer',?,?)").run(now, now);
    db.prepare("UPDATE settings SET slack_access_token='synthetic',slack_team_id='T1' WHERE id=1").run();
    db.prepare(`INSERT INTO findings (id,title,description,severity,status,repro_steps,created_at,updated_at)
      VALUES ('finding-1','Synthetic finding','Synthetic description',5,'open','[]',?,?)`).run(now, now);
    const getFinding = (id: string) => { const row = db.prepare("SELECT * FROM findings WHERE id=? OR public_number=?").get(id, id); return row ? asFinding(row) : null; };
    const queue: string[] = [];
    const makeActions = (actionStore = store) => createSlackFindingActions({ store: actionStore, fixAgent: provider, fixDataKey: dataKey,
      apiUrl: "https://slack.test", publicUrl: "https://bugspray.test", getFinding, token: async () => "synthetic",
      updateFinding: async id => getFinding(id)!, enqueue: async id => { queue.push(id); } });
    const actions = makeActions();
    await actions.remember(getFinding("finding-1")!, "C1", "1.1");
    const click = () => ({ type: "block_actions", team: { id: "T1" }, user: { id: "U1" }, channel: { id: "C1" }, message: { ts: "1.1" }, trigger_id: "trigger",
      actions: [{ action_id: "bugspray_fix", value: "finding-1", action_ts: String(++nonce) }] });
    const save = async (patch = {}) => settings.save({ ...(await settings.get()).settings, ...patch });
    try {
      await t.test("deployment defaults remain active until the first admin save", async () => {
        const initial = await settings.get();
        assert.equal(initial.settings.action, "cursor"); assert.deepEqual(initial.settings.model, DEFAULT_CURSOR_MODEL);
        assert.equal(initial.settings.repository, provider.repository); assert.equal(initial.cursorConnected, true);
        assert.equal(db.prepare("SELECT COUNT(*) AS count FROM slack_fix_settings").get()?.count, 0);
      });
      await t.test("new connections can discover models without saving or launching", async () => {
        const disconnected = createSlackFixSettings(store, null, dataKey);
        assert.deepEqual(await disconnected.models({ cursorApiKey: "new-synthetic-key" }), modelCatalog);
        assert.equal((await disconnected.get()).cursorConnected, false); assert.equal(launches, 0);
      });
      await t.test("concurrent first saves admit one version and reject the other", async () => {
        const initial = (await settings.get()).settings;
        const result = await Promise.allSettled([settings.save({ ...initial, instructions: "First" }), settings.save({ ...initial, action: "copy-prompt" })]);
        assert.equal(result.filter(item => item.status === "fulfilled").length, 1);
        assert.equal((result.find(item => item.status === "rejected") as PromiseRejectedResult).reason.status, 409);
      });
      await t.test("all six actions persist with workspace instructions", async () => {
        for (const action of slackFixActions) {
          await save({ action, claudeRoutineUrl: routineUrl, claudeToken: "claude-synthetic-token", instructions: `Instructions for ${action}` });
          assert.equal((await settings.get()).settings.action, action);
        }
      });
      await t.test("credentials are encrypted at rest and excluded from settings responses", async () => {
        await save({ cursorApiKey: "cursor-replacement-synthetic" });
        const row = db.prepare("SELECT * FROM slack_fix_settings").get()!;
        assert(String(row.credentials).startsWith("v1."));
        assert(!JSON.stringify(row).includes("claude-synthetic-token")); assert(!JSON.stringify(row).includes("cursor-replacement-synthetic"));
        assert(!JSON.stringify(await settings.get()).includes("synthetic-token"));
      });
      await t.test("untrusted endpoints and unsupported models are rejected before saving", async () => {
        const before = await settings.get();
        for (const patch of [{ claudeRoutineUrl: "https://evil.example/v1/claude_code/routines/trig_x/fire" },
          { claudeRoutineUrl: routineUrl + "?token=secret" }, { claudeRoutineUrl: "https://api.anthropic.com:444/v1/claude_code/routines/trig_x/fire" },
          { repository: "https://user:password@github.com/example/repo" }, { cursorApiKey: "key\nheader" },
          { model: { id: "unknown", params: [] } }, { model: { ...selected, params: [{ id: "effort", value: "impossible" }] } }]) {
          await assert.rejects(save(patch), (error: unknown) => error instanceof HttpError && error.status === 400);
        }
        assert.deepEqual(await settings.get(), before);
      });
      await t.test("a slow model-validation save cannot overwrite a newer edit or credential", async () => {
        const started = new Promise<void>(resolve => { modelStarted = resolve; });
        const old = save({ model: selected }); await started;
        await save({ instructions: "Newer instructions" });
        releaseModel!(); await assert.rejects(old, (error: unknown) => error instanceof HttpError && error.status === 409); modelStarted = undefined;
        assert.equal((await settings.get()).settings.instructions, "Newer instructions");
        assert.equal((await settings.read()).credentials.cursor, "cursor-replacement-synthetic");
      });
      await t.test("existing Slack cards follow a saved local/copy action without launching", async () => {
        const accepted = click(); await actions.accept(accepted);
        await save({ action: "codex-local", instructions: "Use meaningful tests" });
        await actions.process(queue.pop()!);
        const message = slack.filter(call => call.method === "chat.postEphemeral").at(-1)!;
        assert.equal(message.body.user, "U1"); assert.equal(message.body.blocks[0].elements[0].url, "https://bugspray.test/findings/1/fix");
        assert.equal(launches, 0);
      });
      await t.test("a configuration change during launch claiming blocks the stale launch", async () => {
        await save({ action: "cursor" });
        const racing = makeActions({ ...store, async all(sql, values) {
          if (sql.includes("INSERT OR IGNORE INTO finding_fix_runs")) await save({ action: "copy-prompt" });
          return store.all(sql, values);
        } });
        await racing.accept(click()); await racing.process(queue.pop()!); assert.equal(launches, 0);
      });
      await t.test("Cursor launches use saved settings and deduplicate repeated requests", async () => {
        await save({ action: "cursor", model: selected, repository: "https://github.com/example/changed", branch: "develop" });
        await actions.accept(click()); await actions.process(queue.pop()!);
        await actions.accept(click()); await actions.process(queue.pop()!);
        assert.equal(launches, 1);
        const request = requests.filter(item => item.url.endsWith("/agents")).at(-1)!;
        assert.deepEqual(request.body.model, selected); assert.deepEqual(request.body.repos, [{ url: "https://github.com/example/changed", startingRef: "develop" }]);
        assert(request.body.prompt.text.includes("Use meaningful tests"));
      });
      await t.test("Cursor polling retains its launch account and repository after admin changes", async () => {
        await save({ action: "copy-prompt", cursorApiKey: "cursor-new-account-synthetic", repository: "https://github.com/example/new" });
        status = "FINISHED"; await actions.reconcile();
        const poll = requests.filter(item => item.url.includes("/runs/")).at(-1)!;
        assert.equal(poll.headers.get("authorization"), `Basic ${btoa("cursor-replacement-synthetic:")}`);
        assert.equal(db.prepare("SELECT pr_url FROM finding_fix_runs").get()?.pr_url, "https://github.com/example/changed/pull/1");
      });
      await t.test("Claude routine dispatch returns a handoff and is never polled with its trigger token", async () => {
        db.exec("DELETE FROM finding_fix_runs");
        await save({ action: "claude" });
        await actions.accept(click()); await actions.process(queue.pop()!);
        const request = requests.filter(item => item.url === routineUrl).at(-1)!;
        assert.equal(request.headers.get("anthropic-version"), "2026-10-21");
        assert.equal(request.headers.get("authorization"), "Bearer claude-synthetic-token");
        assert(request.body.text.includes("https://bugspray.test/findings/1"));
        const run = db.prepare("SELECT * FROM finding_fix_runs").get()!;
        assert.equal(run.fix_provider, "claude"); assert.equal(run.status, "ready"); assert.equal(run.announced_status, "ready");
        const before = requests.length; await actions.reconcile(); assert.equal(requests.length, before);
        assert(JSON.stringify(await actions.blocks(getFinding("finding-1")!)).includes("Claude Code: Session created"));
      });
      await t.test("an uncertain Claude response stays locked against duplicate paid runs", async () => {
        for (const error of [302, 503]) {
          db.exec("DELETE FROM finding_fix_runs"); providerError = error;
          const before = launches;
          await actions.accept(click()); await actions.process(queue.pop()!);
          await actions.accept(click()); await actions.process(queue.pop()!);
          assert.equal(launches, before + 1); assert.equal(db.prepare("SELECT status FROM finding_fix_runs").get()?.status, "unknown");
          assert(JSON.stringify(await actions.blocks(getFinding("finding-1")!)).includes("Claude Code: unknown"));
          assert(!JSON.stringify(slack).includes("sensitive-provider-response"));
        }
        providerError = 0;
      });
      await t.test("an untrusted Claude session URL is not persisted or retried", async () => {
        db.exec("DELETE FROM finding_fix_runs"); claudeSessionUrl = "https://evil.example/code/session_synthetic";
        const before = launches;
        await actions.accept(click()); await assert.rejects(actions.process(queue.pop()!), /invalid session URL/);
        await actions.accept(click()); await actions.process(queue.pop()!);
        const run = db.prepare("SELECT * FROM finding_fix_runs").get()!;
        assert.equal(launches, before + 1); assert.equal(run.status, "unknown"); assert.equal(run.agent_url, null);
        claudeSessionUrl = "https://claude.ai/code/session_synthetic";
      });
      await t.test("oversized Claude prompts fail before dispatch and allow a corrected retry", async () => {
        db.exec("DELETE FROM finding_fix_runs"); const before = launches;
        db.prepare("UPDATE findings SET description=?").run("x".repeat(65_537));
        await actions.accept(click()); await actions.process(queue.pop()!);
        assert.equal(launches, before); assert.equal(db.prepare("SELECT status FROM finding_fix_runs").get()?.status, "failed");
        db.prepare("UPDATE findings SET description='Shortened report'").run();
        await actions.accept(click()); await actions.process(queue.pop()!);
        assert.equal(launches, before + 1); assert.equal(db.prepare("SELECT status FROM finding_fix_runs ORDER BY created_at DESC LIMIT 1").get()?.status, "ready");
      });
      await t.test("HTTP permissions and handoff use real authentication middleware and role policy", async () => {
        await save({ action: "copy-prompt" });
        const app = express(); app.use(express.json());
        const roles = ["owner", "admin", "reviewer", "read_only"];
        const access = createAccessControl({ enabled: true, adminPassword: "", apiToken: "bootstrap", publicOrigin: "", secureCookie: false,
          accessJwtVerifier: async assertion => {
            if (!roles.includes(assertion)) throw new Error("Unknown identity");
            return { id: assertion, email: `${assertion}@example.com`, name: assertion, role: assertion as TenantRole };
          }, authorizeIdentity: (identity, req) => tenantRoleAllowsRequest(identity.role!, req.method, new URL(req.originalUrl, "http://test").pathname) });
        app.use("/api", access.requireApiAccess);
        registerSlackFixSettingsRoutes(app, settings); registerSlackFixHandoffRoute(app, settings, getFinding, "https://bugspray.test");
        app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => res.status(error instanceof HttpError ? error.status : 500).json({ error: String(error) }));
        const server = app.listen(0, "127.0.0.1"); await new Promise<void>(resolve => server.on("listening", resolve));
        const address = server.address(); assert(address && typeof address === "object"); const base = `http://127.0.0.1:${address.port}`;
        try {
          for (const role of roles) {
            for (const [method, path] of [["GET", "settings"], ["PUT", "settings"], ["POST", "models"]]) {
              const response = await originalFetch(`${base}/api/slack-fix/${path}`, { method, headers: { "cf-access-jwt-assertion": role, Origin: base, "Content-Type": "application/json" },
                ...(method === "PUT" ? { body: JSON.stringify((await settings.get()).settings) } : method === "POST" ? { body: "{}" } : {}) });
              assert.equal(response.status, ["owner", "admin"].includes(role) ? 200 : 403);
            }
          }
          assert.equal((await originalFetch(`${base}/api/slack-fix/settings`)).status, 401);
          assert.equal((await originalFetch(`${base}/api/slack-fix/settings`, { headers: { Authorization: "Bearer bootstrap" } })).status, 403);
          const response = await originalFetch(`${base}/api/slack-fix/handoff/1`, { headers: { "cf-access-jwt-assertion": "reviewer" } });
          assert.equal(response.status, 200);
          const handoff = await response.json() as { handoff: { prompt: string; codexUrl: string } };
          assert(handoff.handoff.prompt.includes("Use meaningful tests")); assert(handoff.handoff.codexUrl.startsWith("codex://"));
        } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
      });
    } finally { globalThis.fetch = originalFetch; db.close(); }
  });
}
