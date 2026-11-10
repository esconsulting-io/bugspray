import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import express from "express";
import { createCursorFixes } from "./cursor-fixes.js";
import { registerCursorFixRoutes } from "./cursor-fix-routes.js";
import { createSqliteCatalogStore } from "./catalog-sqlite.js";
import { createD1CatalogStore } from "./catalog-d1.js";
import { createSqliteD1 } from "./sqlite-d1-self-check.js";
import { createSlackFindingActions } from "./slack-finding-actions.js";
import { asFinding } from "./finding-row.js";
import { DEFAULT_CURSOR_MODEL, type FixAgentConfig } from "./fix-agent.js";
import { tenantRoleAllowsRequest } from "./tenant-authorization.js";
import { HttpError } from "./validation.js";

const provider: FixAgentConfig = { apiKey: "synthetic-key", repository: "https://github.com/example/original", branch: "main", apiUrl: "https://cursor.test" };
const models = [{ id: "sonnet-test", displayName: "Sonnet test", parameters: [
  { id: "reasoning_effort", values: [{ value: "medium" }, { value: "high" }] },
  { id: "fast", values: [{ value: "false" }, { value: "true" }] }
] }];
const selected = { id: "sonnet-test", params: [{ id: "reasoning_effort", value: "medium" }, { id: "fast", value: "false" }] };
const originalFetch = globalThis.fetch;

for (const adapter of ["sqlite", "d1"] as const) {
  await test(`Cursor settings and runs through ${adapter}`, async t => {
    const db = new DatabaseSync(":memory:");
    for (const file of readdirSync(new URL("../../../migrations/", import.meta.url)).filter(file => file.endsWith(".sql")).sort()) {
      db.exec(readFileSync(new URL(`../../../migrations/${file}`, import.meta.url), "utf8"));
    }
    const store = adapter === "sqlite" ? createSqliteCatalogStore(db) : createD1CatalogStore(createSqliteD1(db) as unknown as D1Database);
    const fixes = createCursorFixes(store, provider);
    let providerFails = false, cancelFails = false, cancelCalls = 0, launches = 0, providerStatus = "FINISHED";
    let releasePoll: (() => void) | undefined;
    let pollStarted: (() => void) | undefined;
    let launchBody: Record<string, any> | undefined;
    globalThis.fetch = async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      if (!request.url.startsWith(provider.apiUrl)) return originalFetch(input, init);
      assert.equal(request.headers.get("authorization"), `Basic ${btoa("synthetic-key:")}`);
      if (request.url.endsWith("/models")) return providerFails ? new Response("secret provider detail", { status: 503 }) : Response.json({ items: models });
      if (request.url.endsWith("/cancel")) {
        cancelCalls++;
        return cancelFails ? new Response("private error", { status: 409 }) : Response.json({ id: "run-1" });
      }
      if (request.method === "POST") {
        launchBody = await request.json(); launches++;
        return Response.json({ agent: { id: "agent-1" }, run: { id: "run-1" } });
      }
      if (pollStarted) { pollStarted(); await new Promise<void>(resolve => { releasePoll = resolve; }); }
      return Response.json({ status: providerStatus, git: { branches: [{ repoUrl: "github.com/example/changed", prUrl: "https://github.com/example/changed/pull/1" }] } });
    };
    try {
      await t.test("bootstrap once preserves the deployed default and stored settings", async () => {
        const initial = await fixes.settings();
        assert.deepEqual(initial.model, DEFAULT_CURSOR_MODEL);
        assert.equal(initial.enabled, true);
        assert.deepEqual(await createCursorFixes(store, { ...provider, repository: "https://github.com/example/other" }).settings(), initial);
      });
      await t.test("validate discovered models and reject credentials and unknown parameters", async () => {
        const initial = await fixes.settings();
        for (const bad of [
          { repository: "https://user:password@github.com/example/repo" }, { repository: "http://github.com/example/repo" }, { repository: "" },
          { model: { id: "unknown", params: [] } }, { model: { ...selected, params: [{ id: "fast", value: "maybe" }] } },
          { model: { ...selected, params: [...selected.params, selected.params[0]] } }
        ]) await assert.rejects(fixes.save({ ...initial, ...bad }), (error: unknown) => error instanceof HttpError && error.status === 400);
        assert.deepEqual(await fixes.settings(), initial);
      });
      await t.test("persist model, repository, branch and enabled independently", async () => {
        let value = await fixes.settings();
        for (const patch of [{ model: selected }, { repository: "https://github.com/example/changed" }, { branch: "develop" }, { enabled: false }]) {
          value = await fixes.save({ ...value, ...patch });
          assert.deepEqual(await fixes.settings(), value);
        }
      });
      await t.test("concurrent sessions cannot overwrite a saved configuration", async () => {
        const before = await fixes.settings();
        const result = await Promise.allSettled([fixes.save({ ...before, branch: "first" }), fixes.save({ ...before, enabled: true })]);
        assert.equal(result.filter(item => item.status === "fulfilled").length, 1);
        const rejected = result.find(item => item.status === "rejected") as PromiseRejectedResult;
        assert.equal(rejected.reason.status, 409);
        assert.equal((await fixes.settings()).branch, "first");
      });
      await t.test("provider errors are sanitized and cannot prevent pausing", async () => {
        providerFails = true;
        await assert.rejects(fixes.models(), /^Error: Cursor returned HTTP 503\.$/);
        await fixes.save({ ...await fixes.settings(), enabled: false });
        providerFails = false;
      });
      const now = new Date().toISOString();
      db.prepare(`INSERT INTO findings (id, title, description, severity, status, repro_steps, created_at, updated_at)
        VALUES ('finding-1', 'Synthetic finding', 'Synthetic description', 5, 'open', '[]', ?, ?)`).run(now, now);
      db.prepare("UPDATE settings SET slack_access_token='synthetic', slack_team_id='T1' WHERE id=1").run();
      db.prepare("INSERT INTO tenant_memberships (email, role, created_at, updated_at) VALUES ('reviewer@example.com', 'reviewer', ?, ?)").run(now, now);
      const getFinding = (id: string) => { const row = db.prepare("SELECT * FROM findings WHERE id=?").get(id); return row ? asFinding(row) : null; };
      const queue: string[] = [];
      const slackFetch = globalThis.fetch;
      globalThis.fetch = async (input, init) => {
        const url = input instanceof Request ? input.url : String(input);
        if (!url.startsWith("https://slack.test")) return slackFetch(input, init);
        return Response.json(url.endsWith("users.info") ? { ok: true, user: { profile: { email: "reviewer@example.com" } } } : { ok: true });
      };
      const makeActions = (actionStore = store) => createSlackFindingActions({ store: actionStore, fixAgent: provider, apiUrl: "https://slack.test", publicUrl: "https://bugspray.test", getFinding,
        token: async () => "synthetic", updateFinding: async () => getFinding("finding-1")!, enqueue: async id => { queue.push(id); } });
      const actions = makeActions();
      await actions.remember(getFinding("finding-1")!, "C1", "1.1");
      const click = (nonce: string) => ({ type: "block_actions", team: { id: "T1" }, user: { id: "U1" }, channel: { id: "C1" }, message: { ts: "1.1" }, trigger_id: "trigger",
        actions: [{ action_id: "bugspray_fix", value: "finding-1", action_ts: nonce }] });
      await t.test("pausing after queue acceptance blocks an unclaimed Slack launch", async () => {
        await fixes.save({ ...await fixes.settings(), enabled: true });
        await actions.accept(click("paused"));
        await fixes.save({ ...await fixes.settings(), enabled: false });
        await actions.process(queue.pop()!);
        assert.equal(launches, 0);
        assert.equal((await fixes.runs()).length, 0);
      });
      await t.test("a settings write between reading configuration and claiming a launch prevents stale launches", async () => {
        await fixes.save({ ...await fixes.settings(), enabled: true });
        const racing = makeActions({ ...store, async all(sql, values) {
          if (sql.includes("INSERT OR IGNORE INTO finding_fix_runs")) await fixes.save({ ...await fixes.settings(), enabled: false });
          return store.all(sql, values);
        } });
        await racing.accept(click("claim-race")); await racing.process(queue.pop()!);
        assert.equal(launches, 0);
        assert.equal((await fixes.runs()).length, 0);
      });
      await t.test("Slack launches with current saved configuration and snapshots it", async () => {
        await fixes.save({ ...await fixes.settings(), enabled: true });
        await actions.accept(click("launch")); await actions.process(queue.pop()!);
        assert.equal(launches, 1);
        assert.deepEqual(launchBody?.model, selected);
        assert.deepEqual(launchBody?.repos, [{ url: "https://github.com/example/changed", startingRef: "first" }]);
        await fixes.save({ ...await fixes.settings(), repository: "https://github.com/example/new", enabled: false });
        assert.equal((await fixes.runs())[0].configuration?.repository, "https://github.com/example/changed");
      });
      await t.test("provider cancellation rejection preserves the running state", async () => {
        cancelFails = true;
        await assert.rejects(fixes.cancel((await fixes.runs())[0].id), /HTTP 409/);
        assert.equal((await fixes.runs())[0].status, "running");
        cancelFails = false;
      });
      await t.test("cancellation wins over a slow older status response without closing the finding", async () => {
        const started = new Promise<void>(resolve => { pollStarted = resolve; });
        const polling = actions.reconcile(); await started;
        const run = (await fixes.runs())[0];
        await fixes.cancel(run.id); releasePoll!(); await polling; pollStarted = undefined;
        assert.equal((await fixes.runs())[0].status, "cancelled");
        assert(JSON.stringify(await actions.blocks(getFinding("finding-1")!)).includes("Cursor Cloud: cancelled"));
        assert.equal(getFinding("finding-1")?.status, "open");
        const before = cancelCalls; await fixes.cancel(run.id); assert.equal(cancelCalls, before);
      });
      await t.test("reconciliation matches a PR to the snapshotted repository after settings change", async () => {
        db.prepare(`INSERT INTO finding_fix_runs (id,finding_id,requested_by,status,agent_id,run_id,agent_url,configuration_json,created_at)
          SELECT 'snapshot-poll',finding_id,requested_by,'running',agent_id,run_id,agent_url,configuration_json,created_at FROM finding_fix_runs LIMIT 1`).run();
        await actions.reconcile();
        const run = (await fixes.runs()).find(run => run.id === "snapshot-poll")!;
        assert.equal(run.status, "ready"); assert.equal(run.prUrl, "https://github.com/example/changed/pull/1");
      });
      await t.test("external cancellations reconcile as cancelled and release the active finding lock", async () => {
        db.prepare("UPDATE finding_fix_runs SET status='finished' WHERE id='snapshot-poll'").run();
        db.prepare(`INSERT INTO finding_fix_runs (id,finding_id,requested_by,status,agent_id,run_id,agent_url,created_at)
          SELECT 'external-cancel',finding_id,requested_by,'running',agent_id,run_id,agent_url,created_at FROM finding_fix_runs LIMIT 1`).run();
        providerStatus = "CANCELLED"; await actions.reconcile();
        assert.equal((await fixes.runs()).find(run => run.id === "external-cancel")?.status, "cancelled");
        assert.equal(db.prepare("SELECT count(*) AS count FROM finding_fix_runs WHERE status IN ('starting','running','ready','unknown')").get()?.count, 0);
      });
      await t.test("HTTP routes reject reviewers and service tokens while allowing admin writes", async () => {
        const app = express(); app.use(express.json());
        app.use((req, res, next) => {
          const role = req.header("test-role");
          if (role === "service") res.locals.bugsprayServiceToken = { scopes: ["mcp"] };
          else res.locals.bugsprayIdentity = role === "password-admin" ? { id: "password-admin" } : { role };
          next();
        });
        registerCursorFixRoutes(app, store, provider);
        app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => res.status(error instanceof HttpError ? error.status : 500).json({ error: String(error) }));
        const server = app.listen(0, "127.0.0.1"); await new Promise<void>(resolve => server.on("listening", resolve));
        const address = server.address(); assert(address && typeof address === "object");
        const base = `http://127.0.0.1:${address.port}/api/cursor-fixes`;
        try {
          for (const role of ["read_only", "reviewer", "service"]) {
            assert.equal((await originalFetch(`${base}/settings`, { method: "PUT", headers: { "test-role": role, "Content-Type": "application/json" }, body: JSON.stringify(await fixes.settings()) })).status, 403);
            assert.equal((await originalFetch(`${base}/runs/unknown/cancel`, { method: "POST", headers: { "test-role": role } })).status, 403);
          }
          for (const role of ["admin", "password-admin"]) {
            const result = await originalFetch(`${base}/settings`, { method: "PUT", headers: { "test-role": role, "Content-Type": "application/json" }, body: JSON.stringify(await fixes.settings()) });
            assert.equal(result.status, 200); assert(!JSON.stringify(await result.json()).includes(provider.apiKey));
          }
          for (const role of ["owner", "admin", "reviewer", "read_only"] as const) assert.equal(tenantRoleAllowsRequest(role, "POST", "/api/cursor-fixes/runs/id/cancel"), ["owner", "admin"].includes(role));
        } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
      });
    } finally { globalThis.fetch = originalFetch; db.close(); }
  });
}

await test("unconfigured installations remain disabled and cannot launch", async () => {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("../../../migrations/0051_slack_finding_actions.sql", import.meta.url), "utf8"));
  db.exec(readFileSync(new URL("../../../migrations/0053_cursor_fix_settings.sql", import.meta.url), "utf8"));
  const fixes = createCursorFixes(createSqliteCatalogStore(db), null);
  try {
    assert.equal((await fixes.settings()).enabled, false);
    await assert.rejects(fixes.save({ ...await fixes.settings(), repository: provider.repository, enabled: true }), /API key/);
  } finally { db.close(); }
});
